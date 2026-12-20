const crypto = require('crypto');
const { dispatchWebhookEvent } = require('./webhooks');
const { writeAuditLog } = require('./audit');
const { z } = require('zod');
const { DEFAULT_WORKFLOW_STEPS, loadDunningWorkflow, renderDunningTemplate } = require('./dunning-workflow');
const { renderMarkdown, sendWithResend } = require('./notification-templates');

// Dunning retry intervals: Day 1, Day 3, Day 5, Day 7
const DUNNING_INTERVAL_DAYS = [1, 3, 5, 7];
const MAX_DUNNING_RETRIES = 4;

/**
 * Calculates the next retry timestamp based on retry count
 * @param {number} retryIndex - 0-based retry attempt index
 * @param {Date} baseDate - reference date
 * @returns {Date|null}
 */
const calculateNextDunningRetry = (retryIndex, baseDate = new Date()) => {
    if (retryIndex < 0 || retryIndex >= DUNNING_INTERVAL_DAYS.length) {
        return null;
    }
    const daysToAdd = DUNNING_INTERVAL_DAYS[retryIndex];
    return new Date(baseDate.getTime() + daysToAdd * 24 * 60 * 60 * 1000);
};

const addDays = (date, days) => new Date(date.getTime() + days * 24 * 60 * 60 * 1000);

// dunning_status values of a subscription that is still being retried
const IN_DUNNING = ['pending', 'in_progress'];
// requestPull outcomes that mean the failed cycle is now paid
const PAID_OUTCOMES = ['settled', 'already_settled'];

const LEGACY_GRACE_COPY = {
    email_subject: 'Your {{plan_name}} payment is still outstanding',
    email_body: 'We still could not collect {{amount}} for {{plan_name}}. Top up your wallet and we will try again, or pay now: {{recovery_url}}',
};

// What happens to the vault when dunning ends (#488): the subscription is
// cancelled, so no further pull is made, and the vault is left to the customer.
// Its funds stay theirs; they close it from the portal to withdraw them.
const VAULT_AFTER_CANCELLATION = {
    state: 'open',
    funds: 'remain_with_customer',
    close_via: 'customer_portal',
};
const VAULT_NOTICE = 'No further payments will be taken. Your vault stays open and any USDC left in it is still yours. ' +
    'Close the vault from your subscription portal to withdraw it: {{portal_url}}';

const emailSchema = z.string().trim().email().max(254);

const portalUrl = (env = process.env) => `${env.FRONTEND_URL || 'https://useorbit.xyz'}/portal`;

/** The merchant's saved workflow, or the default one when none is saved. */
const resolveWorkflowSteps = async (supabase, merchantId, workflowSteps = null) => {
    if (Array.isArray(workflowSteps) && workflowSteps.length > 0) return workflowSteps;
    try {
        const saved = await loadDunningWorkflow(supabase, merchantId);
        if (Array.isArray(saved?.steps) && saved.steps.length > 0) return saved.steps;
    } catch {
        // an unreadable workflow falls back to the default schedule
    }
    return DEFAULT_WORKFLOW_STEPS;
};

/**
 * Emails the customer when the merchant has a notification email set up, an
 * email provider is configured, and the customer gave an address at checkout.
 * Never throws: the result says why nothing was sent.
 */
const sendDunningEmail = async ({ sub, subject, markdown, fetchImpl, env = process.env }) => {
    if (!sub.plans?.merchants?.notification_email) return { sent: false, reason: 'merchant_email_not_configured' };
    if (!env.RESEND_API_KEY || !env.NOTIFICATION_FROM_EMAIL) return { sent: false, reason: 'email_provider_not_configured' };
    const to = emailSchema.safeParse(sub.metadata?.customer_email);
    if (!to.success) return { sent: false, reason: 'no_customer_email' };
    try {
        const providerMessageId = await sendWithResend({
            fetchImpl,
            apiKey: env.RESEND_API_KEY,
            from: env.NOTIFICATION_FROM_EMAIL,
            to: to.data,
            subject,
            html: renderMarkdown(markdown),
        });
        return { sent: true, provider_message_id: providerMessageId ?? null };
    } catch (error) {
        return { sent: false, reason: 'delivery_failed', error: error.message };
    }
};

/**
 * Builds the email copy for a workflow step. Placeholders are filled from the
 * subscription, plan, merchant and recovery link.
 */
const renderWorkflowStep = (step, stepIndex, sub, recoveryUrl) => {
    const vars = {
        merchant_name: sub.plans?.merchants?.name,
        plan_name: sub.plans?.name,
        amount: sub.plans?.usdc_amount ? `${(Number(sub.plans.usdc_amount) / 10000000).toFixed(2)} USDC` : undefined,
        customer_wallet: sub.customer_wallet_address,
        recovery_url: recoveryUrl,
        day: step.day,
    };
    // A workflow saved before #488 may still hold a grace discount step. Its
    // discount cannot be applied, so its copy is replaced instead of promising one.
    const copy = step.step_type === 'grace_discount' ? LEGACY_GRACE_COPY : step;
    return {
        index: stepIndex,
        day: step.day,
        step_type: step.step_type === 'grace_discount' ? 'recovery_link' : step.step_type,
        retry_pull: step.retry_pull,
        email_subject: renderDunningTemplate(copy.email_subject, vars),
        email_body: renderDunningTemplate(copy.email_body, vars),
    };
};

/**
 * Generates unique payment recovery link allowing subscriber to top up and re-trigger
 */
const generateRecoveryLink = (subscriptionId, options = {}) => {
    const baseUrl = options.baseUrl || process.env.FRONTEND_URL || 'https://useorbit.xyz';
    const recoveryToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    const recoveryUrl = `${baseUrl}/pay/${options.planId || subscriptionId}?recovery=true&token=${recoveryToken}`;
    return {
        recovery_url: recoveryUrl,
        recovery_token: recoveryToken,
        expires_at: expiresAt,
        subscription_id: subscriptionId,
    };
};

/**
 * Initializes a past_due subscription into the dunning cycle
 */
const markSubscriptionPastDue = async (supabase, subscriptionId, {
    actorAddress = null,
    ipAddress = null,
    now = new Date(),
    fetchImpl = globalThis.fetch,
    workflowSteps = null,
} = {}) => {
    if (!supabase || !subscriptionId) return null;

    // Load subscription with plan
    const { data: sub, error: subErr } = await supabase
        .from('subscriptions')
        .select('*, plans(*)')
        .eq('id', subscriptionId)
        .single();

    if (subErr || !sub) return null;

    // Already being retried: a failed dunning pull must not restart the cycle.
    if (sub.status === 'past_due' && IN_DUNNING.includes(sub.dunning_status)) {
        return { ...sub, already_in_dunning: true };
    }

    const merchantId = sub.plans?.merchant_id;
    // The merchant's own workflow applies from the first step (#488).
    const steps = await resolveWorkflowSteps(supabase, merchantId, workflowSteps);
    const nextRetryDate = addDays(now, steps[0].day);
    const recovery = generateRecoveryLink(subscriptionId, { planId: sub.plan_id });

    const changesBefore = {
        status: sub.status,
        retry_count: sub.retry_count,
        dunning_status: sub.dunning_status,
        next_dunning_retry_at: sub.next_dunning_retry_at,
    };

    const changesAfter = {
        status: 'past_due',
        retry_count: 0,
        dunning_status: 'pending',
        next_dunning_retry_at: nextRetryDate ? nextRetryDate.toISOString() : null,
    };

    await supabase
        .from('subscriptions')
        .update(changesAfter)
        .eq('id', subscriptionId);

    // Write audit log
    await writeAuditLog(supabase, {
        merchantId,
        actorAddress,
        action: 'subscription.past_due',
        resourceType: 'subscription',
        resourceId: subscriptionId,
        ipAddress,
        changesBefore,
        changesAfter,
    });

    // Dispatch webhook notifications
    if (merchantId) {
        await dispatchWebhookEvent(supabase, {
            merchantId,
            eventType: 'subscription.past_due',
            payload: {
                event: 'subscription.past_due',
                subscription_id: subscriptionId,
                customer_wallet_address: sub.customer_wallet_address,
                amount: sub.plans?.usdc_amount,
                retry_count: 0,
                next_retry_at: changesAfter.next_dunning_retry_at,
                recovery_url: recovery.recovery_url,
            },
            fetchImpl,
        });
    }

    return { ...sub, ...changesAfter, recovery_link: recovery.recovery_url };
};

/**
 * Runs the due step of every past_due subscription's dunning workflow (#488).
 *
 * A step with retry_pull (and always the final step) asks the recurring pull
 * worker to charge the failed cycle again, through the same leased, locked
 * execution row the worker uses, so a cycle is never charged twice. A paid
 * cycle ends dunning as recovered. Only a pull that really failed advances the
 * workflow or, on the final step, cancels the subscription. When the pull could
 * not be made (no worker, cycle in flight or locked) the step is deferred and
 * retried on the next run.
 */
const processDunningRetries = async (supabase, {
    merchantId = null,
    now = new Date(),
    fetchImpl = globalThis.fetch,
    workflowSteps = null,
    requestPull = null,
    env = process.env,
} = {}) => {
    if (!supabase) return { processed: 0, results: [] };

    let query = supabase
        .from('subscriptions')
        .select('*, plans!inner(*, merchants(name, notification_email))')
        .eq('status', 'past_due');

    if (merchantId) {
        query = query.eq('plans.merchant_id', merchantId);
    }

    const { data: subs, error } = await query;
    if (error || !subs) return { processed: 0, results: [], error: error?.message };

    const results = [];
    const currentTime = now.getTime();
    const workflows = new Map();

    for (const sub of subs) {
        const nextRetry = sub.next_dunning_retry_at ? new Date(sub.next_dunning_retry_at).getTime() : 0;
        if (nextRetry > currentTime) continue;

        const currentMerchantId = sub.plans?.merchant_id;
        if (merchantId && currentMerchantId !== merchantId) continue;

        if (!workflows.has(currentMerchantId)) {
            workflows.set(currentMerchantId, await resolveWorkflowSteps(supabase, currentMerchantId, workflowSteps));
        }
        const steps = workflows.get(currentMerchantId);
        const stepIndex = Math.min(Math.max(Number(sub.retry_count) || 0, 0), steps.length - 1);
        const step = steps[stepIndex];
        const isFinal = stepIndex === steps.length - 1;
        const recovery = generateRecoveryLink(sub.id, { planId: sub.plan_id, baseUrl: env.FRONTEND_URL });
        const rendered = renderWorkflowStep(step, stepIndex, sub, recovery.recovery_url);

        // 1. The pull, when this step makes one. The final step always does:
        //    a subscription is never cancelled without a real final attempt.
        let attempt = null;
        if (step.retry_pull || isFinal) {
            if (typeof requestPull !== 'function') {
                results.push({ subscription_id: sub.id, action: 'deferred', reason: 'pull_worker_unavailable', step_index: stepIndex });
                continue;
            }
            try {
                attempt = await requestPull(sub.id, { minIntervalSeconds: 0, resumeInFlight: true });
            } catch (pullError) {
                attempt = { status: 'error', error: pullError.message };
            }

            if (PAID_OUTCOMES.includes(attempt?.status)) {
                const changesAfter = {
                    status: 'active',
                    retry_count: 0,
                    dunning_status: 'recovered',
                    next_dunning_retry_at: null,
                };
                await supabase.from('subscriptions').update(changesAfter).eq('id', sub.id);
                await writeAuditLog(supabase, {
                    merchantId: currentMerchantId,
                    actorAddress: sub.customer_wallet_address,
                    action: 'subscription.dunning_recovered',
                    resourceType: 'subscription',
                    resourceId: sub.id,
                    changesBefore: { status: sub.status, retry_count: sub.retry_count, dunning_status: sub.dunning_status },
                    changesAfter,
                });
                if (currentMerchantId) {
                    await dispatchWebhookEvent(supabase, {
                        merchantId: currentMerchantId,
                        eventType: 'dunning.recovered',
                        payload: {
                            event: 'dunning.recovered',
                            subscription_id: sub.id,
                            customer_wallet_address: sub.customer_wallet_address,
                            step_index: stepIndex,
                            transaction_hash: attempt.transactionHash ?? null,
                        },
                        fetchImpl,
                    });
                }
                results.push({
                    subscription_id: sub.id,
                    action: 'recovered',
                    status: 'active',
                    step_index: stepIndex,
                    transaction_hash: attempt.transactionHash ?? null,
                });
                continue;
            }

            if (attempt?.status !== 'failed') {
                results.push({
                    subscription_id: sub.id,
                    action: 'deferred',
                    reason: attempt?.status || 'unknown',
                    ...(attempt?.error ? { error: attempt.error } : {}),
                    step_index: stepIndex,
                });
                continue;
            }
        }

        const failure = attempt
            ? {
                reason: attempt.error || 'Soroban transaction failed on-chain',
                transaction_hash: attempt.transactionHash ?? null,
            }
            : null;

        // 2. The final attempt failed: cancel, and tell the customer what
        //    happens to their vault.
        if (isFinal) {
            const changesBefore = {
                status: sub.status,
                retry_count: sub.retry_count,
                dunning_status: sub.dunning_status,
            };
            const changesAfter = {
                status: 'cancelled',
                retry_count: stepIndex + 1,
                dunning_status: 'exhausted',
                next_dunning_retry_at: null,
            };

            await supabase.from('subscriptions').update(changesAfter).eq('id', sub.id);

            const email = await sendDunningEmail({
                sub,
                subject: rendered.email_subject,
                markdown: `${rendered.email_body}\n\n${VAULT_NOTICE.replace('{{portal_url}}', portalUrl(env))}`,
                fetchImpl,
                env,
            });

            await writeAuditLog(supabase, {
                merchantId: currentMerchantId,
                actorAddress: sub.customer_wallet_address,
                action: 'subscription.dunning_cancelled',
                resourceType: 'subscription',
                resourceId: sub.id,
                changesBefore,
                changesAfter,
            });

            if (currentMerchantId) {
                await dispatchWebhookEvent(supabase, {
                    merchantId: currentMerchantId,
                    eventType: 'dunning.attempt_failed',
                    payload: {
                        event: 'dunning.attempt_failed',
                        subscription_id: sub.id,
                        customer_wallet_address: sub.customer_wallet_address,
                        retry_count: changesAfter.retry_count,
                        final: true,
                        ...failure,
                        next_retry_at: null,
                        step: rendered,
                        customer_email: email,
                    },
                    fetchImpl,
                });
                await dispatchWebhookEvent(supabase, {
                    merchantId: currentMerchantId,
                    eventType: 'subscription.cancelled',
                    payload: {
                        event: 'subscription.cancelled',
                        subscription_id: sub.id,
                        customer_wallet_address: sub.customer_wallet_address,
                        reason: 'dunning_exhausted',
                        failure_reason: failure.reason,
                        total_retries: changesAfter.retry_count,
                        vault: VAULT_AFTER_CANCELLATION,
                        customer_notified: email.sent,
                    },
                    fetchImpl,
                });
            }

            results.push({
                subscription_id: sub.id,
                action: 'cancelled',
                retry_count: changesAfter.retry_count,
                status: 'cancelled',
                step_index: stepIndex,
                failure_reason: failure.reason,
                vault: VAULT_AFTER_CANCELLATION,
                email,
            });
            continue;
        }

        // 3. Move on to the next step, spaced by the workflow's day gap.
        const nextDate = addDays(now, steps[stepIndex + 1].day - step.day);
        const changesBefore = {
            retry_count: sub.retry_count,
            dunning_status: sub.dunning_status,
            next_dunning_retry_at: sub.next_dunning_retry_at,
        };
        const changesAfter = {
            retry_count: stepIndex + 1,
            dunning_status: 'in_progress',
            next_dunning_retry_at: nextDate.toISOString(),
        };

        await supabase.from('subscriptions').update(changesAfter).eq('id', sub.id);

        const email = await sendDunningEmail({
            sub,
            subject: rendered.email_subject,
            markdown: rendered.email_body,
            fetchImpl,
            env,
        });

        await writeAuditLog(supabase, {
            merchantId: currentMerchantId,
            actorAddress: sub.customer_wallet_address,
            action: 'subscription.dunning_retry',
            resourceType: 'subscription',
            resourceId: sub.id,
            changesBefore,
            changesAfter,
        });

        if (currentMerchantId) {
            // dunning.attempt_failed only follows a pull that really failed;
            // a reminder-only step reports dunning.reminder_sent.
            const eventType = attempt ? 'dunning.attempt_failed' : 'dunning.reminder_sent';
            await dispatchWebhookEvent(supabase, {
                merchantId: currentMerchantId,
                eventType,
                payload: {
                    event: eventType,
                    subscription_id: sub.id,
                    customer_wallet_address: sub.customer_wallet_address,
                    retry_count: changesAfter.retry_count,
                    ...(failure || {}),
                    next_retry_at: changesAfter.next_dunning_retry_at,
                    recovery_url: recovery.recovery_url,
                    step: rendered,
                    customer_email: email,
                },
                fetchImpl,
            });
        }

        results.push({
            subscription_id: sub.id,
            action: attempt ? 'scheduled_next_retry' : 'reminder_sent',
            retry_count: changesAfter.retry_count,
            step_index: stepIndex,
            next_dunning_retry_at: changesAfter.next_dunning_retry_at,
            ...(failure ? { failure_reason: failure.reason } : {}),
            email,
        });
    }

    return { processed: results.length, results };
};

/**
 * Projects when a past_due subscription loses access (#490): the dunning run at
 * which processDunningRetries makes the final attempt, given the current
 * retry_count (the next step to run) and next_dunning_retry_at. Mirrors
 * processDunningRetries: each step runs the workflow's day gap after the one
 * before it. Returns an ISO timestamp, or null when the subscription is not in
 * dunning.
 */
const projectDunningCancellation = (sub, { workflowSteps = null } = {}) => {
    if (!sub || sub.status !== 'past_due' || !sub.next_dunning_retry_at) return null;
    const steps = Array.isArray(workflowSteps) && workflowSteps.length > 0 ? workflowSteps : DEFAULT_WORKFLOW_STEPS;
    const at = new Date(sub.next_dunning_retry_at);
    if (!Number.isFinite(at.getTime())) return null;
    const stepIndex = Math.min(Math.max(Number(sub.retry_count) || 0, 0), steps.length - 1);
    return addDays(at, steps[steps.length - 1].day - steps[stepIndex].day).toISOString();
};

module.exports = {
    DUNNING_INTERVAL_DAYS,
    projectDunningCancellation,
    MAX_DUNNING_RETRIES,
    calculateNextDunningRetry,
    generateRecoveryLink,
    markSubscriptionPastDue,
    processDunningRetries,
    renderWorkflowStep,
    resolveWorkflowSteps,
    VAULT_AFTER_CANCELLATION,
};
