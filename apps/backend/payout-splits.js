const { sendServerError } = require('./server-error');
// Merchant payout split engine (#160)
//
// Incoming subscription settlements are automatically routed between multiple
// partner treasury wallets (e.g. 70% primary merchant, 30% revenue-share
// partner) instead of being reconciled by hand each month.
//
// Wiring:
//   1. A merchant registers recipients in `merchant_payout_splits`
//      (recipient_wallet + percentage_basis_points + label), and approves the
//      split relayer as a token spender (`approve(merchant, relayer, ...)`).
//   2. When a `payment.settled` event lands, `createPayoutSplitDispatcher`
//      loads the active splits, converts the settled amount into per-recipient
//      distributions and moves each share with `transfer_from` out of the
//      merchant treasury, signed by the relayer as the approved spender.
//      Merchants that split on-chain with `set_revenue_splits` are skipped,
//      because the contract already paid their partners during the pull.
//   3. Every forward transfer is recorded in `payout_distributions`, linking the
//      primary pull transaction hash to the secondary split transfer hash so the
//      ledger can be reconciled end-to-end.
//
// The primary merchant keeps whatever the splits do not allocate, so a 3000 bps
// partner split leaves the remaining 7000 bps with the merchant treasury.
const crypto = require('crypto');
const { z } = require('zod');
const { dispatchWebhookEvent } = require('./webhooks');
const { writeAuditLog } = require('./audit');

const BASIS_POINTS_DENOMINATOR = 10000n;
const BASIS_POINTS_TOTAL = 10000;
// Cap on active recipients per merchant, keeping a settlement bounded.
const MAX_ACTIVE_PAYOUT_SPLITS = 20;

const createPayoutSplitSchema = z.object({
    recipient_wallet: z.string().trim().min(1, 'recipient_wallet is required'),
    percentage_basis_points: z.coerce
        .number()
        .int('percentage_basis_points must be an integer')
        .positive('percentage_basis_points must be greater than 0')
        .max(BASIS_POINTS_TOTAL, `percentage_basis_points must not exceed ${BASIS_POINTS_TOTAL}`),
    label: z.string().trim().max(255).optional(),
    is_active: z.boolean().optional().default(true),
});

const updatePayoutSplitSchema = z.object({
    percentage_basis_points: z.coerce
        .number()
        .int('percentage_basis_points must be an integer')
        .positive('percentage_basis_points must be greater than 0')
        .max(BASIS_POINTS_TOTAL, `percentage_basis_points must not exceed ${BASIS_POINTS_TOTAL}`)
        .optional(),
    label: z.string().trim().max(255).nullable().optional(),
    is_active: z.boolean().optional(),
}).strict();

const formatZodError = (err) => {
    const issue = err.issues[0];
    const field = issue.path.join('.') || 'input';
    return `Invalid input on ${field}: ${issue.message}`;
};

const toUnits = (value) => {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number') {
        if (!Number.isFinite(value) || !Number.isInteger(value)) throw new Error('amount must be an integer in raw token units');
        return BigInt(value);
    }
    try {
        return BigInt(String(value));
    } catch {
        throw new Error(`amount is not a valid integer: ${value}`);
    }
};

// A merchant may route up to 100% of a settlement. Anything above that would ask
// a recipient to pay money the platform never collected.
const validatePayoutSplits = (splits) => {
    const active = splits.filter((split) => split.is_active !== false);
    if (active.length > MAX_ACTIVE_PAYOUT_SPLITS) {
        throw new Error(`at most ${MAX_ACTIVE_PAYOUT_SPLITS} active payout splits are allowed`);
    }

    let total = 0;
    const recipients = new Set();
    for (const split of active) {
        const bps = Number(split.percentage_basis_points);
        if (!Number.isInteger(bps) || bps <= 0 || bps > BASIS_POINTS_TOTAL) {
            throw new Error(`percentage_basis_points must be an integer between 1 and ${BASIS_POINTS_TOTAL}`);
        }
        if (recipients.has(split.recipient_wallet)) {
            throw new Error(`duplicate payout recipient: ${split.recipient_wallet}`);
        }
        recipients.add(split.recipient_wallet);
        total += bps;
    }

    if (total > BASIS_POINTS_TOTAL) {
        throw new Error(`active payout splits allocate ${total} basis points, which exceeds ${BASIS_POINTS_TOTAL}`);
    }

    return active;
};

// Splits `amountUnits` between the active recipients using basis points (#495).
// Each partner's share is rounded down, and whatever the splits do not allocate
// stays with the merchant: a 3000 bps split of 100 USDC pays the partner 30 and
// leaves 70 with the merchant. Only when the splits add up to exactly 100% is
// there nobody left to keep the rounding remainder; it then goes to the largest
// share so the distributions sum to the full settled amount.
const allocatePayoutSplits = (amountUnits, splits) => {
    const total = toUnits(amountUnits);
    if (total <= 0n) throw new Error('amount must be greater than 0');

    const active = validatePayoutSplits(splits);
    if (active.length === 0) return [];

    let distributed = 0n;
    let allocatedBps = 0;
    const allocations = active.map((split) => {
        const share = (total * BigInt(split.percentage_basis_points)) / BASIS_POINTS_DENOMINATOR;
        distributed += share;
        allocatedBps += Number(split.percentage_basis_points);
        return { ...split, amount_units: share };
    });

    const remainder = total - distributed;
    if (allocatedBps === BASIS_POINTS_TOTAL && remainder > 0n) {
        let target = 0;
        for (let i = 1; i < allocations.length; i += 1) {
            if (allocations[i].percentage_basis_points > allocations[target].percentage_basis_points) target = i;
        }
        allocations[target].amount_units += remainder;
    }

    return allocations.filter((allocation) => allocation.amount_units > 0n);
};

// What the merchant keeps after the partners are paid
const merchantRetainedUnits = (amountUnits, allocations) =>
    toUnits(amountUnits) - allocations.reduce((sum, allocation) => sum + toUnits(allocation.amount_units), 0n);

// ==========================================
// STELLAR FORWARDER
// ==========================================
// Moves a split share from the merchant treasury to a partner with the token's
// `transfer_from` (#495). The merchant approves the split relayer as a spender
// once (`approve(merchant, relayer, amount, live_until_ledger)`), and the relayer
// then signs only as the spender, so the merchant wallet does not have to be the
// relayer account. A merchant that has not approved enough allowance makes the
// simulation fail before anything is submitted.
//
// `onPrepared(txHash)` is awaited after the transaction is signed and before it is
// sent, so the caller can persist the hash first: if the process stops after the
// submit, the next retry finds the hash and checks it instead of paying again.
// `server` is a Soroban RPC server from @stellar/stellar-sdk.
class SplitTransferError extends Error {
    constructor(message, { submitted = false, onChainFailure = false, txHash = null } = {}) {
        super(message);
        this.submitted = submitted;
        this.onChainFailure = onChainFailure;
        this.txHash = txHash;
    }
}

// The split transaction's time bounds; after this it can never be included
const SPLIT_TX_TIMEOUT_SECONDS = 60;

const createStellarSplitForwarder = ({
    server,
    sourceKeypair,
    tokenContractId,
    networkPassphrase,
    pollTimeoutMs = 30000,
    pollIntervalMs = 1000,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) => {
    const {
        Contract, Address, TransactionBuilder, Networks, nativeToScVal,
    } = require('@stellar/stellar-sdk');
    const passphrase = networkPassphrase || Networks.TESTNET;

    const transfer = async ({ from, to, amountUnits, onPrepared = async () => {} }) => {
        if (!server || !sourceKeypair || !tokenContractId) {
            throw new Error('Split forwarder is not configured with an RPC server, treasury key and token contract');
        }
        const spender = sourceKeypair.publicKey();
        const account = await server.getAccount(spender);
        const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: passphrase })
            .addOperation(new Contract(tokenContractId).call(
                'transfer_from',
                Address.fromString(spender).toScVal(),
                Address.fromString(from).toScVal(),
                Address.fromString(to).toScVal(),
                nativeToScVal(BigInt(toUnits(amountUnits)), { type: 'i128' }),
            ))
            .setTimeout(SPLIT_TX_TIMEOUT_SECONDS)
            .build();

        let prepared;
        try {
            prepared = await server.prepareTransaction(tx);
        } catch (err) {
            throw new SplitTransferError(
                `Split transfer simulation failed; the merchant must approve an allowance for the split relayer ${spender}: ${err.message}`,
            );
        }
        prepared.sign(sourceKeypair);
        const txHash = Buffer.from(prepared.hash()).toString('hex');
        await onPrepared(txHash);

        let response;
        try {
            response = await server.sendTransaction(prepared);
        } catch (err) {
            // The request may still have reached the network: let the retry pass check the hash
            throw new SplitTransferError(`Split transfer submission is unconfirmed: ${err.message}`, { submitted: true, txHash });
        }
        if (response.status !== 'PENDING' && response.status !== 'SUCCESS' && response.status !== 'DUPLICATE') {
            // Rejected before inclusion (e.g. TRY_AGAIN_LATER, ERROR): nothing moved
            throw new SplitTransferError(`Split transfer rejected (${response.status})`, { txHash });
        }

        const deadline = Date.now() + pollTimeoutMs;
        let confirmation;
        try {
            confirmation = await server.getTransaction(txHash);
            while (confirmation.status === 'NOT_FOUND' && Date.now() < deadline) {
                await sleep(pollIntervalMs);
                confirmation = await server.getTransaction(txHash);
            }
        } catch (err) {
            throw new SplitTransferError(`Split transfer status is unknown: ${err.message}`, { submitted: true, txHash });
        }
        if (confirmation.status === 'FAILED') {
            throw new SplitTransferError('Split transfer failed on-chain', { submitted: true, onChainFailure: true, txHash });
        }

        return { txHash, status: confirmation.status };
    };

    const status = async (txHash) => {
        const confirmation = await server.getTransaction(txHash);
        return confirmation.status;
    };

    const treasuryAddress = sourceKeypair.publicKey();
    return { transfer, status, treasuryAddress, spenderAddress: treasuryAddress };
};

// Returns async (merchantWallet) => boolean: whether the Orbit contract already
// splits this merchant's pulls (set_revenue_splits, #363). Off-chain splits must
// then stay off, or the partner would be paid twice for the same payment (#495).
const createOnChainRevenueSplitCheck = ({ server, contractId, networkPassphrase }) => {
    if (!server || !contractId) return null;
    const {
        Account, Address, Contract, Networks, TransactionBuilder, rpc, scValToNative,
    } = require('@stellar/stellar-sdk');
    return async (merchantWallet) => {
        const tx = new TransactionBuilder(new Account(merchantWallet, '0'), {
            fee: '100', networkPassphrase: networkPassphrase || Networks.TESTNET,
        })
            .addOperation(new Contract(contractId).call('get_revenue_splits', Address.fromString(merchantWallet).toScVal()))
            .setTimeout(30)
            .build();
        const sim = await server.simulateTransaction(tx);
        if (rpc.Api.isSimulationError(sim)) throw new Error(`get_revenue_splits simulation failed: ${sim.error}`);
        const splits = sim.result?.retval ? scValToNative(sim.result.retval) : [];
        return Array.isArray(splits) && splits.length > 0;
    };
};

// ==========================================
// SETTLEMENT SPLIT DISPATCHER
// ==========================================
// Distribution lifecycle (#495):
//   pending    row created, nothing signed yet (or an earlier attempt never got
//              as far as signing)
//   submitted  signed and possibly on the network; split_tx_hash is stored
//              before the submit, so its outcome can always be checked
//   settled    confirmed on-chain
//   failed     nothing moved: rejected before inclusion or FAILED on-chain
//   skipped    the merchant splits revenue on-chain with set_revenue_splits, so
//              the contract already paid the partners during the pull
// Retries resend pending and failed rows, and submitted rows whose transaction is
// FAILED, or NOT_FOUND after its time bounds expired. Every attempt is claimed with
// a compare-and-swap on `attempts`, so two workers never send the same row.
const RETRYABLE_STATUSES = ['pending', 'failed', 'submitted'];

const createPayoutSplitDispatcher = ({
    supabase,
    forwarder = null,
    logger = console,
    now = () => new Date(),
    getTreasuryWallet = null,
    // async (merchantWallet) => boolean. True when the contract already splits this
    // merchant's pulls (set_revenue_splits), in which case nothing is forwarded.
    hasOnChainRevenueSplits = null,
    maxAttempts = 5,
    // A submitted transaction that is still NOT_FOUND after this long has passed its
    // time bounds and can never be included, so it is safe to send a new one.
    resubmitAfterMs = (SPLIT_TX_TIMEOUT_SECONDS + 240) * 1000,
} = {}) => {
    const update = async (id, patch, guard = null) => {
        let query = supabase
            .from('payout_distributions')
            .update({ ...patch, updated_at: now().toISOString() })
            .eq('id', id);
        if (guard) for (const [column, value] of Object.entries(guard)) query = query.eq(column, value);
        const { data, error } = await query.select();
        if (error) throw error;
        return Array.isArray(data) ? data[0] ?? null : data;
    };

    // Creates (or re-uses) the distribution row that links a primary pull hash to
    // one recipient's forward transfer. The unique (primary_tx_hash,
    // recipient_wallet) index makes redelivered settlements safe.
    const claimDistribution = async ({ merchantId, subscriptionId, primaryTxHash, allocation, settledAt }) => {
        const record = {
            id: crypto.randomUUID(),
            merchant_id: merchantId,
            subscription_id: subscriptionId,
            primary_tx_hash: primaryTxHash,
            recipient_wallet: allocation.recipient_wallet,
            split_id: allocation.id ?? null,
            label: allocation.label ?? null,
            percentage_basis_points: allocation.percentage_basis_points,
            amount_usdc_units: allocation.amount_units.toString(),
            status: 'pending',
            attempts: 0,
            settled_at: settledAt,
            updated_at: now().toISOString(),
        };

        const { data, error } = await supabase
            .from('payout_distributions')
            .upsert([record], { onConflict: 'primary_tx_hash,recipient_wallet', ignoreDuplicates: true })
            .select();

        if (error) throw error;
        if (Array.isArray(data) && data.length > 0) return data[0];

        // Duplicate: an earlier delivery already created this distribution.
        const { data: existing, error: lookupError } = await supabase
            .from('payout_distributions')
            .select('*')
            .eq('primary_tx_hash', primaryTxHash)
            .eq('recipient_wallet', allocation.recipient_wallet)
            .maybeSingle();
        if (lookupError) throw lookupError;
        return existing;
    };

    const summary = (row, extra = {}) => ({
        id: row.id,
        recipient_wallet: row.recipient_wallet,
        status: row.status,
        tx_hash: row.split_tx_hash ?? null,
        amount_units: String(row.amount_usdc_units),
        ...(row.error ? { error: row.error } : {}),
        ...extra,
    });

    // Whether a row may be sent (again) now. Checks the chain for a stored hash.
    const resolveInFlight = async (row) => {
        if (row.status === 'settled' || row.status === 'skipped') return { send: false, row };
        // Nothing was signed for this row yet, so nothing can be on the network
        if (!row.split_tx_hash) return { send: true, row };

        // A hash is stored: the transaction may have landed, whatever the status says
        let chainStatus;
        try {
            chainStatus = await forwarder.status(row.split_tx_hash);
        } catch (err) {
            return { send: false, row: { ...row, error: `status check failed: ${err.message}` } };
        }
        if (chainStatus === 'SUCCESS') {
            const settled = await update(row.id, { status: 'settled', error: null }, { status: row.status, attempts: row.attempts ?? 0 });
            return { send: false, row: settled || { ...row, status: 'settled' } };
        }
        if (chainStatus === 'FAILED') return { send: true, row };
        // NOT_FOUND: wait until the transaction's time bounds have certainly passed
        const submittedAt = Date.parse(row.submitted_at || row.updated_at || 0);
        if (Number.isFinite(submittedAt) && now().getTime() - submittedAt >= resubmitAfterMs) return { send: true, row };
        return { send: false, row };
    };

    const treasuryFor = async (context, merchantId) => context.treasuryWallet
        || (typeof getTreasuryWallet === 'function' ? await getTreasuryWallet(merchantId) : null);

    // Sends one distribution row at most once per claimed attempt.
    const processDistribution = async (stored, context = {}) => {
        if (!stored) return null;
        // Work on a snapshot: the compare-and-swap guard must use the values this
        // worker read, not whatever another worker wrote in the meantime
        const row = { ...stored };
        if (!forwarder) return summary(row);

        const resolved = await resolveInFlight(row);
        if (!resolved.send) return summary(resolved.row, row.status !== 'pending' || row.split_tx_hash ? { replayed: true } : {});
        const attempts = Number(row.attempts ?? 0);
        if (attempts >= maxAttempts) return summary(row, { exhausted: true });

        // Compare-and-swap: only the worker that bumps `attempts` from n to n+1 sends
        const claimed = await update(
            row.id,
            { attempts: attempts + 1, status: 'pending', split_tx_hash: null, submitted_at: null, error: null },
            { attempts, status: row.status },
        );
        if (!claimed) return summary(row, { replayed: true });

        const fail = async (message, patch = {}) => {
            const failed = await update(claimed.id, { status: 'failed', error: message, ...patch });
            return summary(failed || { ...claimed, status: 'failed', error: message }, { attempted: true });
        };

        let treasuryWallet;
        try {
            treasuryWallet = await treasuryFor(context, claimed.merchant_id);
            if (!treasuryWallet) return await fail('Merchant treasury wallet is unknown; cannot forward split');
            if (typeof hasOnChainRevenueSplits === 'function' && await hasOnChainRevenueSplits(treasuryWallet)) {
                const skipped = await update(claimed.id, {
                    status: 'skipped',
                    error: 'Merchant splits revenue on-chain (set_revenue_splits); the contract already paid this partner',
                });
                return summary(skipped || { ...claimed, status: 'skipped' });
            }
        } catch (err) {
            // Could not decide safely (e.g. RPC down): leave it pending for the retry pass
            const pending = await update(claimed.id, { status: 'pending', error: err.message });
            return summary(pending || { ...claimed, error: err.message });
        }

        let current = claimed;
        const attempt = (r, extra = {}) => summary(r, { attempted: true, ...extra });
        try {
            const result = await forwarder.transfer({
                from: treasuryWallet,
                to: claimed.recipient_wallet,
                amountUnits: toUnits(claimed.amount_usdc_units),
                primaryTxHash: claimed.primary_tx_hash,
                onPrepared: async (txHash) => {
                    current = (await update(claimed.id, {
                        status: 'submitted', split_tx_hash: txHash, submitted_at: now().toISOString(),
                    })) || { ...claimed, status: 'submitted', split_tx_hash: txHash };
                },
            });
            const settled = result.status === 'SUCCESS';
            current = (await update(claimed.id, {
                status: settled ? 'settled' : 'submitted',
                split_tx_hash: result.txHash,
                error: null,
            })) || { ...current, status: settled ? 'settled' : 'submitted', split_tx_hash: result.txHash };

            // Audit log links the primary pull transaction hash to the secondary
            // split transfer hash for ledger reconciliation.
            await writeAuditLog(supabase, {
                merchantId: claimed.merchant_id,
                actorAddress: treasuryWallet,
                action: 'payout.split.forward',
                resourceType: 'payout_distribution',
                resourceId: claimed.id,
                changesBefore: null,
                changesAfter: {
                    primary_tx_hash: claimed.primary_tx_hash,
                    split_tx_hash: result.txHash,
                    subscription_id: claimed.subscription_id ?? null,
                    recipient_wallet: claimed.recipient_wallet,
                    amount_usdc_units: String(claimed.amount_usdc_units),
                    percentage_basis_points: claimed.percentage_basis_points,
                    status: current.status,
                    attempt: attempts + 1,
                },
            });
            return attempt(current);
        } catch (err) {
            logger.error?.('payout split forward failed', { primary_tx_hash: claimed.primary_tx_hash, recipient: claimed.recipient_wallet, error: err.message });
            if (err.submitted && !err.onChainFailure) {
                // Possibly on the network: keep the hash and let the retry pass check it
                const unknown = await update(claimed.id, { status: 'submitted', error: err.message });
                return attempt(unknown || { ...current, error: err.message });
            }
            return fail(err.message);
        }
    };

    // Entry point for the `payment.settled` event. Returns { skipped } when the
    // merchant has no active splits configured.
    const handlePaymentSettled = async ({
        merchantId,
        subscriptionId = null,
        primaryTxHash,
        amountUnits,
        treasuryWallet = null,
        settledAt = null,
        fetchImpl = globalThis.fetch,
    }) => {
        if (!supabase || !merchantId || !primaryTxHash) return { skipped: true, distributions: [] };

        const { data: splits, error } = await supabase
            .from('merchant_payout_splits')
            .select('*')
            .eq('merchant_id', merchantId)
            .eq('is_active', true);
        if (error) throw error;
        if (!splits || splits.length === 0) return { skipped: true, distributions: [] };

        let allocations;
        try {
            allocations = allocatePayoutSplits(amountUnits, splits);
        } catch (err) {
            logger.error?.('payout split configuration is invalid', { merchant_id: merchantId, error: err.message });
            return { skipped: true, distributions: [], error: err.message };
        }
        if (allocations.length === 0) return { skipped: true, distributions: [] };

        const context = {
            merchantId,
            subscriptionId,
            primaryTxHash,
            treasuryWallet,
            settledAt: settledAt || now().toISOString(),
        };

        const distributions = [];
        for (const allocation of allocations) {
            const row = await claimDistribution({ ...context, allocation });
            distributions.push(await processDistribution(row, context));
        }

        const forwarded = distributions.filter((d) => (d.status === 'settled' || d.status === 'submitted') && !d.replayed);
        if (forwarded.length > 0) {
            await dispatchWebhookEvent(supabase, {
                merchantId,
                eventType: 'payout.split.settled',
                payload: {
                    event: 'payout.split.settled',
                    primary_tx_hash: primaryTxHash,
                    subscription_id: subscriptionId,
                    amount_usdc_units: toUnits(amountUnits).toString(),
                    merchant_retained_usdc_units: merchantRetainedUnits(amountUnits, allocations).toString(),
                    distributions: forwarded,
                },
                fetchImpl,
            });
        }

        return {
            skipped: false,
            primary_tx_hash: primaryTxHash,
            merchant_retained_units: merchantRetainedUnits(amountUnits, allocations).toString(),
            distributions,
        };
    };

    // Retry pass: settles confirmed transfers and safely resends pending, failed and
    // expired ones. Safe to run from several workers at once.
    const reconcileDistributions = async ({ merchantId = null, limit = 100 } = {}) => {
        if (!supabase || !forwarder) return { checked: 0, updated: 0, retried: 0 };

        let query = supabase
            .from('payout_distributions')
            .select('*')
            .in('status', RETRYABLE_STATUSES)
            .order('created_at', { ascending: true })
            .limit(limit);
        if (merchantId) query = query.eq('merchant_id', merchantId);

        const { data: rows, error } = await query;
        if (error) throw error;

        let updated = 0;
        let retried = 0;
        for (const stored of rows ?? []) {
            const row = { ...stored };
            const result = await processDistribution(row);
            if (result && result.status !== row.status) updated += 1;
            if (result?.attempted) retried += 1;
        }

        return { checked: (rows ?? []).length, updated, retried };
    };

    return { handlePaymentSettled, reconcileDistributions, retryDistributions: reconcileDistributions, allocate: allocatePayoutSplits };
};

// ==========================================
// ROUTES
// ==========================================
const registerPayoutSplitRoutes = (app, getSupabase, authenticateMerchant, { dispatcher = null, resolveDispatcher = null } = {}) => {
    // Prefer a caller-supplied accessor so routes reuse the process-wide dispatcher
    // (including its configured Stellar forwarder). Falls back to a Supabase-only
    // dispatcher, whose reconcile pass is a no-op without a forwarder.
    const getDispatcher = resolveDispatcher || ((supabase) => dispatcher || createPayoutSplitDispatcher({ supabase }));

    app.get('/payout-splits', authenticateMerchant, async (req, res) => {
        try {
            const supabase = getSupabase();
            if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });

            const { data, error } = await supabase
                .from('merchant_payout_splits')
                .select('*')
                .eq('merchant_id', req.merchant.id)
                .order('created_at', { ascending: true });
            if (error) throw error;
            res.status(200).json({ payout_splits: data ?? [] });
        } catch (err) {
            console.error('Error listing payout splits:', err);
            sendServerError(res, err);
        }
    });

    app.post('/payout-splits', authenticateMerchant, async (req, res) => {
        const parseResult = createPayoutSplitSchema.safeParse(req.body);
        if (!parseResult.success) return res.status(400).json({ error: formatZodError(parseResult.error) });

        try {
            const supabase = getSupabase();
            if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });

            const { data: existing, error: existingError } = await supabase
                .from('merchant_payout_splits')
                .select('recipient_wallet, percentage_basis_points, is_active')
                .eq('merchant_id', req.merchant.id);
            if (existingError) throw existingError;

            const candidate = { ...parseResult.data, id: crypto.randomUUID() };
            try {
                validatePayoutSplits([...(existing ?? []), candidate]);
            } catch (err) {
                return res.status(422).json({ error: err.message });
            }

            const { data, error } = await supabase
                .from('merchant_payout_splits')
                .insert([{ ...parseResult.data, merchant_id: req.merchant.id }])
                .select()
                .single();
            if (error?.code === '23505') return res.status(409).json({ error: 'This recipient already has a payout split' });
            if (error) throw error;

            await writeAuditLog(supabase, {
                merchantId: req.merchant.id,
                action: 'payout_split.create',
                resourceType: 'payout_split',
                resourceId: data.id,
                changesBefore: null,
                changesAfter: data,
            });

            res.status(201).json({ message: 'Payout split created', payout_split: data });
        } catch (err) {
            console.error('Error creating payout split:', err);
            sendServerError(res, err);
        }
    });

    app.patch('/payout-splits/:id', authenticateMerchant, async (req, res) => {
        const parseResult = updatePayoutSplitSchema.safeParse(req.body);
        if (!parseResult.success) return res.status(400).json({ error: formatZodError(parseResult.error) });

        try {
            const supabase = getSupabase();
            if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });

            const { data: existing, error: existingError } = await supabase
                .from('merchant_payout_splits')
                .select('*')
                .eq('id', req.params.id)
                .eq('merchant_id', req.merchant.id)
                .maybeSingle();
            if (existingError) throw existingError;
            if (!existing) return res.status(404).json({ error: 'Payout split not found' });

            const { data: siblings, error: siblingsError } = await supabase
                .from('merchant_payout_splits')
                .select('recipient_wallet, percentage_basis_points, is_active')
                .eq('merchant_id', req.merchant.id);
            if (siblingsError) throw siblingsError;

            const updated = { ...existing, ...parseResult.data };
            try {
                validatePayoutSplits([...(siblings ?? []).filter((s) => s.recipient_wallet !== existing.recipient_wallet), updated]);
            } catch (err) {
                return res.status(422).json({ error: err.message });
            }

            const { data, error } = await supabase
                .from('merchant_payout_splits')
                .update({ ...parseResult.data, updated_at: new Date().toISOString() })
                .eq('id', existing.id)
                .select()
                .single();
            if (error) throw error;

            await writeAuditLog(supabase, {
                merchantId: req.merchant.id,
                action: 'payout_split.update',
                resourceType: 'payout_split',
                resourceId: data.id,
                changesBefore: existing,
                changesAfter: data,
            });

            res.status(200).json({ message: 'Payout split updated', payout_split: data });
        } catch (err) {
            console.error('Error updating payout split:', err);
            sendServerError(res, err);
        }
    });

    app.delete('/payout-splits/:id', authenticateMerchant, async (req, res) => {
        try {
            const supabase = getSupabase();
            if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });

            const { data, error } = await supabase
                .from('merchant_payout_splits')
                .update({ is_active: false, updated_at: new Date().toISOString() })
                .eq('id', req.params.id)
                .eq('merchant_id', req.merchant.id)
                .eq('is_active', true)
                .select()
                .maybeSingle();
            if (error) throw error;
            if (!data) return res.status(404).json({ error: 'Payout split not found or already inactive' });

            await writeAuditLog(supabase, {
                merchantId: req.merchant.id,
                action: 'payout_split.deactivate',
                resourceType: 'payout_split',
                resourceId: data.id,
                changesBefore: data,
                changesAfter: { ...data, is_active: false },
            });

            res.status(200).json({ message: 'Payout split deactivated', payout_split: data });
        } catch (err) {
            console.error('Error deactivating payout split:', err);
            sendServerError(res, err);
        }
    });

    app.get('/payout-distributions', authenticateMerchant, async (req, res) => {
        try {
            const supabase = getSupabase();
            if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });

            const { data, error } = await supabase
                .from('payout_distributions')
                .select('*')
                .eq('merchant_id', req.merchant.id)
                .order('created_at', { ascending: false })
                .limit(Math.min(Number(req.query.limit) || 100, 500));
            if (error) throw error;
            res.status(200).json({ payout_distributions: data ?? [] });
        } catch (err) {
            console.error('Error listing payout distributions:', err);
            sendServerError(res, err);
        }
    });

    app.post('/payout-distributions/reconcile', authenticateMerchant, async (req, res) => {
        try {
            const supabase = getSupabase();
            if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
            const summary = await getDispatcher(supabase).reconcileDistributions({ merchantId: req.merchant.id });
            res.status(200).json(summary);
        } catch (err) {
            console.error('Error reconciling payout distributions:', err);
            sendServerError(res, err);
        }
    });
};

module.exports = {
    BASIS_POINTS_DENOMINATOR,
    BASIS_POINTS_TOTAL,
    MAX_ACTIVE_PAYOUT_SPLITS,
    createPayoutSplitSchema,
    updatePayoutSplitSchema,
    validatePayoutSplits,
    allocatePayoutSplits,
    merchantRetainedUnits,
    SplitTransferError,
    SPLIT_TX_TIMEOUT_SECONDS,
    createStellarSplitForwarder,
    createOnChainRevenueSplitCheck,
    createPayoutSplitDispatcher,
    registerPayoutSplitRoutes,
};
