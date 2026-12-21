#!/usr/bin/env node
// Reports active subscriptions without a matching on-chain vault (#498):
//
//   npm run audit:subscription-vaults -- [--limit 1000] [--json]
//
// Subscriptions created before vault verification existed could become active
// with no vault, approval or USDC behind them. This lists every active
// subscription whose vault is missing (`missing`), whose terms differ from its
// plan (`mismatched`), or that could not be checked (`unknown`, e.g. RPC errors).
// Read-only: nothing is changed. Exits with code 1 when anything is reported.
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const { Networks, rpc } = require('@stellar/stellar-sdk');
const { verifySubscriptionVault, findActiveSubscriptionsWithoutVault } = require('../subscription-vault');

async function main(argv = process.argv.slice(2)) {
    const limitIndex = argv.indexOf('--limit');
    const limit = limitIndex >= 0 ? Number(argv[limitIndex + 1]) : 1000;
    const asJson = argv.includes('--json');

    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
        throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
    }
    if (!process.env.ORBIT_CONTRACT_ID) throw new Error('ORBIT_CONTRACT_ID is required');

    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    const server = new rpc.Server(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org');
    const verify = (input) => verifySubscriptionVault({
        server,
        contractId: process.env.ORBIT_CONTRACT_ID,
        networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
        expectedToken: process.env.USDC_CONTRACT_ID || null,
        ...input,
    });

    const report = await findActiveSubscriptionsWithoutVault({ supabase, verify, limit });
    if (asJson) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        console.log(`Checked ${report.checked} active subscriptions`);
        for (const [label, rows] of [['Missing vault', report.missing], ['Terms mismatch', report.mismatched], ['Could not check', report.unknown]]) {
            console.log(`${label}: ${rows.length}`);
            for (const row of rows) console.log(`  ${row.subscription_id}  merchant=${row.merchant_id}  wallet=${row.customer_wallet_address}${row.code ? `  ${row.code}` : ''}${row.reason ? `  ${row.reason}` : ''}`);
        }
    }
    return report.missing.length + report.mismatched.length + report.unknown.length === 0 ? 0 : 1;
}

if (require.main === module) {
    main().then((code) => process.exit(code)).catch((err) => {
        console.error(err.message);
        process.exit(2);
    });
}

module.exports = { main };
