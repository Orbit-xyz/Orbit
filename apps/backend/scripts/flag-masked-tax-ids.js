#!/usr/bin/env node
/**
 * One-time helper for #483: finds merchant/contractor tax rows whose stored
 * value looks like a masked display string (e.g. ******1234) so operators can
 * ask those merchants to re-enter the real value (masked values are not recoverable).
 *
 * Dry-run by default. Pass --apply to null out masked values (requires confirmation via env).
 *
 * Usage:
 *   node apps/backend/scripts/flag-masked-tax-ids.js            # dry-run
 *   APPLY=1 node apps/backend/scripts/flag-masked-tax-ids.js --apply
 */
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

const APPLY = process.argv.includes('--apply');
const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !key) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  process.exit(2);
}

const supabase = createClient(url, key);
const MASK_RE = /(^|[^A-Za-z0-9])[*\u2022\u25CFXx]{2,}/;

function looksMasked(v) {
  const s = String(v || '').trim();
  if (!s) return false;
  if (!s.includes('*')) return false;
  return /^[*\s-]+[A-Za-z0-9]+$/.test(s) || /^[*]+$/.test(s) || MASK_RE.test(s);
}

async function scan(table, cols, idCols) {
  const { data, error } = await supabase.from(table).select(cols.join(','));
  if (error) throw error;
  const hits = (data || []).filter((row) => cols.some((c) => looksMasked(row[c])));
  return hits.map((row) => ({
    table,
    id: Object.fromEntries(idCols.map((c) => [c, row[c]])),
    masked_columns: cols.filter((c) => looksMasked(row[c])),
  }));
}

(async () => {
  const findings = [];
  findings.push(...await scan('merchant_tax_profiles', ['tax_id', 'vat_number'], ['merchant_id']));
  findings.push(...await scan('contractor_tax_records', ['tax_id'], ['merchant_id', 'wallet_address']));

  console.log(JSON.stringify({ mode: APPLY ? 'apply' : 'dry-run', count: findings.length, findings }, null, 2));

  if (!APPLY) return;
  if (process.env.APPLY !== '1') {
    console.error('Refusing to modify rows without APPLY=1');
    process.exit(3);
  }
  for (const f of findings) {
    const patch = Object.fromEntries(f.masked_columns.map((c) => [c, null]));
    let q = supabase.from(f.table).update({ ...patch, updated_at: new Date().toISOString() });
    for (const [k, v] of Object.entries(f.id)) q = q.eq(k, v);
    const { error } = await q;
    if (error) throw error;
  }
  console.log(`Cleared masked values from ${findings.length} row(s). Merchants must re-enter them.`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
