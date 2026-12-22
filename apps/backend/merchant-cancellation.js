// Merchant cancellation that closes the vault on-chain (#501).
//
// Cancelling only in the database left the customer's vault and allowance open,
// so the merchant could still call pull_funds directly. The flow is now:
//
//   1. POST /subscriptions/:id/cancel
//      Builds an unsigned merchant_cancel_vault(merchant, user) transaction and moves
//      the subscription to 'cancelling', which stops every pull at once. The dashboard
//      signs it in the merchant's wallet; an API client receives it and signs it itself.
//   2. POST /subscriptions/:id/cancel/submit  { signed_xdr } or { tx_hash }
//      Submits (or looks up) the transaction. Only when get_vault confirms that the
//      vault is gone does the subscription become 'cancelled', subscription.cancelled
//      sent and its credentials revoked.
//   3. POST /subscriptions/:id/cancel/abort
//      The merchant rejected the signature: the previous status comes back unchanged.
//
// One vault (user, merchant) can back several plans of the same merchant (#481). While
// another open subscription still needs it, the vault is left open and only this
// subscription is cancelled. A vault that is already gone needs no transaction.
// Every step can be repeated safely.
const {
    Address, Contract, Keypair, Networks, StrKey, TransactionBuilder,
} = require('@stellar/stellar-sdk');
const { z } = require('zod');
const { fetchVault } = require('./reconciliation');
const { dispatchWebhookEvent } = require('./webhooks');
const { getActorAddress, getClientIp, writeAuditLog } = require('./audit');
const { formatZodError, isNoRowsError } = require('./routes/shared');

const CANCELLING = 'cancelling';
const CANCELLED = 'cancelled';
// Statuses of another subscription that still need the shared vault
const NEEDS_VAULT = (status) => status !== CANCELLED && status !== CANCELLING;
const TX_TIMEOUT_SECONDS = 300;

const submitSchema = z.object({
    signed_xdr: z.string().min(1).optional(),
    tx_hash: z.string().regex(/^[a-f0-9]{64}$/i, 'tx_hash must be a 64-character hex hash').optional(),
}).strict().refine((body) => Boolean(body.signed_xdr) !== Boolean(body.tx_hash), {
    message: 'Send either signed_xdr or tx_hash',
});

const chainConfig = () => ({
    contractId: process.env.ORBIT_CONTRACT_ID,
    networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
    rpcUrl: process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org',
});

// Same shape check as /submit-pull: exactly one contract call
const describeCancelTransaction = (tx, { contractId }) => {
    const call = tx.operations.length === 1 && tx.operations[0].type === 'invokeHostFunction'
        ? tx.operations[0].func?.invokeContract
        : null;
    if (!call) return null;
    try {
        return {
            fn: call.functionName.toString(),
            contractMatches: StrKey.encodeContract(call.contractAddress.contractId.value) === contractId,
            args: call.args.map((arg) => Address.fromScVal(arg).toString()),
        };
    } catch {
        return null;
    }
};

const createMerchantCancellation = ({
    getSorobanServer,
    waitForTransaction,
    getCredentialService,
    getFetchImpl = () => globalThis.fetch,
    getEventBus = () => null,
    pollTimeoutMs = () => 30000,
    pollIntervalMs = () => 1000,
    now = () => new Date(),
} = {}) => {
    const server = () => getSorobanServer(chainConfig().rpcUrl);

    const loadSubscription = async (supabase, id, merchantId) => {
        const { data: sub, error } = await supabase
            .from('subscriptions')
            .select('*, plans(*, merchants(id, wallet_address))')
            .eq('id', id)
            .single();
        if (isNoRowsError(error) || !sub) return null;
        if (error) throw error;
        // Never disclose whether another merchant owns this subscription
        if (sub.plans?.merchant_id !== merchantId) return null;
        return sub;
    };

    // Other open subscriptions this wallet holds with the same merchant: they share the vault
    const subscriptionsSharingVault = async (supabase, sub) => {
        const { data, error } = await supabase
            .from('subscriptions')
            .select('id, status, plan_id, plans!inner(merchant_id)')
            .eq('customer_wallet_address', sub.customer_wallet_address)
            .eq('plans.merchant_id', sub.plans.merchant_id)
            .neq('id', sub.id);
        if (error) throw error;
        return (data || []).filter((row) => NEEDS_VAULT(row.status));
    };

    const vaultState = async (sub, merchantWallet) => {
        const config = chainConfig();
        if (!StrKey.isValidContract(config.contractId || '')) {
            const error = new Error('ORBIT_CONTRACT_ID is not configured; the vault cannot be closed');
            error.status = 503;
            throw error;
        }
        return (await fetchVault(server(), config, sub.customer_wallet_address, merchantWallet)).state;
    };

    // Ends the subscription in the database, after the vault is confirmed closed or not needed
    const finalize = async (supabase, sub, { req, reason, txHash = null, vaultClosed, vaultKeptFor = [] }) => {
        const merchantId = sub.plans.merchant_id;
        const changesBefore = { status: sub.status === CANCELLING ? sub.cancellation_previous_status || CANCELLING : sub.status };
        const changesAfter = {
            status: CANCELLED,
            next_dunning_retry_at: null,
            cancelled_at: now().toISOString(),
            cancellation_tx_hash: txHash || sub.cancellation_tx_hash || null,
            cancellation_reason: reason || sub.cancellation_reason || 'merchant_requested',
        };
        const { data: updated, error } = await supabase
            .from('subscriptions')
            .update(changesAfter)
            .eq('id', sub.id)
            .neq('status', CANCELLED)
            .select()
            .maybeSingle();
        if (error) throw error;
        // A concurrent request finished first: nothing more to send
        if (!updated) return { status: 200, body: { message: 'Subscription already cancelled', subscription_id: sub.id, status: CANCELLED } };

        // Cancelled subscribers lose their verifiable credentials (#132). Verification
        // also re-checks the status, so a failure here only delays the revocation record.
        try {
            await getCredentialService()?.revocations.revokeSubscription(supabase, sub.id, 'subscription_cancelled');
        } catch (revokeErr) {
            console.error('Error revoking credentials for cancelled subscription:', sub.id, revokeErr);
        }

        await writeAuditLog(supabase, {
            merchantId,
            actorAddress: getActorAddress(req, sub.customer_wallet_address),
            action: 'subscription.cancel',
            resourceType: 'subscription',
            resourceId: sub.id,
            ipAddress: getClientIp(req),
            changesBefore,
            changesAfter: { ...changesAfter, vault_closed: vaultClosed, vault_kept_for: vaultKeptFor },
        });

        await dispatchWebhookEvent(supabase, {
            merchantId,
            eventType: 'subscription.cancelled',
            payload: {
                event: 'subscription.cancelled',
                subscription_id: sub.id,
                customer_wallet_address: sub.customer_wallet_address,
                reason: changesAfter.cancellation_reason,
                vault_closed: vaultClosed,
                ...(changesAfter.cancellation_tx_hash ? { transaction_hash: changesAfter.cancellation_tx_hash } : {}),
            },
            fetchImpl: getFetchImpl(),
        });

        getEventBus()?.publish('vaultCancelled', {
            merchantId, subscriptionId: sub.id, id: sub.id, status: CANCELLED,
        }).catch((err) => console.error('Subscription cancellation stream failed:', err));

        return {
            status: 200,
            body: {
                message: vaultClosed
                    ? 'Subscription cancelled; the vault is closed on-chain'
                    : 'Subscription cancelled; the vault stays open for the customer\'s other plans',
                subscription: updated,
                vault_closed: vaultClosed,
                ...(vaultKeptFor.length ? { vault_kept_for: vaultKeptFor } : {}),
            },
        };
    };

    const buildCancelTransaction = async (sub, merchantWallet) => {
        const config = chainConfig();
        const soroban = server();
        const account = await soroban.getAccount(merchantWallet);
        const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: config.networkPassphrase })
            .addOperation(new Contract(config.contractId).call('merchant_cancel_vault',
                Address.fromString(merchantWallet).toScVal(),
                Address.fromString(sub.customer_wallet_address).toScVal()))
            .setTimeout(TX_TIMEOUT_SECONDS)
            .build();
        const prepared = await soroban.prepareTransaction(tx);
        return prepared.toEnvelope().toXDR('base64');
    };

    // Step 1
    const requestCancellation = async (supabase, { id, merchant, reason, req }) => {
        const sub = await loadSubscription(supabase, id, merchant.id);
        if (!sub) return { status: 404, body: { error: 'Subscription not found' } };
        if (sub.status === CANCELLED) {
            return { status: 200, body: { message: 'Subscription already cancelled', subscription: sub, status: CANCELLED } };
        }
        const merchantWallet = sub.plans?.merchants?.wallet_address || merchant.wallet_address;
        const cancelReason = reason || sub.cancellation_reason || 'merchant_requested';

        const sharing = await subscriptionsSharingVault(supabase, sub);
        if (sharing.length > 0) {
            return finalize(supabase, sub, { req, reason: cancelReason, vaultClosed: false, vaultKeptFor: sharing.map((row) => row.id) });
        }

        const state = await vaultState(sub, merchantWallet);
        if (state === 'missing') {
            return finalize(supabase, sub, { req, reason: cancelReason, vaultClosed: true });
        }

        // Build first: if the RPC fails, the subscription stays exactly as it was
        const transactionXdr = await buildCancelTransaction(sub, merchantWallet);

        if (sub.status !== CANCELLING) {
            const { error } = await supabase
                .from('subscriptions')
                .update({
                    status: CANCELLING,
                    cancellation_previous_status: sub.status,
                    cancellation_requested_at: now().toISOString(),
                    cancellation_reason: cancelReason,
                    next_dunning_retry_at: null,
                })
                .eq('id', sub.id)
                .eq('status', sub.status);
            if (error) throw error;
            await writeAuditLog(supabase, {
                merchantId: sub.plans.merchant_id,
                actorAddress: getActorAddress(req, sub.customer_wallet_address),
                action: 'subscription.cancel_requested',
                resourceType: 'subscription',
                resourceId: sub.id,
                ipAddress: getClientIp(req),
                changesBefore: { status: sub.status },
                changesAfter: { status: CANCELLING, reason: cancelReason },
            });
        }

        return {
            status: 202,
            body: {
                message: 'Sign this transaction with the merchant wallet, then send it to the submit_url. '
                    + 'Pulls are stopped; the subscription is cancelled once the vault is closed on-chain.',
                subscription_id: sub.id,
                status: CANCELLING,
                transaction_xdr: transactionXdr,
                network_passphrase: chainConfig().networkPassphrase,
                merchant_address: merchantWallet,
                expires_in_seconds: TX_TIMEOUT_SECONDS,
                submit_url: `/subscriptions/${sub.id}/cancel/submit`,
                abort_url: `/subscriptions/${sub.id}/cancel/abort`,
            },
        };
    };

    // Step 2
    const submitCancellation = async (supabase, { id, merchant, body, req }) => {
        const parsed = submitSchema.safeParse(body || {});
        if (!parsed.success) return { status: 400, body: { error: formatZodError(parsed.error) } };
        const sub = await loadSubscription(supabase, id, merchant.id);
        if (!sub) return { status: 404, body: { error: 'Subscription not found' } };
        if (sub.status === CANCELLED) {
            return { status: 200, body: { message: 'Subscription already cancelled', subscription: sub, status: CANCELLED } };
        }
        if (sub.status !== CANCELLING) {
            return { status: 409, body: { error: 'Request the cancellation first with POST /subscriptions/:id/cancel' } };
        }
        const merchantWallet = sub.plans?.merchants?.wallet_address || merchant.wallet_address;
        const config = chainConfig();
        const soroban = server();

        let txHash = parsed.data.tx_hash;
        let confirmation;
        if (parsed.data.signed_xdr) {
            let signedTx;
            try {
                signedTx = TransactionBuilder.fromXDR(parsed.data.signed_xdr, config.networkPassphrase);
            } catch {
                return { status: 400, body: { error: 'signed_xdr is not a valid Stellar transaction envelope' } };
            }
            const call = describeCancelTransaction(signedTx, config);
            const matches = signedTx.source === merchantWallet
                && call?.fn === 'merchant_cancel_vault'
                && call.contractMatches
                && call.args[0] === merchantWallet
                && call.args[1] === sub.customer_wallet_address;
            if (!matches) return { status: 400, body: { error: "Signed transaction does not close this subscription's vault" } };
            const merchantKey = Keypair.fromPublicKey(merchantWallet);
            if (!signedTx.signatures.some(({ signature }) => merchantKey.verify(signedTx.hash(), signature.value))) {
                return { status: 401, body: { error: 'A valid merchant wallet signature is required' } };
            }
            const sent = await soroban.sendTransaction(signedTx);
            if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE' && sent.status !== 'SUCCESS') {
                return restoreAfterFailure(supabase, sub, req, `Transaction submission failed (${sent.status})`);
            }
            txHash = sent.hash;
        }
        confirmation = await waitForTransaction(soroban, txHash, { timeoutMs: pollTimeoutMs(), intervalMs: pollIntervalMs() });

        // get_vault is the source of truth: a successful transaction is not enough on its own
        const state = await vaultState(sub, merchantWallet);
        if (state === 'missing') {
            return finalize(supabase, sub, { req, txHash, vaultClosed: true });
        }
        if (confirmation.status === 'NOT_FOUND') {
            await supabase.from('subscriptions').update({ cancellation_tx_hash: txHash }).eq('id', sub.id);
            return {
                status: 202,
                body: {
                    message: 'Transaction submitted but not yet confirmed; send { tx_hash } to the submit_url again',
                    status: CANCELLING,
                    tx_hash: txHash,
                },
            };
        }
        return restoreAfterFailure(supabase, sub, req, confirmation.status === 'SUCCESS'
            ? 'The transaction succeeded but the vault is still open on-chain'
            : 'The cancellation transaction failed on-chain', txHash);
    };

    // The vault is still open: put the subscription back as it was
    const restoreAfterFailure = async (supabase, sub, req, message, txHash = null) => {
        await restorePreviousStatus(supabase, sub, req, 'subscription.cancel_failed');
        return { status: 422, body: { error: `${message}. The subscription was left unchanged.`, ...(txHash ? { tx_hash: txHash } : {}) } };
    };

    const restorePreviousStatus = async (supabase, sub, req, action) => {
        const previous = sub.cancellation_previous_status || 'active';
        const { error } = await supabase
            .from('subscriptions')
            .update({
                status: previous,
                cancellation_previous_status: null,
                cancellation_requested_at: null,
                cancellation_reason: null,
            })
            .eq('id', sub.id)
            .eq('status', CANCELLING);
        if (error) throw error;
        await writeAuditLog(supabase, {
            merchantId: sub.plans.merchant_id,
            actorAddress: getActorAddress(req, sub.customer_wallet_address),
            action,
            resourceType: 'subscription',
            resourceId: sub.id,
            ipAddress: getClientIp(req),
            changesBefore: { status: CANCELLING },
            changesAfter: { status: previous },
        });
        return previous;
    };

    // Step 3
    const abortCancellation = async (supabase, { id, merchant, req }) => {
        const sub = await loadSubscription(supabase, id, merchant.id);
        if (!sub) return { status: 404, body: { error: 'Subscription not found' } };
        if (sub.status !== CANCELLING) {
            return { status: 200, body: { message: 'No cancellation is pending', subscription_id: sub.id, status: sub.status } };
        }
        // The merchant may have signed and submitted elsewhere after all
        const merchantWallet = sub.plans?.merchants?.wallet_address || merchant.wallet_address;
        if (await vaultState(sub, merchantWallet) === 'missing') {
            return finalize(supabase, sub, { req, vaultClosed: true });
        }
        const previous = await restorePreviousStatus(supabase, sub, req, 'subscription.cancel_aborted');
        return { status: 200, body: { message: 'Cancellation aborted; the subscription is unchanged', subscription_id: sub.id, status: previous } };
    };

    return { requestCancellation, submitCancellation, abortCancellation };
};

const registerMerchantCancellationRoutes = (app, { getSupabase, authenticateMerchant, cancellation }) => {
    const handle = (step) => async (req, res) => {
        try {
            const supabase = getSupabase();
            if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
            const result = await step(supabase, {
                id: req.params.id, merchant: req.merchant, reason: req.body?.reason, body: req.body, req,
            });
            res.set('Cache-Control', 'no-store').status(result.status).json(result.body);
        } catch (err) {
            console.error('Error cancelling subscription:', err);
            res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not cancel the subscription' });
        }
    };
    app.post('/subscriptions/:id/cancel', authenticateMerchant, handle(cancellation.requestCancellation));
    app.post('/subscriptions/:id/cancel/submit', authenticateMerchant, handle(cancellation.submitCancellation));
    app.post('/subscriptions/:id/cancel/abort', authenticateMerchant, handle(cancellation.abortCancellation));
};

module.exports = {
    CANCELLING,
    createMerchantCancellation,
    registerMerchantCancellationRoutes,
};
