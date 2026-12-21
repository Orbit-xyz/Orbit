import { describe, expect, it, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PGlite } from '@electric-sql/pglite';
import { createFakeSupabase } from './fakeSupabase.js';

const require = createRequire(import.meta.url);
const {
    allocatePayoutSplits,
    merchantRetainedUnits,
    createPayoutSplitDispatcher,
    createStellarSplitForwarder,
    SplitTransferError,
} = require('../payout-splits.js');
const { Account, Keypair, Networks, scValToNative } = require('@stellar/stellar-sdk');

const USDC = 10_000_000n; // 7 decimals
const MERCHANT = Keypair.random().publicKey();
const PARTNER = Keypair.random().publicKey();
const quiet = { error: () => {}, warn: () => {} };

const seed = (splits) => createFakeSupabase({
    merchant_payout_splits: splits.map((s, i) => ({ id: `split-${i}`, merchant_id: 'm1', is_active: true, ...s })),
    payout_distributions: [],
    audit_logs: [],
    webhooks: [],
});

describe('allocatePayoutSplits keeps the merchant share (#495)', () => {
    it('gives a 30% partner 30 of 100 USDC and leaves 70 with the merchant', () => {
        const allocations = allocatePayoutSplits(100n * USDC, [{ recipient_wallet: PARTNER, percentage_basis_points: 3000 }]);
        expect(allocations).toHaveLength(1);
        expect(allocations[0].amount_units).toBe(30n * USDC);
        expect(merchantRetainedUnits(100n * USDC, allocations)).toBe(70n * USDC);
    });

    it('rounds partners down and leaves the remainder with the merchant', () => {
        const allocations = allocatePayoutSplits(101n, [
            { recipient_wallet: 'GA', percentage_basis_points: 3333 },
            { recipient_wallet: 'GB', percentage_basis_points: 3333 },
        ]);
        expect(allocations.map((a) => a.amount_units)).toEqual([33n, 33n]);
        expect(merchantRetainedUnits(101n, allocations)).toBe(35n);
    });

    it('distributes the full amount, rounding included, when splits add up to 100%', () => {
        const allocations = allocatePayoutSplits(100n, [
            { recipient_wallet: 'GA', percentage_basis_points: 3333 },
            { recipient_wallet: 'GB', percentage_basis_points: 3333 },
            { recipient_wallet: 'GC', percentage_basis_points: 3334 },
        ]);
        expect(allocations.reduce((sum, a) => sum + a.amount_units, 0n)).toBe(100n);
        expect(allocations.find((a) => a.recipient_wallet === 'GC').amount_units).toBe(34n);
        expect(merchantRetainedUnits(100n, allocations)).toBe(0n);
    });
});

describe('Stellar split forwarder uses the merchant allowance (#495)', () => {
    const tokenContractId = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

    const fakeServer = ({ sendStatus = 'PENDING', finalStatus = 'SUCCESS', prepareError = null } = {}) => {
        const sent = [];
        return {
            sent,
            getAccount: async (address) => new Account(address, '1'),
            prepareTransaction: async (tx) => { if (prepareError) throw prepareError; return tx; },
            sendTransaction: async (tx) => { sent.push(tx); return { status: sendStatus, hash: Buffer.from(tx.hash()).toString('hex') }; },
            getTransaction: async () => ({ status: finalStatus }),
        };
    };

    it('signs as the approved spender and moves funds out of a merchant wallet that is not the relayer', async () => {
        const relayer = Keypair.random();
        const server = fakeServer();
        const forwarder = createStellarSplitForwarder({ server, sourceKeypair: relayer, tokenContractId, networkPassphrase: Networks.TESTNET });
        const onPrepared = vi.fn();

        const result = await forwarder.transfer({ from: MERCHANT, to: PARTNER, amountUnits: 30n * USDC, onPrepared });

        expect(result.status).toBe('SUCCESS');
        const [tx] = server.sent;
        expect(onPrepared).toHaveBeenCalledWith(Buffer.from(tx.hash()).toString('hex'));
        expect(result.txHash).toMatch(/^[a-f0-9]{64}$/);
        expect(tx.source).toBe(relayer.publicKey());
        expect(tx.signatures).toHaveLength(1);
        const invoke = tx.operations[0].func.invokeContract;
        expect(invoke.functionName.toString()).toBe('transfer_from');
        const [spender, from, to, amount] = invoke.args.map((arg) => scValToNative(arg));
        expect(spender).toBe(relayer.publicKey());
        expect(from).toBe(MERCHANT);
        expect(to).toBe(PARTNER);
        expect(amount).toBe(30n * USDC);
    });

    it('explains a missing allowance and submits nothing', async () => {
        const server = fakeServer({ prepareError: new Error('HostError: Error(Contract, #9) allowance') });
        const forwarder = createStellarSplitForwarder({ server, sourceKeypair: Keypair.random(), tokenContractId });
        const error = await forwarder.transfer({ from: MERCHANT, to: PARTNER, amountUnits: 1n }).catch((e) => e);
        expect(error).toBeInstanceOf(SplitTransferError);
        expect(error.message).toMatch(/approve an allowance/);
        expect(error.submitted).toBe(false);
        expect(server.sent).toHaveLength(0);
    });

    it('marks an on-chain failure as submitted and failed', async () => {
        const forwarder = createStellarSplitForwarder({ server: fakeServer({ finalStatus: 'FAILED' }), sourceKeypair: Keypair.random(), tokenContractId });
        await expect(forwarder.transfer({ from: MERCHANT, to: PARTNER, amountUnits: 1n }))
            .rejects.toMatchObject({ submitted: true, onChainFailure: true });
    });
});

describe('payout split dispatcher retries safely (#495)', () => {
    const settle = (dispatcher, extra = {}) => dispatcher.handlePaymentSettled({
        merchantId: 'm1', primaryTxHash: 'pull-1', amountUnits: (100n * USDC).toString(),
        treasuryWallet: MERCHANT, fetchImpl: vi.fn(), ...extra,
    });

    // Records every transfer it is asked to make; the first `failures` throw before signing
    const fakeForwarder = ({ failures = 0, chain = new Map() } = {}) => {
        let calls = 0;
        const transfers = [];
        return {
            transfers,
            chain,
            transfer: vi.fn(async ({ from, to, amountUnits, onPrepared }) => {
                calls += 1;
                if (calls <= failures) throw new SplitTransferError('Split transfer simulation failed');
                const txHash = `split-${calls}`;
                await onPrepared?.(txHash);
                transfers.push({ from, to, amountUnits, txHash });
                chain.set(txHash, 'SUCCESS');
                return { txHash, status: 'SUCCESS' };
            }),
            status: vi.fn(async (hash) => chain.get(hash) ?? 'NOT_FOUND'),
        };
    };

    it('stores the partner share, not the full payment', async () => {
        const supabase = seed([{ recipient_wallet: PARTNER, percentage_basis_points: 3000 }]);
        const forwarder = fakeForwarder();
        const dispatcher = createPayoutSplitDispatcher({ supabase, forwarder, logger: quiet });
        const result = await settle(dispatcher);
        expect(result.merchant_retained_units).toBe((70n * USDC).toString());
        expect(supabase.tables.payout_distributions[0].amount_usdc_units).toBe((30n * USDC).toString());
        expect(supabase.tables.payout_distributions[0].status).toBe('settled');
        expect(forwarder.transfers).toEqual([expect.objectContaining({ from: MERCHANT, to: PARTNER, amountUnits: 30n * USDC })]);
    });

    it('retries a failed transfer and pays it only once', async () => {
        const supabase = seed([{ recipient_wallet: PARTNER, percentage_basis_points: 3000 }]);
        const forwarder = fakeForwarder({ failures: 1 });
        const dispatcher = createPayoutSplitDispatcher({ supabase, forwarder, logger: quiet });

        await settle(dispatcher);
        expect(supabase.tables.payout_distributions[0].status).toBe('failed');

        // A redelivered settlement retries the existing row instead of stopping
        await settle(dispatcher);
        expect(supabase.tables.payout_distributions[0].status).toBe('settled');

        // Later retry passes and redeliveries never pay again
        expect(await dispatcher.reconcileDistributions()).toMatchObject({ retried: 0 });
        await settle(dispatcher);
        expect(forwarder.transfers).toHaveLength(1);
        expect(supabase.tables.payout_distributions[0].attempts).toBe(2);
    });

    it('lets only one of two concurrent retry passes send a distribution', async () => {
        const supabase = seed([{ recipient_wallet: PARTNER, percentage_basis_points: 3000 }]);
        const forwarder = fakeForwarder({ failures: 1 });
        const dispatcher = createPayoutSplitDispatcher({ supabase, forwarder, logger: quiet, getTreasuryWallet: async () => MERCHANT });
        await settle(dispatcher);
        const [a, b] = await Promise.all([dispatcher.reconcileDistributions(), dispatcher.reconcileDistributions()]);
        expect(a.retried + b.retried).toBe(1);
        expect(forwarder.transfers).toHaveLength(1);
    });

    it('sends pending rows recorded without a forwarder once one is configured', async () => {
        const supabase = seed([{ recipient_wallet: PARTNER, percentage_basis_points: 3000 }]);
        await settle(createPayoutSplitDispatcher({ supabase, forwarder: null, logger: quiet }));
        expect(supabase.tables.payout_distributions[0].status).toBe('pending');

        const forwarder = fakeForwarder();
        const dispatcher = createPayoutSplitDispatcher({ supabase, forwarder, logger: quiet, getTreasuryWallet: async () => MERCHANT });
        expect(await dispatcher.reconcileDistributions()).toMatchObject({ retried: 1 });
        expect(supabase.tables.payout_distributions[0].status).toBe('settled');
    });

    it('checks a stored hash before resending a submission that crashed', async () => {
        let clock = Date.parse('2026-12-01T00:00:00Z');
        const supabase = seed([{ recipient_wallet: PARTNER, percentage_basis_points: 3000 }]);
        const forwarder = fakeForwarder();
        // First attempt: hash persisted, then the submit result is lost
        forwarder.transfer.mockImplementationOnce(async ({ onPrepared }) => {
            await onPrepared('lost-1');
            throw new SplitTransferError('Split transfer submission is unconfirmed', { submitted: true, txHash: 'lost-1' });
        });
        const dispatcher = createPayoutSplitDispatcher({
            supabase, forwarder, logger: quiet, getTreasuryWallet: async () => MERCHANT, now: () => new Date(clock),
        });
        await settle(dispatcher);
        expect(supabase.tables.payout_distributions[0]).toMatchObject({ status: 'submitted', split_tx_hash: 'lost-1' });

        // Still inside the transaction's time bounds: wait, do not resend
        clock += 60_000;
        await dispatcher.reconcileDistributions();
        expect(forwarder.transfer).toHaveBeenCalledTimes(1);

        // It did land: settle it without sending anything
        forwarder.chain.set('lost-1', 'SUCCESS');
        await dispatcher.reconcileDistributions();
        expect(supabase.tables.payout_distributions[0].status).toBe('settled');
        expect(forwarder.transfer).toHaveBeenCalledTimes(1);
    });

    it('resends a submission that never landed once its time bounds expired', async () => {
        let clock = Date.parse('2026-12-01T00:00:00Z');
        const supabase = seed([{ recipient_wallet: PARTNER, percentage_basis_points: 3000 }]);
        const forwarder = fakeForwarder();
        forwarder.transfer.mockImplementationOnce(async ({ onPrepared }) => {
            await onPrepared('lost-1');
            throw new SplitTransferError('unconfirmed', { submitted: true, txHash: 'lost-1' });
        });
        const dispatcher = createPayoutSplitDispatcher({
            supabase, forwarder, logger: quiet, getTreasuryWallet: async () => MERCHANT, now: () => new Date(clock),
        });
        await settle(dispatcher);
        clock += 10 * 60_000;
        await dispatcher.reconcileDistributions();
        expect(forwarder.transfers).toHaveLength(1);
        expect(supabase.tables.payout_distributions[0]).toMatchObject({ status: 'settled', split_tx_hash: forwarder.transfers[0].txHash, attempts: 2 });
    });

    it('skips merchants that split revenue on-chain so partners are not paid twice', async () => {
        const supabase = seed([{ recipient_wallet: PARTNER, percentage_basis_points: 3000 }]);
        const forwarder = fakeForwarder();
        const dispatcher = createPayoutSplitDispatcher({ supabase, forwarder, logger: quiet, hasOnChainRevenueSplits: async () => true });
        await settle(dispatcher);
        expect(forwarder.transfer).not.toHaveBeenCalled();
        expect(supabase.tables.payout_distributions[0].status).toBe('skipped');
        await dispatcher.reconcileDistributions();
        expect(forwarder.transfer).not.toHaveBeenCalled();
    });

    it('keeps the row pending when the on-chain split check is unavailable', async () => {
        const supabase = seed([{ recipient_wallet: PARTNER, percentage_basis_points: 3000 }]);
        const forwarder = fakeForwarder();
        let rpcUp = false;
        const dispatcher = createPayoutSplitDispatcher({
            supabase, forwarder, logger: quiet, getTreasuryWallet: async () => MERCHANT,
            hasOnChainRevenueSplits: async () => { if (!rpcUp) throw new Error('rpc down'); return false; },
        });
        await settle(dispatcher);
        expect(supabase.tables.payout_distributions[0].status).toBe('pending');
        expect(forwarder.transfer).not.toHaveBeenCalled();
        rpcUp = true;
        await dispatcher.reconcileDistributions();
        expect(supabase.tables.payout_distributions[0].status).toBe('settled');
        expect(forwarder.transfers).toHaveLength(1);
    });

    it('stops retrying after maxAttempts', async () => {
        const supabase = seed([{ recipient_wallet: PARTNER, percentage_basis_points: 3000 }]);
        const forwarder = fakeForwarder({ failures: 100 });
        const dispatcher = createPayoutSplitDispatcher({ supabase, forwarder, logger: quiet, maxAttempts: 3, getTreasuryWallet: async () => MERCHANT });
        await settle(dispatcher);
        for (let i = 0; i < 5; i += 1) await dispatcher.reconcileDistributions();
        expect(forwarder.transfer).toHaveBeenCalledTimes(3);
    });
});

describe('payout split correction migration (#495)', () => {
    let db;
    const migration = fs.readFileSync(path.resolve(__dirname, '../migrations/20261222000000_payout_split_retries_and_corrections.sql'), 'utf8');
    const up = migration.split('-- migrate:up')[1].split('-- migrate:down')[0];

    beforeAll(async () => {
        db = new PGlite();
        await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
    }, 60000);
    afterAll(async () => db?.close());
    beforeEach(async () => {
        await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
        await db.exec(fs.readFileSync(path.resolve(__dirname, '../schema.sql'), 'utf8'));
    }, 60000);

    it('corrects unpaid rows and flags paid ones that took the merchant share', async () => {
        const merchant = (await db.query("INSERT INTO merchants (wallet_address,name) VALUES ('GM','M') RETURNING id")).rows[0].id;
        const insert = (tx, wallet, bps, amount, status) => db.query(
            'INSERT INTO payout_distributions (merchant_id,primary_tx_hash,recipient_wallet,percentage_basis_points,amount_usdc_units,status) VALUES ($1,$2,$3,$4,$5,$6)',
            [merchant, tx, wallet, bps, amount, status],
        );
        // Old bug: a 30% split of 100 USDC stored as the whole payment
        await insert('pull-a', 'GP1', 3000, '1000000000', 'failed');
        await insert('pull-b', 'GP1', 3000, '1000000000', 'settled');
        // 20% + 30% of 100: the largest (30%) took the other 50%
        await insert('pull-c', 'GP1', 2000, '200000000', 'pending');
        await insert('pull-c', 'GP2', 3000, '800000000', 'pending');
        // Splits that add up to 100% were already right
        await insert('pull-d', 'GP1', 5000, '500000001', 'settled');
        await insert('pull-d', 'GP2', 5000, '499999999', 'settled');

        await db.exec(up);

        const rows = (await db.query('SELECT primary_tx_hash, recipient_wallet, amount_usdc_units::text AS amount, original_amount_usdc_units::text AS original, overpaid_usdc_units::text AS overpaid FROM payout_distributions ORDER BY primary_tx_hash, recipient_wallet')).rows;
        expect(rows).toEqual([
            { primary_tx_hash: 'pull-a', recipient_wallet: 'GP1', amount: '300000000', original: '1000000000', overpaid: null },
            { primary_tx_hash: 'pull-b', recipient_wallet: 'GP1', amount: '1000000000', original: null, overpaid: '700000000' },
            { primary_tx_hash: 'pull-c', recipient_wallet: 'GP1', amount: '200000000', original: null, overpaid: null },
            { primary_tx_hash: 'pull-c', recipient_wallet: 'GP2', amount: '300000000', original: '800000000', overpaid: null },
            { primary_tx_hash: 'pull-d', recipient_wallet: 'GP1', amount: '500000001', original: null, overpaid: null },
            { primary_tx_hash: 'pull-d', recipient_wallet: 'GP2', amount: '499999999', original: null, overpaid: null },
        ]);
        const report = (await db.query('SELECT primary_tx_hash, overpaid_usdc_units::text AS overpaid FROM payout_distribution_overpayments')).rows;
        expect(report).toEqual([{ primary_tx_hash: 'pull-b', overpaid: '700000000' }]);

        // Running it again changes nothing
        await db.exec(up);
        const again = (await db.query('SELECT amount_usdc_units::text AS amount FROM payout_distributions ORDER BY primary_tx_hash, recipient_wallet')).rows;
        expect(again.map((r) => r.amount)).toEqual(rows.map((r) => r.amount));
    });
});
