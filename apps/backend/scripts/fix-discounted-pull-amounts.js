#!/usr/bin/env node
/**
 * One-time correction for #482.
 * Finds stored payment_transactions whose amount_usdc_units was recorded from a
 * funds_pulled event that reported the full (undiscounted) price, then corrects
 * them using the loyalty_discount_applied event in the same transaction.
 *
 * Dry-run by default. Pass --apply to write corrections.
 *
 * Usage:
 *   node apps/backend/scripts/fix-discounted-pull-amounts.js            # dry-run
 *   APPLY=1 node apps/backend/scripts/fix-discounted-pull-amounts.js --apply
 */
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const { StrKey, scValToNative, xdr } = require('@stellar/stellar-sdk');

const APPLY = process.argv.includes('--apply');
const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SOROBAN_RPC_URL = process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org';
const CONTRACT_ID = process.env.ORBIT_CONTRACT_ID;

if (!url || !key) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  process.exit(2);
}
if (!CONTRACT_ID) {
  console.error('ORBIT_CONTRACT_ID is required');
  process.exit(2);
}

const supabase = createClient(url, key);

async function rpc(method, params) {
  const res = await fetch(SOROBAN_RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
  return json.result;
}

function parseEvents(txMetaXdrBase64) {
  // Minimal: rely on getTransaction eventsXdr when available via RPC result shape.
  return [];
}

async function discountedAmountForTx(txHash, customerWallet, merchantWallet) {
  const tx = await rpc('getTransaction', { hash: txHash });
  const events = tx?.result?.events?.contractEventsXdr || tx?.events?.contractEventsXdr || [];
  let discountAmount = null;
  for (const stage of events) {
    for (const ev of stage || []) {
      try {
        const decoded = xdr.ContractEvent.fromXDR(ev, 'base64');
        const issuer = decoded.contractId();
        if (!issuer || StrKey.encodeContract(issuer) !== CONTRACT_ID) continue;
        const topics = decoded.body().v0().topics().map(scValToNative);
        if (topics[0] === 'loyalty_discount_applied' && topics[1] === customerWallet && topics[2] === merchantWallet) {
          const data = scValToNative(decoded.body().v0().data());
          if (Array.isArray(data) && data.length === 2) {
            discountAmount = BigInt(data[1]).toString();
          }
        }
      } catch {
        // ignore unrelated
      }
    }
  }
  return discountAmount;
}

(async () => {
  const { data: rows, error } = await supabase
    .from('payment_transactions')
    .select('id, tx_hash, customer_wallet_address, merchant_id, amount_usdc_units')
    .not('tx_hash', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1000);
  if (error) throw error;

  const candidates = [];
  for (const row of rows || []) {
    // We need merchant wallet; fetch via merchant record.
    const { data: merchant } = await supabase.from('merchants').select('wallet_address').eq('id', row.merchant_id).maybeSingle();
    if (!merchant?.wallet_address) continue;
    const corrected = await discountedAmountForTx(row.tx_hash, row.customer_wallet_address, merchant.wallet_address);
    if (corrected && String(corrected) !== String(row.amount_usdc_units)) {
      candidates.push({ id: row.id, tx_hash: row.tx_hash, from: String(row.amount_usdc_units), to: corrected });
    }
  }

  console.log(JSON.stringify({ mode: APPLY ? 'apply' : 'dry-run', count: candidates.length, candidates }, null, 2));
  if (!APPLY) return;
  if (process.env.APPLY !== '1') {
    console.error('Refusing to modify rows without APPLY=1');
    process.exit(3);
  }
  for (const c of candidates) {
    const { error: upErr } = await supabase
      .from('payment_transactions')
      .update({ amount_usdc_units: c.to })
      .eq('id', c.id);
    if (upErr) throw upErr;
  }
  console.log(`Corrected ${candidates.length} row(s).`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
