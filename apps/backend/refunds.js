// On-chain subscriber refunds (#487).
//
// A refund used to be an audit entry and a webhook: no tokens moved. It is now
// a Stellar transaction that the merchant signs, and nothing reports success
// until the transaction is confirmed on-chain.
//
//   1. POST /subscriptions/:id/refund  { payment_transaction_id?, amount? | prorated?, reason? }
//      Reserves the amount against one settled payment and returns an unsigned
//      transaction. refund_subscriber moves tokens with transfer_from, so when
//      the merchant's allowance to the Orbit contract is too small the first
//      transaction is a token `approve` (step "approve"); otherwise it is the
//      refund itself (step "refund").
//   2. POST /refunds/:id/submit  { signed_xdr } or { tx_hash }
//      An approval is submitted and answered with the refund transaction. A
//      refund is submitted and confirmed only when the contract's
//      subscriber_refunded event names the expected token, merchant, customer
//      and amount. Then the audit entry, tax record and payment.refunded
//      webhook are written.
//   3. POST /refunds/:id/cancel releases a reservation that was never submitted.
//
// Amounts are raw token units everywhere in this API (USDC has 7 decimals, so
// 1 USDC = 10000000), the same unit as plans.usdc_amount and
// payment_transactions.amount_usdc_units. The payment_refunds trigger rejects
// any reservation above what is left of the payment, also under parallel requests.
const {
    Address, Contract, Keypair, Networks, StrKey, TransactionBuilder, nativeToScVal, scValToNative,
} = require('@stellar/stellar-sdk');
const crypto = require('crypto');
const { z } = require('zod');
const { dispatchWebhookEvent } = require('./webhooks');
const { getActorAddress, getClientIp, writeAuditLog } = require('./audit');
const { formatZodError, isNoRowsError } = require('./routes/shared');

const TX_TIMEOUT_SECONDS = 300;
// Allowance lifetime requested by the approval transaction (~1 day of ledgers)
const APPROVAL_LEDGERS = 17280;
// Statuses that hold part of a payment
const RESERVING = ['pending', 'submitted', 'confirmed'];
const REFUND_SELECT = 'id, merchant_id, payment_transaction_id, subscription_id, customer_wallet_address, token_contract_id, amount_usdc_units, reason, status, tx_hash, failure_reason, expires_at, created_at, confirmed_at';

const unitsSchema = z.union([
    z.string().regex(/^\d+$/, 'amount must be a whole number of raw token units'),
    z.number().int('amount must be a whole number of raw token units').nonnegative(),
]).transform((value) => BigInt(value));

const requestSchema = z.object({
    payment_transaction_id: z.string().uuid('payment_transaction_id must be a UUID').optional(),
    amount: unitsSchema.optional(),
    prorated: z.boolean().optional(),
    reason: z.string().trim().max(500).optional(),
}).strict().refine((body) => !(body.amount !== undefined && body.prorated), {
    message: 'Send either amount or prorated, not both',
});

const submitSchema = z.object({
    signed_xdr: z.string().min(1).optional(),
    tx_hash: z.string().regex(/^[a-f0-9]{64}$/i, 'tx_hash must be a 64-character hex hash').optional(),
}).strict().refine((body) => Boolean(body.signed_xdr) !== Boolean(body.tx_hash), {
    message: 'Send either signed_xdr or tx_hash',
});

const chainConfig = () => ({
    contractId: process.env.ORBIT_CONTRACT_ID,
    tokenId: process.env.USDC_CONTRACT_ID || process.env.TOKEN_CONTRACT_ID,
    networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
    rpcUrl: process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org',
});

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, extra });

const isActiveReservation = (refund, at) => refund.status === 'submitted'
    || refund.status === 'confirmed'
    || (refund.status === 'pending' && new Date(refund.expires_at).getTime() > at.getTime());

/** The single contract call in a transaction, decoded, or null. */
const describeCall = (tx) => {
    const call = tx.operations.length === 1 && tx.operations[0].type === 'invokeHostFunction'
        ? tx.operations[0].func?.invokeContract
        : null;
    if (!call) return null;
    try {
        return {
            contract: StrKey.encodeContract(call.contractAddress.contractId.value),
            fn: call.functionName.toString(),
            args: call.args.map((arg) => scValToNative(arg)),
        };
    } catch {
        return null;
    }
};

/**
 * The amount of a subscriber_refunded event from the Orbit contract for this
 * merchant, customer and token, or null.
 */
const confirmedRefundAmount = (confirmation, { contractId, merchantWallet, customerWallet, tokenId }) => {
    const events = confirmation?.events?.contractEventsXdr;
    if (!Array.isArray(events)) return null;
    for (const event of events.flat()) {
        try {
            const issuer = event.contractId();
            if (!issuer || StrKey.encodeContract(issuer) !== contractId) continue;
            const topics = event.body().v0().topics().map(scValToNative);
            if (topics[0] !== 'subscriber_refunded' || topics[1] !== merchantWallet || topics[2] !== customerWallet) continue;
            const data = scValToNative(event.body().v0().data());
            if (!Array.isArray(data) || data.length !== 2 || data[0] !== tokenId) continue;
            return BigInt(data[1]);
        } catch {
            continue;
        }
    }
    return null;
};

const createRefunds = ({
    getSorobanServer,
    waitForTransaction,
    getFetchImpl = () => globalThis.fetch,
    pollTimeoutMs = () => 30000,
    pollIntervalMs = () => 1000,
    now = () => new Date(),
} = {}) => {
    const server = () => getSorobanServer(chainConfig().rpcUrl);

    const requireChain = () => {
        const config = chainConfig();
        if (!StrKey.isValidContract(config.contractId || '')) {
            throw httpError(503, 'ORBIT_CONTRACT_ID is not configured; refunds cannot be sent');
        }
        if (!StrKey.isValidContract(config.tokenId || '')) {
            throw httpError(503, 'USDC_CONTRACT_ID is not configured; refunds cannot be sent');
        }
        return config;
    };

    const loadSubscription = async (supabase, id, merchantId) => {
        const { data: sub, error } = await supabase
            .from('subscriptions')
            .select('*, plans(*, merchants(id, wallet_address))')
            .eq('id', id)
            .single();
        if (isNoRowsError(error) || !sub) return null;
        if (error) throw error;
        if (sub.plans?.merchant_id !== merchantId) return null;
        return sub;
    };

    const loadPayment = async (supabase, sub, paymentId) => {
        let query = supabase
            .from('payment_transactions')
            .select('*')
            .eq('subscription_id', sub.id)
            .eq('merchant_id', sub.plans.merchant_id);
        if (paymentId) query = query.eq('id', paymentId);
        const { data, error } = await query.order('settled_at', { ascending: false }).limit(1);
        if (error) throw error;
        return (data || [])[0] || null;
    };

    const refundsForPayment = async (supabase, paymentId) => {
        const { data, error } = await supabase
            .from('payment_refunds')
            .select(REFUND_SELECT)
            .eq('payment_transaction_id', paymentId)
            .in('status', RESERVING);
        if (error) throw error;
        return data || [];
    };

    const refundableUnits = async (supabase, payment) => {
        const at = now();
        const reserved = (await refundsForPayment(supabase, payment.id))
            .filter((refund) => isActiveReservation(refund, at))
            .reduce((sum, refund) => sum + BigInt(refund.amount_usdc_units), 0n);
        const remaining = BigInt(payment.amount_usdc_units) - reserved;
        return remaining > 0n ? remaining : 0n;
    };

    // The unused share of the cycle the payment paid for
    const proratedUnits = (payment, plan) => {
        const interval = BigInt(plan?.interval_seconds || 0);
        if (interval <= 0n) throw httpError(422, 'The plan has no billing interval to prorate');
        const paidAt = BigInt(Math.floor(new Date(payment.settled_at).getTime() / 1000));
        const nowSeconds = BigInt(Math.floor(now().getTime() / 1000));
        const unused = paidAt + interval - nowSeconds;
        if (unused <= 0n) return 0n;
        const capped = unused > interval ? interval : unused;
        return (BigInt(payment.amount_usdc_units) * capped) / interval;
    };

    const simulateRead = async (soroban, config, sourceWallet, contractId, fn, args) => {
        const account = await soroban.getAccount(sourceWallet);
        const tx = new TransactionBuilder(account, { fee: '100', networkPassphrase: config.networkPassphrase })
            .addOperation(new Contract(contractId).call(fn, ...args))
            .setTimeout(TX_TIMEOUT_SECONDS)
            .build();
        const result = await soroban.simulateTransaction(tx);
        if (!result?.result?.retval) return null;
        return scValToNative(result.result.retval);
    };

    const currentAllowance = async (soroban, config, merchantWallet) => {
        try {
            const value = await simulateRead(soroban, config, merchantWallet, config.tokenId, 'allowance', [
                Address.fromString(merchantWallet).toScVal(),
                Address.fromString(config.contractId).toScVal(),
            ]);
            return value === null || value === undefined ? 0n : BigInt(value);
        } catch {
            return 0n;
        }
    };

    const buildApproval = async (soroban, config, merchantWallet, amount) => {
        const account = await soroban.getAccount(merchantWallet);
        const { sequence } = await soroban.getLatestLedger();
        const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: config.networkPassphrase })
            .addOperation(new Contract(config.tokenId).call('approve',
                Address.fromString(merchantWallet).toScVal(),
                Address.fromString(config.contractId).toScVal(),
                nativeToScVal(amount, { type: 'i128' }),
                nativeToScVal(Number(sequence) + APPROVAL_LEDGERS, { type: 'u32' })))
            .setTimeout(TX_TIMEOUT_SECONDS)
            .build();
        return (await soroban.prepareTransaction(tx)).toEnvelope().toXDR('base64');
    };

    const buildRefund = async (soroban, config, refund, merchantWallet) => {
        const account = await soroban.getAccount(merchantWallet);
        const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: config.networkPassphrase })
            .addOperation(new Contract(config.contractId).call('refund_subscriber',
                Address.fromString(merchantWallet).toScVal(),
                Address.fromString(refund.customer_wallet_address).toScVal(),
                Address.fromString(refund.token_contract_id).toScVal(),
                nativeToScVal(BigInt(refund.amount_usdc_units), { type: 'i128' })))
            .setTimeout(TX_TIMEOUT_SECONDS)
            .build();
        return (await soroban.prepareTransaction(tx)).toEnvelope().toXDR('base64');
    };

    // The next transaction for a pending refund: an approval when the allowance is short
    const nextTransaction = async (supabase, refund, merchantWallet) => {
        const config = requireChain();
        const soroban = server();
        const amount = BigInt(refund.amount_usdc_units);
        const allowance = await currentAllowance(soroban, config, merchantWallet);
        const step = allowance >= amount ? 'refund' : 'approve';
        const transactionXdr = step === 'approve'
            ? await buildApproval(soroban, config, merchantWallet, amount)
            : await buildRefund(soroban, config, refund, merchantWallet);
        const expiresAt = new Date(now().getTime() + TX_TIMEOUT_SECONDS * 1000).toISOString();
        const { error } = await supabase.from('payment_refunds')
            .update({ expires_at: expiresAt })
            .eq('id', refund.id)
            .eq('status', 'pending');
        if (error) throw error;
        return {
            status: 202,
            body: {
                message: step === 'approve'
                    ? 'Approve the refund amount for the Orbit contract, then send the signed transaction to the submit_url.'
                    : 'Sign the refund transaction with the merchant wallet, then send it to the submit_url.',
                refund: { ...serialize(refund), status: 'pending', expires_at: expiresAt },
                step,
                transaction_xdr: transactionXdr,
                network_passphrase: config.networkPassphrase,
                merchant_address: merchantWallet,
                expires_in_seconds: TX_TIMEOUT_SECONDS,
                submit_url: `/refunds/${refund.id}/submit`,
                cancel_url: `/refunds/${refund.id}/cancel`,
            },
        };
    };

    const serialize = (refund) => ({
        id: refund.id,
        subscription_id: refund.subscription_id,
        payment_transaction_id: refund.payment_transaction_id,
        customer_wallet_address: refund.customer_wallet_address,
        token_contract_id: refund.token_contract_id,
        amount_units: String(refund.amount_usdc_units),
        reason: refund.reason || null,
        status: refund.status,
        tx_hash: refund.tx_hash || null,
        failure_reason: refund.failure_reason || null,
        expires_at: refund.expires_at,
        created_at: refund.created_at,
        confirmed_at: refund.confirmed_at || null,
    });

    // Step 1
    const requestRefund = async (supabase, { id, merchant, body, req }) => {
        const parsed = requestSchema.safeParse(body || {});
        if (!parsed.success) return { status: 400, body: { error: formatZodError(parsed.error) } };
        const sub = await loadSubscription(supabase, id, merchant.id);
        if (!sub) return { status: 404, body: { error: 'Subscription not found' } };
        const payment = await loadPayment(supabase, sub, parsed.data.payment_transaction_id);
        if (!payment) return { status: 404, body: { error: 'No settled payment found to refund' } };
        const config = requireChain();
        const merchantWallet = sub.plans?.merchants?.wallet_address || merchant.wallet_address;

        const refundable = await refundableUnits(supabase, payment);
        let amount = parsed.data.amount;
        if (parsed.data.prorated) amount = proratedUnits(payment, sub.plans);
        if (amount === undefined) amount = refundable;
        if (amount <= 0n) return { status: 422, body: { error: 'Nothing is left to refund for this payment', refundable_units: refundable.toString() } };
        if (amount > refundable) {
            return { status: 422, body: { error: 'The refund is larger than what is left of the payment', refundable_units: refundable.toString() } };
        }

        const { data: refund, error } = await supabase.from('payment_refunds').insert([{
            id: crypto.randomUUID(),
            merchant_id: sub.plans.merchant_id,
            payment_transaction_id: payment.id,
            subscription_id: sub.id,
            customer_wallet_address: payment.customer_wallet_address || sub.customer_wallet_address,
            token_contract_id: config.tokenId,
            amount_usdc_units: amount.toString(),
            reason: parsed.data.reason || null,
            status: 'pending',
            expires_at: new Date(now().getTime() + TX_TIMEOUT_SECONDS * 1000).toISOString(),
        }]).select(REFUND_SELECT).single();
        if (error) {
            // Raised by the payment_refunds trigger when a parallel request reserved first
            if (error.code === '23514' || /refund_exceeds_payment/.test(error.message || '')) {
                return { status: 409, body: { error: 'The refund is larger than what is left of the payment' } };
            }
            throw error;
        }

        try {
            return await nextTransaction(supabase, refund, merchantWallet);
        } catch (err) {
            await markFailed(supabase, refund, 'Could not prepare the refund transaction');
            throw err;
        }
    };

    const loadRefund = async (supabase, refundId, merchantId) => {
        const { data, error } = await supabase
            .from('payment_refunds')
            .select(REFUND_SELECT)
            .eq('id', refundId)
            .eq('merchant_id', merchantId)
            .maybeSingle();
        if (error) throw error;
        return data;
    };

    const markFailed = async (supabase, refund, failureReason, status = 'failed') => {
        const { error } = await supabase.from('payment_refunds')
            .update({ status, failure_reason: failureReason })
            .eq('id', refund.id)
            .in('status', ['pending', 'submitted']);
        if (error) throw error;
    };

    const verifySignedBy = (tx, wallet) => {
        const key = Keypair.fromPublicKey(wallet);
        return tx.signatures.some(({ signature }) => key.verify(tx.hash(), signature.value));
    };

    // Step 2
    const submitRefund = async (supabase, { id, merchant, body, req }) => {
        const parsed = submitSchema.safeParse(body || {});
        if (!parsed.success) return { status: 400, body: { error: formatZodError(parsed.error) } };
        const refund = await loadRefund(supabase, id, merchant.id);
        if (!refund) return { status: 404, body: { error: 'Refund not found' } };
        if (refund.status === 'confirmed') {
            return { status: 200, body: { message: 'Refund already confirmed', refund: serialize(refund) } };
        }
        if (refund.status === 'failed' || refund.status === 'cancelled') {
            return { status: 409, body: { error: `This refund is ${refund.status}; request a new one`, refund: serialize(refund) } };
        }
        const config = requireChain();
        const sub = await loadSubscription(supabase, refund.subscription_id, merchant.id);
        if (!sub) return { status: 404, body: { error: 'Refund not found' } };
        const merchantWallet = sub.plans?.merchants?.wallet_address || merchant.wallet_address;
        const soroban = server();

        if (refund.status === 'pending' && !parsed.data.tx_hash && new Date(refund.expires_at).getTime() <= now().getTime()) {
            await markFailed(supabase, refund, 'The refund was not signed in time');
            return { status: 409, body: { error: 'The refund was not signed in time; request a new one' } };
        }

        let txHash = parsed.data.tx_hash;
        if (parsed.data.signed_xdr) {
            let signedTx;
            try {
                signedTx = TransactionBuilder.fromXDR(parsed.data.signed_xdr, config.networkPassphrase);
            } catch {
                return { status: 400, body: { error: 'signed_xdr is not a valid Stellar transaction envelope' } };
            }
            const call = describeCall(signedTx);
            const amount = BigInt(refund.amount_usdc_units);
            const isApproval = refund.status === 'pending'
                && call?.contract === refund.token_contract_id
                && call.fn === 'approve'
                && call.args[0] === merchantWallet
                && call.args[1] === config.contractId
                && BigInt(call.args[2]) >= amount;
            const isRefund = call?.contract === config.contractId
                && call.fn === 'refund_subscriber'
                && call.args[0] === merchantWallet
                && call.args[1] === refund.customer_wallet_address
                && call.args[2] === refund.token_contract_id
                && BigInt(call.args[3]) === amount;
            if (signedTx.source !== merchantWallet || (!isApproval && !isRefund)) {
                return { status: 400, body: { error: 'The signed transaction does not match this refund' } };
            }
            if (!verifySignedBy(signedTx, merchantWallet)) {
                return { status: 401, body: { error: 'A valid merchant wallet signature is required' } };
            }
            const sent = await soroban.sendTransaction(signedTx);
            if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE' && sent.status !== 'SUCCESS') {
                if (isRefund) await markFailed(supabase, refund, `Transaction submission failed (${sent.status})`);
                return { status: 422, body: { error: `Transaction submission failed (${sent.status})` } };
            }
            if (isApproval) {
                const approval = await waitForTransaction(soroban, sent.hash, { timeoutMs: pollTimeoutMs(), intervalMs: pollIntervalMs() });
                if (approval.status !== 'SUCCESS') {
                    return { status: approval.status === 'NOT_FOUND' ? 202 : 422, body: {
                        error: approval.status === 'NOT_FOUND'
                            ? 'The approval is not confirmed yet; send it again in a moment'
                            : 'The approval transaction failed on-chain',
                        approval_tx_hash: sent.hash,
                    } };
                }
                return nextTransaction(supabase, refund, merchantWallet);
            }
            txHash = sent.hash;
        }

        // Record the hash before waiting, so the reservation outlives its expiry
        const { data: submitted, error: submitError } = await supabase.from('payment_refunds')
            .update({ status: 'submitted', tx_hash: txHash })
            .eq('id', refund.id)
            .in('status', ['pending', 'submitted'])
            .select(REFUND_SELECT)
            .maybeSingle();
        if (submitError) {
            if (submitError.code === '23505') return { status: 409, body: { error: 'This transaction is already recorded for another refund' } };
            throw submitError;
        }
        const current = submitted || { ...refund, status: 'submitted', tx_hash: txHash };

        const confirmation = await waitForTransaction(soroban, txHash, { timeoutMs: pollTimeoutMs(), intervalMs: pollIntervalMs() });
        if (confirmation.status === 'NOT_FOUND') {
            return { status: 202, body: { message: 'Refund submitted but not yet confirmed; send { tx_hash } to the submit_url again', refund: serialize(current) } };
        }
        if (confirmation.status !== 'SUCCESS') {
            await markFailed(supabase, current, 'The refund transaction failed on-chain');
            return { status: 422, body: { error: 'The refund transaction failed on-chain', refund: serialize({ ...current, status: 'failed' }) } };
        }
        const refunded = confirmedRefundAmount(confirmation, {
            contractId: config.contractId,
            merchantWallet,
            customerWallet: current.customer_wallet_address,
            tokenId: current.token_contract_id,
        });
        if (refunded === null || refunded !== BigInt(current.amount_usdc_units)) {
            await markFailed(supabase, current, 'The confirmed transaction does not refund this amount to this customer');
            return { status: 422, body: { error: 'The confirmed transaction does not refund this amount to this customer' } };
        }
        return confirm(supabase, current, sub, req);
    };

    const confirm = async (supabase, refund, sub, req) => {
        const confirmedAt = now().toISOString();
        const { data: confirmed, error } = await supabase.from('payment_refunds')
            .update({ status: 'confirmed', confirmed_at: confirmedAt, failure_reason: null })
            .eq('id', refund.id)
            .eq('status', 'submitted')
            .select(REFUND_SELECT)
            .maybeSingle();
        if (error) throw error;
        // A concurrent submit confirmed it first and sent the notifications
        if (!confirmed) return { status: 200, body: { message: 'Refund already confirmed', refund: serialize({ ...refund, status: 'confirmed' }) } };

        const merchantId = refund.merchant_id;
        await writeAuditLog(supabase, {
            merchantId,
            actorAddress: getActorAddress(req, refund.customer_wallet_address),
            action: 'subscription.refund',
            resourceType: 'subscription',
            resourceId: refund.subscription_id,
            ipAddress: getClientIp(req),
            changesBefore: null,
            changesAfter: {
                refund_id: refund.id,
                payment_transaction_id: refund.payment_transaction_id,
                amount_units: String(refund.amount_usdc_units),
                reason: refund.reason || null,
                tx_hash: refund.tx_hash,
            },
        });

        // Tax reports list the refund as a negative amount to the customer
        const { error: taxError } = await supabase.from('tax_transactions').insert([{
            merchant_id: merchantId,
            recipient_wallet: refund.customer_wallet_address,
            amount: `-${refund.amount_usdc_units}`,
            currency: 'USDC_UNITS',
            tax_type: 'refund',
            created_at: confirmedAt,
        }]);
        if (taxError) console.error('Error recording refund for tax reporting:', refund.id, taxError);

        await dispatchWebhookEvent(supabase, {
            merchantId,
            eventType: 'payment.refunded',
            payload: {
                event: 'payment.refunded',
                refund_id: refund.id,
                subscription_id: refund.subscription_id,
                payment_transaction_id: refund.payment_transaction_id,
                customer_wallet_address: refund.customer_wallet_address,
                token_contract_id: refund.token_contract_id,
                refund_amount_units: String(refund.amount_usdc_units),
                reason: refund.reason || 'Customer refund request',
                transaction_hash: refund.tx_hash,
                confirmed_at: confirmedAt,
            },
            fetchImpl: getFetchImpl(),
        });

        return { status: 200, body: { message: 'Refund confirmed on-chain', refund: serialize(confirmed) } };
    };

    // Step 3
    const cancelRefund = async (supabase, { id, merchant }) => {
        const refund = await loadRefund(supabase, id, merchant.id);
        if (!refund) return { status: 404, body: { error: 'Refund not found' } };
        if (refund.status === 'submitted') {
            return { status: 409, body: { error: 'The refund was already submitted; send { tx_hash } to the submit_url to finish it' } };
        }
        if (refund.status !== 'pending') {
            return { status: 200, body: { message: `Refund is ${refund.status}`, refund: serialize(refund) } };
        }
        await markFailed(supabase, refund, 'Cancelled by the merchant', 'cancelled');
        return { status: 200, body: { message: 'Refund cancelled', refund: serialize({ ...refund, status: 'cancelled' }) } };
    };

    const listRefunds = async (supabase, { id, merchant }) => {
        const sub = await loadSubscription(supabase, id, merchant.id);
        if (!sub) return { status: 404, body: { error: 'Subscription not found' } };
        const { data, error } = await supabase.from('payment_refunds')
            .select(REFUND_SELECT)
            .eq('subscription_id', sub.id)
            .order('created_at', { ascending: false });
        if (error) throw error;
        return { status: 200, body: { refunds: (data || []).map(serialize) } };
    };

    return { requestRefund, submitRefund, cancelRefund, listRefunds };
};

const registerRefundRoutes = (app, { getSupabase, authenticateMerchant, refunds }) => {
    const handle = (step) => async (req, res) => {
        try {
            const supabase = getSupabase();
            if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
            const result = await step(supabase, { id: req.params.id, merchant: req.merchant, body: req.body, req });
            res.set('Cache-Control', 'no-store').status(result.status).json(result.body);
        } catch (err) {
            console.error('Error processing refund:', err);
            res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not process the refund', ...(err.extra || {}) });
        }
    };
    app.post('/subscriptions/:id/refund', authenticateMerchant, handle(refunds.requestRefund));
    app.get('/subscriptions/:id/refunds', authenticateMerchant, handle(refunds.listRefunds));
    app.post('/refunds/:id/submit', authenticateMerchant, handle(refunds.submitRefund));
    app.post('/refunds/:id/cancel', authenticateMerchant, handle(refunds.cancelRefund));
};

module.exports = {
    createRefunds,
    registerRefundRoutes,
    confirmedRefundAmount,
};
