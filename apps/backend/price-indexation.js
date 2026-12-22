const { sendServerError } = require('./server-error');
// Recurring plan price indexation (#164), with subscriber consent (#500).
//
// What a customer pays is fixed in their on-chain vault (pull_funds charges the
// vault's amount_per_interval), so a new plan price reaches an existing subscriber
// only when they sign new vault terms. The pipeline:
//   1. A merchant schedules a change in `plan_price_schedules`. The effective date
//      must leave the full advance notice (default 30 days), and the merchant picks
//      what happens to customers who do not answer (`non_response_action`):
//      `keep_old_price` (default) or `cancel`.
//   2. When the change enters its notice window, every open subscription gets a
//      request in `plan_price_reauthorizations` with a link to the approval page
//      (/price-change/<token>), emailed where the subscription has an address.
//   3. On the approval page the customer signs a new token allowance and
//      `update_vault_terms`. The request becomes `authorized`, and the
//      subscription's `agreed_usdc_amount` the new price, only once get_vault shows
//      the new amount. Signing opens after the customer's last payment due before
//      the effective date, so the new price is never charged early.
//   4. On the effective date the plan's price changes, for new subscribers.
//   5. A request still pending a grace period after the effective date expires:
//      the customer keeps the old price, or, with `cancel` and only after full
//      notice, the subscription moves to `cancelling` and the merchant closes the
//      vault with POST /subscriptions/:id/cancel (#501).
const crypto = require('crypto');
const { z } = require('zod');
const { Address, Contract, Networks, StrKey, TransactionBuilder, nativeToScVal, rpc } = require('@stellar/stellar-sdk');
const { dispatchWebhookEvent } = require('./webhooks');
const { writeAuditLog } = require('./audit');
const { fetchVault } = require('./reconciliation');
const { formatUsdc } = require('./invoices');
const { createEmailDispatcher } = require('./receipt-email');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_ADVANCE_NOTICE_DAYS = 30;
const MAX_ADVANCE_NOTICE_DAYS = 365;
// Days after the effective date a customer can still approve before the request expires
const DEFAULT_REAUTHORIZATION_GRACE_DAYS = 7;
const DEFAULT_WORKER_INTERVAL_MS = 15 * 60 * 1000;
const NOTIFIABLE_STATUSES = ['scheduled'];
const APPLICABLE_STATUSES = ['scheduled', 'notified'];
const OPEN_SUBSCRIPTION_STATUSES = ['active', 'past_due'];
const NON_RESPONSE_ACTIONS = ['keep_old_price', 'cancel'];
// Allowance signed with the new terms: the same 12 cycles as checkout
const ALLOWANCE_CYCLES = 12;
const ALLOWANCE_EXTRA_LEDGERS = 120960;
const TX_TIMEOUT_SECONDS = 300;

const createPriceScheduleSchema = z.object({
    effective_date: z.coerce.date({ message: 'effective_date must be a valid date' }),
    new_usdc_amount: z.coerce
        .number()
        .int('new_usdc_amount must be an integer in raw token units')
        .positive('new_usdc_amount must be greater than 0'),
    new_price_amount: z.coerce.number().positive('new_price_amount must be greater than 0').optional(),
    advance_notice_days: z.coerce
        .number()
        .int()
        .min(0)
        .max(MAX_ADVANCE_NOTICE_DAYS)
        .optional()
        .default(DEFAULT_ADVANCE_NOTICE_DAYS),
    non_response_action: z.enum(NON_RESPONSE_ACTIONS).optional().default('keep_old_price'),
});

const authorizeSchema = z.object({
    tx_hash: z.string().regex(/^[a-f0-9]{64}$/i, 'tx_hash must be a 64-character hex hash').optional(),
}).strict();

const formatZodError = (err) => {
    const issue = err.issues[0];
    const field = issue.path.join('.') || 'input';
    return `Invalid input on ${field}: ${issue.message}`;
};

const toDate = (value) => (value instanceof Date ? value : new Date(value));
const isoOrNull = (value) => (value ? toDate(value).toISOString() : null);
const noticeDaysOf = (schedule) => (Number.isFinite(Number(schedule?.advance_notice_days))
    ? Number(schedule.advance_notice_days)
    : DEFAULT_ADVANCE_NOTICE_DAYS);

// Whole days between now and the effective date (negative once it has passed).
const daysUntil = (effectiveDate, now = new Date()) =>
    Math.ceil((toDate(effectiveDate).getTime() - toDate(now).getTime()) / DAY_MS);

// True while a still-scheduled change sits inside its advance-notice window. The
// window opens a day early so a worker that runs every few minutes still gives
// the full notice.
const isWithinNoticeWindow = (schedule, now = new Date()) => {
    if (schedule.status !== 'scheduled') return false;
    const remainingMs = toDate(schedule.effective_date).getTime() - toDate(now).getTime();
    return remainingMs >= 0 && remainingMs <= (noticeDaysOf(schedule) + 1) * DAY_MS;
};

// The customer was told at least the full notice period before the effective date
const hadFullNotice = (schedule, notifiedAt) => Boolean(notifiedAt)
    && toDate(schedule.effective_date).getTime() - toDate(notifiedAt).getTime() >= noticeDaysOf(schedule) * DAY_MS;

// Link to the approval page; the token alone identifies the request
const buildReauthorizationUrl = (subscriptionId, token, { frontendUrl } = {}) => {
    const baseUrl = frontendUrl || process.env.FRONTEND_URL || 'https://useorbit.xyz';
    return `${baseUrl}/price-change/${encodeURIComponent(token)}`;
};

const customerEmailOf = (subscription) => {
    const email = subscription?.metadata?.email || subscription?.metadata?.customer_email || subscription?.customer_email;
    return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
};

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[ch]));

const formatAmount = (units) => {
    try { return formatUsdc(units); } catch { return `${units} units`; }
};

const renderPriceChangeEmail = ({ merchantName, planName, currentAmount, newAmount, effectiveDate, nonResponseAction, url }) => {
    const date = toDate(effectiveDate).toUTCString().slice(0, 16);
    const fallback = nonResponseAction === 'cancel'
        ? 'If you do not approve it, your subscription will end after that date.'
        : 'If you do not approve it, you keep paying the current price.';
    return `<!doctype html><html><body style="font-family:sans-serif">
<p>${escapeHtml(merchantName)} is changing the price of <strong>${escapeHtml(planName)}</strong>.</p>
<table cellpadding="4"><tr><td>Current price</td><td>${escapeHtml(currentAmount === null ? 'unknown' : formatAmount(currentAmount))}</td></tr>
<tr><td>New price</td><td><strong>${escapeHtml(formatAmount(newAmount))}</strong></td></tr>
<tr><td>From</td><td>${escapeHtml(date)}</td></tr></table>
<p>The new price applies to you only once you approve it with your wallet. ${escapeHtml(fallback)}</p>
<p><a href="${escapeHtml(url)}">Review and approve the new price</a></p>
</body></html>`;
};

const chainConfig = () => ({
    contractId: process.env.ORBIT_CONTRACT_ID || process.env.SOROBAN_CONTRACT_ID,
    networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
    rpcUrl: process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org',
});

const defaultSorobanServer = (url) => new rpc.Server(url, { allowHttp: url.startsWith('http://') });

const statusError = (status, message) => Object.assign(new Error(message), { status });

// ==========================================
// WORKER
// ==========================================
const createPriceIndexationWorker = ({
    supabase,
    logger = console,
    now = () => new Date(),
    fetchImpl,
    frontendUrl,
    emailDispatcher,
    reauthorizationGraceDays = DEFAULT_REAUTHORIZATION_GRACE_DAYS,
} = {}) => {
    let dispatcher = emailDispatcher;
    const mailer = () => {
        if (!dispatcher) dispatcher = createEmailDispatcher({ fetchImpl: fetchImpl || globalThis.fetch, logger });
        return dispatcher;
    };

    const notifySchedule = async (schedule) => {
        const { data: plan, error: planError } = await supabase
            .from('plans')
            .select('*, merchants(id, name, wallet_address)')
            .eq('id', schedule.plan_id)
            .single();
        if (planError) throw planError;
        if (!plan) return { schedule_id: schedule.id, notified: 0, emailed: 0 };

        const { data: subscriptions, error: subsError } = await supabase
            .from('subscriptions')
            .select('id, customer_wallet_address, status, agreed_usdc_amount, metadata')
            .eq('plan_id', schedule.plan_id)
            .in('status', OPEN_SUBSCRIPTION_STATUSES);
        if (subsError) throw subsError;

        const noticeDays = noticeDaysOf(schedule);
        const notifiedAt = now().toISOString();
        // Requests stay open a little after the effective date, so a customer whose
        // last old-price payment falls just before it still has time to approve
        const expiresAt = new Date(toDate(schedule.effective_date).getTime() + reauthorizationGraceDays * DAY_MS).toISOString();
        const nonResponseAction = schedule.non_response_action || 'keep_old_price';
        const notices = [];
        let emailed = 0;

        for (const subscription of subscriptions ?? []) {
            const currentAmount = subscription.agreed_usdc_amount ?? plan.usdc_amount ?? null;
            // Already paying the new price: nothing to approve
            if (currentAmount !== null && String(currentAmount) === String(schedule.new_usdc_amount)) continue;

            // One request per (schedule, subscription); a rerun reuses it
            const { data: existing } = await supabase
                .from('plan_price_reauthorizations')
                .select('*')
                .eq('schedule_id', schedule.id)
                .eq('subscription_id', subscription.id)
                .maybeSingle();
            if (existing && existing.status !== 'pending') continue;

            const reauth = existing
                ?? (await supabase.from('plan_price_reauthorizations').insert([{
                    schedule_id: schedule.id,
                    subscription_id: subscription.id,
                    token: crypto.randomBytes(24).toString('hex'),
                    status: 'pending',
                    expires_at: expiresAt,
                    customer_notified_at: notifiedAt,
                }]).select().single()).data;
            if (!reauth) continue;

            const reauthorizationUrl = buildReauthorizationUrl(subscription.id, reauth.token, { frontendUrl });

            const to = customerEmailOf(subscription);
            if (to) {
                try {
                    const sent = await mailer().send({
                        to,
                        subject: `${plan.merchants?.name || 'Your merchant'} is changing the price of ${plan.name || 'your subscription'}`,
                        html: renderPriceChangeEmail({
                            merchantName: plan.merchants?.name || 'Your merchant',
                            planName: plan.name || 'your subscription',
                            currentAmount,
                            newAmount: schedule.new_usdc_amount,
                            effectiveDate: schedule.effective_date,
                            nonResponseAction,
                            url: reauthorizationUrl,
                        }),
                    });
                    if (!sent?.skipped) emailed += 1;
                } catch (err) {
                    logger.error?.('price change notice email failed', { subscription_id: subscription.id, error: err.message });
                }
            }

            await writeAuditLog(supabase, {
                merchantId: plan.merchant_id,
                actorAddress: subscription.customer_wallet_address,
                action: 'subscription.price_change_notice',
                resourceType: 'subscription',
                resourceId: subscription.id,
                changesBefore: { usdc_amount: currentAmount },
                changesAfter: {
                    schedule_id: schedule.id,
                    new_usdc_amount: String(schedule.new_usdc_amount),
                    effective_date: isoOrNull(schedule.effective_date),
                    advance_notice_days: noticeDays,
                    non_response_action: nonResponseAction,
                    reauthorization_url: reauthorizationUrl,
                    emailed: Boolean(to),
                },
            });

            notices.push({
                subscription_id: subscription.id,
                customer_wallet_address: subscription.customer_wallet_address,
                current_usdc_amount: currentAmount === null ? null : String(currentAmount),
                reauthorization_url: reauthorizationUrl,
                emailed: Boolean(to),
            });
        }

        await supabase
            .from('plan_price_schedules')
            .update({ status: 'notified', notified_at: notifiedAt, updated_at: notifiedAt })
            .eq('id', schedule.id)
            .eq('status', 'scheduled');

        await writeAuditLog(supabase, {
            merchantId: plan.merchant_id,
            action: 'plan.price_change_notified',
            resourceType: 'plan_price_schedule',
            resourceId: schedule.id,
            changesBefore: { status: schedule.status },
            changesAfter: {
                status: 'notified',
                plan_id: schedule.plan_id,
                new_usdc_amount: String(schedule.new_usdc_amount),
                effective_date: isoOrNull(schedule.effective_date),
                affected_subscriptions: notices.length,
                emailed,
            },
        });

        // Subscribers without an email address are reached through the merchant
        await dispatchWebhookEvent(supabase, {
            merchantId: plan.merchant_id,
            eventType: 'plan.price_change_upcoming',
            payload: {
                event: 'plan.price_change_upcoming',
                plan_id: schedule.plan_id,
                schedule_id: schedule.id,
                usdc_amount: plan.usdc_amount,
                new_usdc_amount: schedule.new_usdc_amount,
                effective_date: isoOrNull(schedule.effective_date),
                advance_notice_days: noticeDays,
                days_until_effective: daysUntil(schedule.effective_date, now()),
                non_response_action: nonResponseAction,
                approval_deadline: expiresAt,
                subscribers: notices,
            },
            fetchImpl,
        });

        return { schedule_id: schedule.id, notified: notices.length, emailed };
    };

    // Changes the plan's price, which new subscribers pay. Existing subscribers keep
    // what their vault charges until they approve the new terms.
    const applySchedule = async (schedule) => {
        const { data: plan, error: planError } = await supabase
            .from('plans')
            .select('*')
            .eq('id', schedule.plan_id)
            .single();
        if (planError) throw planError;
        if (!plan) return { schedule_id: schedule.id, applied: false };

        const update = {
            usdc_amount: schedule.new_usdc_amount,
            updated_at: now().toISOString(),
        };
        if (schedule.new_price_amount !== null && schedule.new_price_amount !== undefined) {
            update.price_amount = schedule.new_price_amount;
        }

        const { error: updateError } = await supabase.from('plans').update(update).eq('id', schedule.plan_id);
        if (updateError) throw updateError;

        await supabase
            .from('plan_price_schedules')
            .update({ status: 'applied', applied_at: now().toISOString(), updated_at: now().toISOString() })
            .eq('id', schedule.id);

        const { data: requests } = await supabase
            .from('plan_price_reauthorizations')
            .select('id, status, subscription_id')
            .eq('schedule_id', schedule.id);
        const authorized = (requests || []).filter((row) => row.status === 'authorized').map((row) => row.subscription_id);
        const pending = (requests || []).filter((row) => row.status === 'pending').map((row) => row.subscription_id);

        await writeAuditLog(supabase, {
            merchantId: plan.merchant_id,
            action: 'plan.price_change_applied',
            resourceType: 'plan_price_schedule',
            resourceId: schedule.id,
            changesBefore: { usdc_amount: plan.usdc_amount, price_amount: plan.price_amount },
            changesAfter: {
                usdc_amount: schedule.new_usdc_amount,
                price_amount: update.price_amount ?? plan.price_amount,
                effective_date: isoOrNull(schedule.effective_date),
                authorized_subscriptions: authorized.length,
                pending_subscriptions: pending.length,
            },
        });

        await dispatchWebhookEvent(supabase, {
            merchantId: plan.merchant_id,
            eventType: 'plan.price_changed',
            payload: {
                event: 'plan.price_changed',
                plan_id: schedule.plan_id,
                schedule_id: schedule.id,
                previous_usdc_amount: plan.usdc_amount,
                new_usdc_amount: schedule.new_usdc_amount,
                effective_date: isoOrNull(schedule.effective_date),
                // Existing subscribers pay the new price only after approving it
                authorized_subscription_ids: authorized,
                pending_subscription_ids: pending,
            },
            fetchImpl,
        });

        return {
            schedule_id: schedule.id,
            applied: true,
            previous_usdc_amount: String(plan.usdc_amount),
            new_usdc_amount: String(schedule.new_usdc_amount),
        };
    };

    // Ends the requests nobody answered, by the merchant's choice for the schedule
    const expireRequests = async ({ merchantId } = {}) => {
        const result = { expired: 0, cancelling: 0, errors: 0 };
        const { data: overdue, error } = await supabase
            .from('plan_price_reauthorizations')
            .select('*, plan_price_schedules(*), subscriptions(id, status, customer_wallet_address, plan_id)')
            .eq('status', 'pending')
            .lte('expires_at', now().toISOString());
        if (error) throw error;

        const bySchedule = new Map();
        for (const reauth of overdue ?? []) {
            const schedule = reauth.plan_price_schedules;
            if (!schedule || (merchantId && schedule.merchant_id !== merchantId)) continue;
            try {
                const sub = reauth.subscriptions;
                const open = sub && OPEN_SUBSCRIPTION_STATUSES.includes(sub.status);
                // Without the full notice a customer is never cancelled for not answering
                const cancel = schedule.non_response_action === 'cancel'
                    && schedule.status !== 'cancelled'
                    && open
                    && hadFullNotice(schedule, reauth.customer_notified_at || reauth.created_at);
                const resolution = cancel ? 'cancelled' : 'kept_old_price';

                const { data: claimed, error: claimError } = await supabase
                    .from('plan_price_reauthorizations')
                    .update({ status: 'expired', resolution })
                    .eq('id', reauth.id)
                    .eq('status', 'pending')
                    .select()
                    .maybeSingle();
                if (claimError) throw claimError;
                if (!claimed) continue; // authorized or expired meanwhile
                result.expired += 1;

                const group = bySchedule.get(schedule.id) || { schedule, kept: [], cancelling: [] };
                bySchedule.set(schedule.id, group);

                if (!cancel) {
                    group.kept.push(reauth.subscription_id);
                    continue;
                }
                // Pulls stop at once; the merchant closes the vault with POST /subscriptions/:id/cancel
                const { data: moved, error: moveError } = await supabase
                    .from('subscriptions')
                    .update({
                        status: 'cancelling',
                        cancellation_previous_status: sub.status,
                        cancellation_requested_at: now().toISOString(),
                        cancellation_reason: 'price_change_not_accepted',
                        next_dunning_retry_at: null,
                    })
                    .eq('id', sub.id)
                    .eq('status', sub.status)
                    .select('id')
                    .maybeSingle();
                if (moveError) throw moveError;
                if (!moved) {
                    group.kept.push(reauth.subscription_id);
                    continue;
                }
                result.cancelling += 1;
                group.cancelling.push(reauth.subscription_id);
                await writeAuditLog(supabase, {
                    merchantId: schedule.merchant_id,
                    actorAddress: sub.customer_wallet_address,
                    action: 'subscription.cancel_requested',
                    resourceType: 'subscription',
                    resourceId: sub.id,
                    changesBefore: { status: sub.status },
                    changesAfter: { status: 'cancelling', reason: 'price_change_not_accepted', schedule_id: schedule.id },
                });
            } catch (err) {
                result.errors += 1;
                logger.error?.('price change request expiry failed', { reauthorization_id: reauth.id, error: err.message });
            }
        }

        for (const { schedule, kept, cancelling } of bySchedule.values()) {
            await dispatchWebhookEvent(supabase, {
                merchantId: schedule.merchant_id,
                eventType: 'plan.price_change_expired',
                payload: {
                    event: 'plan.price_change_expired',
                    plan_id: schedule.plan_id,
                    schedule_id: schedule.id,
                    new_usdc_amount: schedule.new_usdc_amount,
                    non_response_action: schedule.non_response_action || 'keep_old_price',
                    kept_old_price_subscription_ids: kept,
                    // Close each vault with POST /subscriptions/:id/cancel
                    cancelling_subscription_ids: cancelling,
                },
                fetchImpl,
            });
        }
        return result;
    };

    // Notices run first so a schedule is never applied without being announced.
    // With merchantId, only that merchant's schedules are processed.
    const runOnce = async ({ merchantId } = {}) => {
        const metrics = { notified: 0, emailed: 0, applied: 0, expired: 0, cancelling: 0, errors: 0 };
        if (!supabase) return metrics;
        const scoped = (query) => (merchantId ? query.eq('merchant_id', merchantId) : query);

        const { data: pending, error: pendingError } = await scoped(supabase
            .from('plan_price_schedules')
            .select('*')
            .in('status', NOTIFIABLE_STATUSES));
        if (pendingError) throw pendingError;

        for (const schedule of pending ?? []) {
            if (!isWithinNoticeWindow(schedule, now())) continue;
            try {
                const result = await notifySchedule(schedule);
                metrics.notified += result.notified;
                metrics.emailed += result.emailed;
            } catch (err) {
                metrics.errors += 1;
                logger.error?.('price indexation notification failed', { schedule_id: schedule.id, error: err.message });
            }
        }

        const { data: due, error: dueError } = await scoped(supabase
            .from('plan_price_schedules')
            .select('*')
            .in('status', APPLICABLE_STATUSES)
            .lte('effective_date', now().toISOString()));
        if (dueError) throw dueError;

        for (const schedule of due ?? []) {
            try {
                await applySchedule(schedule);
                metrics.applied += 1;
            } catch (err) {
                metrics.errors += 1;
                logger.error?.('price indexation apply failed', { schedule_id: schedule.id, error: err.message });
            }
        }

        const expiry = await expireRequests({ merchantId });
        metrics.expired += expiry.expired;
        metrics.cancelling += expiry.cancelling;
        metrics.errors += expiry.errors;

        return metrics;
    };

    const start = (intervalMs = DEFAULT_WORKER_INTERVAL_MS) => {
        let stopped = false;
        let current = null;
        const tick = async () => {
            current = runOnce().catch((err) => {
                logger.error?.('price indexation worker run failed', { error: err.message });
                return { notified: 0, applied: 0, errors: 1 };
            });
            await current;
            current = null;
            if (!stopped) timer = setTimeout(tick, intervalMs);
        };
        let timer = setTimeout(tick, 0);
        if (typeof timer.unref === 'function') timer.unref();

        return {
            async stop() {
                stopped = true;
                clearTimeout(timer);
                await current;
            },
            runOnce,
        };
    };

    return { runOnce, start, notifySchedule, applySchedule, expireRequests };
};

// ==========================================
// SUBSCRIBER APPROVAL
// ==========================================
const REQUEST_COLUMNS = '*, plan_price_schedules(*), subscriptions(*, plans(*, merchants(id, name, wallet_address)))';

const loadRequest = async (supabase, token) => {
    if (!token) return null;
    const { data, error } = await supabase
        .from('plan_price_reauthorizations')
        .select(REQUEST_COLUMNS)
        .eq('token', token)
        .maybeSingle();
    if (error) throw error;
    return data || null;
};

// Why a request can no longer be approved, or null while it can
const closedReason = (reauth, now) => {
    if (reauth.plan_price_schedules?.status === 'cancelled') return { status: 410, body: { error: 'The merchant withdrew this price change', code: 'withdrawn' } };
    if (reauth.status === 'expired' || toDate(reauth.expires_at) <= toDate(now)) {
        return { status: 410, body: { error: 'This price change request has expired', code: 'expired', resolution: reauth.resolution ?? null } };
    }
    const sub = reauth.subscriptions;
    if (!sub || !OPEN_SUBSCRIPTION_STATUSES.includes(sub.status)) {
        return { status: 409, body: { error: 'This subscription is no longer active', code: 'subscription_closed' } };
    }
    return null;
};

// Signing is open once the next payment due at the old price falls on or after the
// effective date, so approving early never makes an earlier payment cost more
const signingWindow = (vault, effectiveDate, now) => {
    const effectiveMs = toDate(effectiveDate).getTime();
    if (toDate(now).getTime() >= effectiveMs) return { open: true };
    const nextDueMs = (Number(vault.lastPullTimestamp) + Number(vault.intervalSeconds)) * 1000;
    if (vault.lastPullTimestamp > 0 && nextDueMs >= effectiveMs) return { open: true };
    return {
        open: false,
        next_payment_due_at: vault.lastPullTimestamp > 0 ? new Date(nextDueMs).toISOString() : null,
        opens_by: new Date(effectiveMs).toISOString(),
    };
};

const createPriceChangeApprovals = ({
    getSorobanServer = defaultSorobanServer,
    getFetchImpl = () => globalThis.fetch,
    now = () => new Date(),
} = {}) => {
    const server = () => getSorobanServer(chainConfig().rpcUrl);

    const lookupVault = async (sub) => {
        const config = chainConfig();
        if (!StrKey.isValidContract(config.contractId || '')) throw statusError(503, 'ORBIT_CONTRACT_ID is not configured');
        return fetchVault(server(), config, sub.customer_wallet_address, sub.plans?.merchants?.wallet_address);
    };

    // Another open subscription of this wallet with the same merchant uses the same
    // vault (#481): new terms would change what it pays too
    const sharedVaultWith = async (supabase, sub) => {
        const { data, error } = await supabase
            .from('subscriptions')
            .select('id, status, plans(merchant_id)')
            .eq('customer_wallet_address', sub.customer_wallet_address)
            .neq('id', sub.id)
            .neq('status', 'cancelled');
        if (error) throw error;
        return (data || []).filter((row) => row.plans?.merchant_id === sub.plans?.merchant_id).map((row) => row.id);
    };

    const describe = async (supabase, token) => {
        const reauth = await loadRequest(supabase, token);
        if (!reauth) return { status: 404, body: { error: 'Price change request not found' } };
        const schedule = reauth.plan_price_schedules || {};
        const sub = reauth.subscriptions || {};
        const plan = sub.plans || {};
        const closed = reauth.status === 'authorized' ? null : closedReason(reauth, now());

        let signing = null;
        if (!closed && reauth.status === 'pending') {
            try {
                const vault = await lookupVault(sub);
                signing = vault.state === 'found'
                    ? signingWindow(vault.vault, schedule.effective_date, now())
                    : { open: false, reason: 'vault_missing' };
            } catch {
                signing = null; // unknown; the page can still show the notice
            }
        }

        return {
            status: 200,
            body: {
                status: closed ? (closed.body.code === 'expired' ? 'expired' : closed.body.code) : reauth.status,
                subscription_id: reauth.subscription_id,
                customer_wallet_address: sub.customer_wallet_address ?? null,
                plan: { id: plan.id ?? schedule.plan_id ?? null, name: plan.name ?? null, interval_seconds: plan.interval_seconds ?? null },
                merchant: { name: plan.merchants?.name ?? null, wallet_address: plan.merchants?.wallet_address ?? null },
                current_usdc_amount: sub.agreed_usdc_amount == null
                    ? (schedule.status === 'applied' ? null : plan.usdc_amount ?? null)
                    : String(sub.agreed_usdc_amount),
                new_usdc_amount: schedule.new_usdc_amount == null ? null : String(schedule.new_usdc_amount),
                effective_date: isoOrNull(schedule.effective_date),
                expires_at: isoOrNull(reauth.expires_at),
                non_response_action: schedule.non_response_action || 'keep_old_price',
                resolution: reauth.resolution ?? null,
                authorized_at: isoOrNull(reauth.authorized_at),
                transaction_hash: reauth.transaction_hash ?? null,
                signing,
                network_passphrase: chainConfig().networkPassphrase,
            },
        };
    };

    // The two transactions the customer signs, in order: the token allowance for the
    // new amount, then update_vault_terms
    const prepare = async (supabase, token) => {
        const reauth = await loadRequest(supabase, token);
        if (!reauth) return { status: 404, body: { error: 'Price change request not found' } };
        if (reauth.status === 'authorized') return { status: 200, body: { message: 'Already approved', status: 'authorized', transactions: [] } };
        const closed = closedReason(reauth, now());
        if (closed) return closed;

        const schedule = reauth.plan_price_schedules;
        const sub = reauth.subscriptions;
        const merchantWallet = sub.plans?.merchants?.wallet_address;
        const shared = await sharedVaultWith(supabase, sub);
        if (shared.length) {
            return { status: 409, body: { error: 'Your vault with this merchant also pays for another subscription; contact the merchant to change its price', code: 'shared_vault', subscription_ids: shared } };
        }

        const vault = await lookupVault(sub);
        if (vault.state !== 'found') return { status: 409, body: { error: 'No open vault was found for this subscription', code: 'vault_missing' } };
        const newAmount = BigInt(String(schedule.new_usdc_amount));
        if (vault.vault.amountPerInterval !== null && BigInt(vault.vault.amountPerInterval) === newAmount) {
            return confirm(supabase, token, {}); // already signed: just record it
        }
        const signing = signingWindow(vault.vault, schedule.effective_date, now());
        if (!signing.open) {
            return { status: 409, body: { error: 'You can approve after your next payment at the current price', code: 'too_early', ...signing } };
        }

        const config = chainConfig();
        const tokenId = vault.vault.token || process.env.USDC_CONTRACT_ID || process.env.TOKEN_CONTRACT_ID;
        if (!StrKey.isValidContract(tokenId || '')) throw statusError(503, 'The vault token could not be determined');
        const soroban = server();
        const account = await soroban.getAccount(sub.customer_wallet_address);
        const latest = await soroban.getLatestLedger();
        const interval = BigInt(vault.vault.intervalSeconds);
        const liveUntil = Number(latest.sequence)
            + Math.max(ALLOWANCE_EXTRA_LEDGERS, Math.ceil(Number(interval) / 5) * ALLOWANCE_CYCLES + ALLOWANCE_EXTRA_LEDGERS);
        const user = Address.fromString(sub.customer_wallet_address).toScVal();
        const build = (operation) => new TransactionBuilder(account, { fee: '1000000', networkPassphrase: config.networkPassphrase })
            .addOperation(operation)
            .setTimeout(TX_TIMEOUT_SECONDS)
            .build();
        // Built from one account object: the second gets the next sequence number
        const allowance = build(new Contract(tokenId).call('approve',
            user,
            Address.fromString(config.contractId).toScVal(),
            nativeToScVal(newAmount * BigInt(ALLOWANCE_CYCLES), { type: 'i128' }),
            nativeToScVal(liveUntil, { type: 'u32' })));
        const terms = build(new Contract(config.contractId).call('update_vault_terms',
            user,
            Address.fromString(merchantWallet).toScVal(),
            nativeToScVal(newAmount, { type: 'i128' }),
            nativeToScVal(interval, { type: 'u64' })));
        const prepared = [await soroban.prepareTransaction(allowance), await soroban.prepareTransaction(terms)];

        return {
            status: 200,
            body: {
                message: 'Sign and submit both transactions in order, then confirm with the vault_terms transaction hash',
                customer_wallet_address: sub.customer_wallet_address,
                network_passphrase: config.networkPassphrase,
                expires_in_seconds: TX_TIMEOUT_SECONDS,
                transactions: [
                    { purpose: 'allowance', transaction_xdr: prepared[0].toEnvelope().toXDR('base64') },
                    { purpose: 'vault_terms', transaction_xdr: prepared[1].toEnvelope().toXDR('base64') },
                ],
                authorize_url: `/price-reauthorizations/${encodeURIComponent(token)}/authorize`,
            },
        };
    };

    // Marks the request authorized once get_vault shows the new amount
    const confirm = async (supabase, token, { txHash = null } = {}) => {
        const reauth = await loadRequest(supabase, token);
        if (!reauth) return { status: 404, body: { error: 'Price change request not found' } };
        if (reauth.status === 'authorized') {
            return { status: 200, body: { message: 'Updated terms already approved', status: 'authorized', subscription_id: reauth.subscription_id } };
        }
        const closed = closedReason(reauth, now());
        if (closed) return closed;

        const schedule = reauth.plan_price_schedules;
        const sub = reauth.subscriptions;
        const newAmount = String(schedule.new_usdc_amount);
        const vault = await lookupVault(sub);
        const updated = vault.state === 'found' && vault.vault.amountPerInterval !== null
            && BigInt(vault.vault.amountPerInterval) === BigInt(newAmount);

        if (!updated) {
            if (txHash) {
                const tx = await server().getTransaction(txHash);
                if (tx.status === 'NOT_FOUND') return { status: 202, body: { message: 'Transaction not confirmed yet; try again shortly', status: 'pending', tx_hash: txHash } };
                if (tx.status === 'FAILED') return { status: 422, body: { error: 'The transaction failed on-chain', code: 'transaction_failed', tx_hash: txHash } };
            }
            return { status: 409, body: { error: 'The vault does not charge the new price yet; sign the new terms first', code: 'vault_not_updated' } };
        }

        const authorizedAt = now().toISOString();
        const { data: claimed, error: updateError } = await supabase
            .from('plan_price_reauthorizations')
            .update({ status: 'authorized', authorized_at: authorizedAt, transaction_hash: txHash })
            .eq('id', reauth.id)
            .eq('status', 'pending')
            .select()
            .maybeSingle();
        if (updateError) throw updateError;
        if (!claimed) return { status: 200, body: { message: 'Updated terms already approved', status: 'authorized', subscription_id: reauth.subscription_id } };

        // What this subscription now pays: reports and MRR read it
        const { error: subError } = await supabase
            .from('subscriptions')
            .update({ agreed_usdc_amount: newAmount })
            .eq('id', sub.id);
        if (subError) throw subError;

        const merchantId = sub.plans?.merchant_id ?? schedule.merchant_id ?? null;
        await writeAuditLog(supabase, {
            merchantId,
            actorAddress: sub.customer_wallet_address,
            action: 'subscription.price_change_reauthorized',
            resourceType: 'subscription',
            resourceId: sub.id,
            changesBefore: { status: 'pending', agreed_usdc_amount: sub.agreed_usdc_amount ?? null },
            changesAfter: {
                status: 'authorized',
                schedule_id: reauth.schedule_id,
                agreed_usdc_amount: newAmount,
                effective_date: isoOrNull(schedule.effective_date),
                authorized_at: authorizedAt,
                transaction_hash: txHash,
            },
        });

        await dispatchWebhookEvent(supabase, {
            merchantId,
            eventType: 'subscription.price_change_authorized',
            payload: {
                event: 'subscription.price_change_authorized',
                subscription_id: sub.id,
                schedule_id: reauth.schedule_id,
                customer_wallet_address: sub.customer_wallet_address,
                new_usdc_amount: newAmount,
                effective_date: isoOrNull(schedule.effective_date),
                ...(txHash ? { transaction_hash: txHash } : {}),
            },
            fetchImpl: getFetchImpl(),
        });

        return {
            status: 200,
            body: {
                message: 'Updated terms approved',
                status: 'authorized',
                subscription_id: sub.id,
                new_usdc_amount: newAmount,
                effective_date: isoOrNull(schedule.effective_date),
                authorized_at: authorizedAt,
            },
        };
    };

    return { describe, prepare, confirm };
};

// Kept for callers of the #164 API: confirms an approval with the given lookups
const authorizePriceChange = (supabase, token, options = {}) =>
    createPriceChangeApprovals(options).confirm(supabase, token, { txHash: options.txHash ?? null });

// ==========================================
// ROUTES
// ==========================================
const registerPriceIndexationRoutes = (app, getSupabase, authenticateMerchant, {
    worker = null,
    approvals = null,
    getSorobanServer,
    getFetchImpl,
} = {}) => {
    const resolveWorker = (supabase) => worker || createPriceIndexationWorker({ supabase, fetchImpl: getFetchImpl?.() });
    const approvalFlow = approvals || createPriceChangeApprovals({
        ...(getSorobanServer ? { getSorobanServer } : {}),
        ...(getFetchImpl ? { getFetchImpl } : {}),
    });

    app.get('/plans/:id/price-schedules', authenticateMerchant, async (req, res) => {
        try {
            const supabase = getSupabase();
            if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });

            const { data: plan, error: planError } = await supabase
                .from('plans')
                .select('id, merchant_id')
                .eq('id', req.params.id)
                .maybeSingle();
            if (planError) throw planError;
            if (!plan || plan.merchant_id !== req.merchant.id) return res.status(404).json({ error: 'Plan not found' });

            const { data, error } = await supabase
                .from('plan_price_schedules')
                .select('*')
                .eq('plan_id', req.params.id)
                .order('effective_date', { ascending: true });
            if (error) throw error;
            res.status(200).json({ price_schedules: data ?? [] });
        } catch (err) {
            console.error('Error listing price schedules:', err);
            sendServerError(res, err);
        }
    });

    app.post('/plans/:id/price-schedules', authenticateMerchant, async (req, res) => {
        const parseResult = createPriceScheduleSchema.safeParse(req.body);
        if (!parseResult.success) return res.status(400).json({ error: formatZodError(parseResult.error) });
        const opts = parseResult.data;

        // Subscribers must get the full notice before the date
        const earliest = Date.now() + opts.advance_notice_days * DAY_MS;
        if (toDate(opts.effective_date).getTime() < earliest) {
            return res.status(400).json({
                error: `effective_date must be at least ${opts.advance_notice_days} days from now so subscribers get the full notice`,
                code: 'notice_too_short',
                earliest_effective_date: new Date(earliest).toISOString(),
            });
        }

        try {
            const supabase = getSupabase();
            if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });

            const { data: plan, error: planError } = await supabase
                .from('plans')
                .select('id, merchant_id, usdc_amount')
                .eq('id', req.params.id)
                .maybeSingle();
            if (planError) throw planError;
            if (!plan || plan.merchant_id !== req.merchant.id) return res.status(404).json({ error: 'Plan not found' });

            const { data, error } = await supabase
                .from('plan_price_schedules')
                .insert([{
                    plan_id: plan.id,
                    merchant_id: plan.merchant_id,
                    effective_date: toDate(opts.effective_date).toISOString(),
                    new_usdc_amount: opts.new_usdc_amount,
                    new_price_amount: opts.new_price_amount ?? null,
                    advance_notice_days: opts.advance_notice_days,
                    non_response_action: opts.non_response_action,
                    status: 'scheduled',
                }])
                .select()
                .single();
            if (error?.code === '23505') return res.status(409).json({ error: 'A price change is already scheduled for that effective date' });
            if (error) throw error;

            await writeAuditLog(supabase, {
                merchantId: req.merchant.id,
                action: 'plan.price_change_scheduled',
                resourceType: 'plan_price_schedule',
                resourceId: data.id,
                changesBefore: { usdc_amount: plan.usdc_amount },
                changesAfter: data,
            });

            // Already inside the notice window: notify now, so the notice is complete.
            // On failure the worker retries on its next run.
            let notified = null;
            if (isWithinNoticeWindow(data)) {
                try {
                    notified = await resolveWorker(supabase).notifySchedule(data);
                } catch (notifyErr) {
                    console.error('Price change notice failed; the worker will retry:', notifyErr);
                }
            }

            res.status(201).json({ message: 'Price change scheduled', price_schedule: data, ...(notified ? { notified: notified.notified } : {}) });
        } catch (err) {
            console.error('Error scheduling price change:', err);
            sendServerError(res, err);
        }
    });

    app.delete('/price-schedules/:id', authenticateMerchant, async (req, res) => {
        try {
            const supabase = getSupabase();
            if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });

            const { data, error } = await supabase
                .from('plan_price_schedules')
                .update({ status: 'cancelled', updated_at: new Date().toISOString() })
                .eq('id', req.params.id)
                .eq('merchant_id', req.merchant.id)
                .in('status', ['scheduled', 'notified'])
                .select()
                .maybeSingle();
            if (error) throw error;
            if (!data) return res.status(404).json({ error: 'Price schedule not found or already finalised' });

            // Open approval links stop working; nobody is affected by a withdrawn change
            await supabase
                .from('plan_price_reauthorizations')
                .update({ status: 'expired', resolution: 'kept_old_price' })
                .eq('schedule_id', data.id)
                .eq('status', 'pending');

            await writeAuditLog(supabase, {
                merchantId: req.merchant.id,
                action: 'plan.price_change_cancelled',
                resourceType: 'plan_price_schedule',
                resourceId: data.id,
                changesBefore: data,
                changesAfter: { ...data, status: 'cancelled' },
            });

            res.status(200).json({ message: 'Price schedule cancelled', price_schedule: data });
        } catch (err) {
            console.error('Error cancelling price schedule:', err);
            sendServerError(res, err);
        }
    });

    // Runs the pipeline once for the caller's own schedules only
    app.post('/price-schedules/process', authenticateMerchant, async (req, res) => {
        try {
            const supabase = getSupabase();
            if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
            const metrics = await resolveWorker(supabase).runOnce({ merchantId: req.merchant.id });
            res.status(200).json(metrics);
        } catch (err) {
            console.error('Error processing price schedules:', err);
            sendServerError(res, err);
        }
    });

    // Public, by token: the approval page (#500)
    const publicRoute = (handler) => async (req, res) => {
        try {
            const supabase = getSupabase();
            if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
            const result = await handler(supabase, req);
            res.status(result.status).json(result.body);
        } catch (err) {
            if (err.status === 503) return res.status(503).json({ error: err.message });
            console.error('Error handling price change approval:', err);
            sendServerError(res, err);
        }
    };

    app.get('/price-reauthorizations/:token', publicRoute((supabase, req) => approvalFlow.describe(supabase, req.params.token)));

    app.post('/price-reauthorizations/:token/prepare', publicRoute((supabase, req) => approvalFlow.prepare(supabase, req.params.token)));

    // Marks the request approved only when the vault charges the new amount
    app.post('/price-reauthorizations/:token/authorize', publicRoute(async (supabase, req) => {
        const parsed = authorizeSchema.safeParse(req.body ?? {});
        if (!parsed.success) return { status: 400, body: { error: formatZodError(parsed.error) } };
        return approvalFlow.confirm(supabase, req.params.token, { txHash: parsed.data.tx_hash ?? null });
    }));
};

module.exports = {
    DEFAULT_ADVANCE_NOTICE_DAYS,
    MAX_ADVANCE_NOTICE_DAYS,
    DEFAULT_REAUTHORIZATION_GRACE_DAYS,
    NON_RESPONSE_ACTIONS,
    createPriceScheduleSchema,
    daysUntil,
    isWithinNoticeWindow,
    hadFullNotice,
    signingWindow,
    buildReauthorizationUrl,
    renderPriceChangeEmail,
    createPriceIndexationWorker,
    createPriceChangeApprovals,
    authorizePriceChange,
    registerPriceIndexationRoutes,
};
