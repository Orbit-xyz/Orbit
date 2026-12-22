'use strict';

const { StrKey, TransactionBuilder, Networks, Horizon } = require('@stellar/stellar-sdk');
const { decodeCall } = require('./live-transactions');

async function verifyPayroll(server, batch, merchantWallet) {
    if (!/^[0-9a-f]{64}$/i.test(batch.tx_hash || '')) throw new Error('Invalid payroll transaction hash');
    const txHash = batch.tx_hash.toLowerCase();
    const confirmation = await server.getTransaction(txHash);
    let envelope = confirmation.envelopeXdr;
    let timestamp = Number(confirmation.createdAt) * 1000;
    if (confirmation.status === 'NOT_FOUND') {
        const network = process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET;
        const horizonUrl = process.env.HORIZON_URL || (network === Networks.PUBLIC ? 'https://horizon.stellar.org' : network === Networks.TESTNET ? 'https://horizon-testnet.stellar.org' : null);
        if (!horizonUrl) throw new Error('Horizon URL is required for historical payroll verification');
        const record = await new Horizon.Server(horizonUrl).transactions().transaction(txHash).call();
        if (!record.successful || record.hash.toLowerCase() !== txHash) throw new Error('Historical payroll transaction failed');
        envelope = record.envelope_xdr;
        timestamp = Date.parse(record.created_at);
    } else if (confirmation.status !== 'SUCCESS') {
        throw new Error('Payroll transaction has not succeeded');
    }
    if (!envelope) throw new Error('Confirmed payroll transaction evidence is unavailable');
    const tx = TransactionBuilder.fromXDR(envelope, process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET);
    if (Buffer.from(tx.hash()).toString('hex') !== txHash) throw new Error('Payroll transaction hash does not match evidence');
    const call = decodeCall(tx);
    const [sender, token, splits] = call.args;
    const orbitContract = process.env.ORBIT_CONTRACT_ID;
    if (!orbitContract || call.contract !== orbitContract) throw new Error('Payroll contract is not the configured Orbit contract');
    if (call.fn !== 'batch_disburse' || call.contract !== batch.contract_id || call.source !== merchantWallet || call.transactionSource !== merchantWallet || sender !== merchantWallet || token !== batch.token_id || !Array.isArray(splits) || splits.length !== batch.recipients.length) throw new Error('Payroll transaction does not match batch');
    for (let i = 0; i < splits.length; i++) {
        const recipient = batch.recipients[i];
        const [whole, fraction = ''] = String(recipient.amount).split('.');
        if (!/^[0-9]+$/.test(whole) || !/^[0-9]{0,7}$/.test(fraction)) throw new Error('Invalid payroll amount');
        const units = BigInt(whole) * 10000000n + BigInt(fraction.padEnd(7, '0'));
        if (splits[i].recipient !== recipient.wallet_address || splits[i].token !== token || BigInt(splits[i].amount) !== units || units <= 0n) throw new Error('Payroll recipients do not match transaction');
    }
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) throw new Error('Confirmed payroll ledger timestamp is unavailable');
    return new Date(timestamp).toISOString();
}

function registerPayrollBatchRoutes(app, getSupabase, authenticateMerchant, getSorobanServer) {
    app.get('/payroll/batches', authenticateMerchant, async (req, res) => {
        try {
            const { data, error } = await getSupabase().from('payroll_batches')
                .select('id,contract_id,token_id,recipients,total_amount,status,tx_hash,created_at,confirmed_at')
                .eq('merchant_id', req.merchant.id)
                .order('created_at', { ascending: false });
            if (error) throw error;
            res.json({ batches: data || [] });
        } catch (error) {
            console.error('Failed to load payroll batches:', error);
            res.status(500).json({ error: 'Failed to load payroll batches' });
        }
    });

    app.get('/payroll/disbursements/settled', authenticateMerchant, async (req, res) => {
        const year = Number(req.query.year);
        if (!Number.isInteger(year) || year < 1900 || year > 9998) {
            return res.status(400).json({ error: 'A valid tax year is required' });
        }
        const token = process.env.USDC_CONTRACT_ID || process.env.TOKEN_CONTRACT_ID;
        if (!token) return res.status(503).json({ error: 'USDC token is not configured' });
        try {
            const { data, error } = await getSupabase().from('payroll_batches')
                .select('contract_id,token_id,recipients,confirmed_at,tx_hash')
                .eq('token_id', token)
                .eq('merchant_id', req.merchant.id)
                .eq('status', 'confirmed');
            if (error) throw error;
            const server = getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org');
            if (!server) return res.status(503).json({ error: 'Soroban RPC is not configured' });
            const verified = [];
            for (const batch of data || []) {
                const settledAt = await verifyPayroll(server, batch, req.merchant.wallet_address);
                if (new Date(settledAt).getUTCFullYear() === year) verified.push({ ...batch, settledAt });
            }
            const disbursements = verified.flatMap(batch => batch.recipients.map(recipient => ({
                contractorWallet: recipient.wallet_address,
                amountUsdc: Number(recipient.amount),
                settledAt: batch.settledAt,
                txHash: batch.tx_hash,
            })));
            res.json({ disbursements });
        } catch (error) {
            console.error('Failed to load settled payroll disbursements:', error);
            res.status(500).json({ error: 'Failed to load settled payroll disbursements' });
        }
    });

    app.post('/payroll/batches', authenticateMerchant, async (req, res) => {
        const { contract_id, token_id, recipients, total_amount, tx_hash } = req.body || {};
        if (!StrKey.isValidContract(contract_id || '') || !StrKey.isValidContract(token_id || '') ||
            !Array.isArray(recipients) || recipients.length < 1 || recipients.length > 100 ||
            typeof tx_hash !== 'string' || !/^[0-9a-f]{64}$/i.test(tx_hash)) {
            return res.status(400).json({ error: 'Valid contract IDs, recipients and transaction hash are required' });
        }
        if (typeof total_amount !== 'string' || !/^(?:0|[1-9]\d*)(?:\.\d{1,7})?$/.test(total_amount)) {
            return res.status(400).json({ error: 'total_amount must be a positive decimal with at most seven fractional digits' });
        }
        let totalUnits = 0n;
        for (const recipient of recipients) {
            if (!StrKey.isValidEd25519PublicKey(recipient?.wallet_address || '') ||
                typeof recipient.amount !== 'string' || !/^(?:0|[1-9]\d*)(?:\.\d{1,7})?$/.test(recipient.amount) ||
                !Number.isFinite(Number(recipient.amount))) {
                return res.status(400).json({ error: 'Each recipient must have a valid wallet address and positive amount' });
            }
            const [whole, fraction = ''] = recipient.amount.split('.');
            const units = BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, '0'));
            if (units <= 0n) return res.status(400).json({ error: 'Recipient amounts must be positive' });
            totalUnits += units;
        }
        const [totalWhole, totalFraction = ''] = total_amount.split('.');
        const declaredTotal = BigInt(totalWhole) * 10_000_000n + BigInt(totalFraction.padEnd(7, '0'));
        if (totalUnits !== declaredTotal) {
            return res.status(400).json({ error: 'total_amount does not match recipient amounts' });
        }
        try {
            const server = getSorobanServer(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org');
            if (!server) return res.status(503).json({ error: 'Soroban RPC is not configured' });
            let confirmedAt;
            try {
                confirmedAt = await verifyPayroll(server, { tx_hash, contract_id, token_id, recipients }, req.merchant.wallet_address);
            } catch (error) {
                return res.status(422).json({ error: error.message });
            }
            const { data, error } = await getSupabase().from('payroll_batches')
                .insert({
                    merchant_id: req.merchant.id,
                    contract_id,
                    token_id,
                    recipients,
                    total_amount: `${totalUnits / 10_000_000n}.${String(totalUnits % 10_000_000n).padStart(7, '0')}`,
                    status: 'confirmed',
                    tx_hash,
                    confirmed_at: confirmedAt,
                })
                .select('id,contract_id,token_id,recipients,total_amount,status,tx_hash,created_at,confirmed_at')
                .single();
            if (error) throw error;
            res.status(201).json({ batch: data });
        } catch (error) {
            console.error('Failed to record confirmed payroll batch:', error);
            res.status(500).json({ error: 'Failed to save confirmed payroll batch' });
        }
    });
}

module.exports = { registerPayrollBatchRoutes };
