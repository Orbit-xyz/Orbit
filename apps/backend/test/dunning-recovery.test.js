import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { createFakeSupabase } from './fakeSupabase.js';

// #488: dunning retries really pull the failed cycle through the recurring pull
// worker, recover the subscription when funds arrive, email the customer, use
// the merchant's own workflow and only cancel after a real final attempt.
const require = createRequire(import.meta.url);
const { processDunningRetries, markSubscriptionPastDue, projectDunningCancellation } = require('../dunning.js');
const { createRecurringPullWorker } = require('../recurring-pulls.js');
const { validateWorkflowSteps, DEFAULT_WORKFLOW_STEPS } = require('../dunning-workflow.js');

const MERCHANT_ID = '7f8b9a10-b2c3-4d5e-a6f7-112233445566';
const OTHER_MERCHANT_ID = '8f8b9a10-b2c3-4d5e-a6f7-112233445566';
const SUB_ID = '4a7f2e18-6c51-41b9-9cf3-90d1bf379b32';
const OTHER_SUB_ID = '5a7f2e18-6c51-41b9-9cf3-90d1bf379b32';
const CUSTOMER = 'GCUSTOMERWALLET';
const AMOUNT = 100000000;
const DUE = '2026-12-01T00:00:00.000Z';
const EMAIL_ENV = { RESEND_API_KEY: 're_test', NOTIFICATION_FROM_EMAIL: 'billing@orbit.test', FRONTEND_URL: 'https://app.orbit.test' };

const merchant = { name: 'Acme Studio', wallet_address: 'GMERCHANTWALLET', notification_email: 'ops@acme.test' };
const plan = (overrides = {}) => ({
  id: 'plan-1', merchant_id: MERCHANT_ID, name: 'Pro', usdc_amount: AMOUNT, interval_seconds: 2592000,
  merchants: { ...merchant }, ...overrides,
});
const pastDueSub = (overrides = {}) => ({
  id: SUB_ID, plan_id: 'plan-1', status: 'past_due', customer_wallet_address: CUSTOMER,
  next_billing_date: DUE, retry_count: 0, dunning_status: 'pending',
  next_dunning_retry_at: '2026-12-02T00:00:00.000Z',
  metadata: { customer_email: 'jane@example.com' }, plans: plan(), ...overrides,
});

let db, chain, store, worker, fetchImpl;

// In-memory version of the recurring_pull_executions SQL functions.
function pullStore() {
  const executions = new Map();
  const key = ({ vaultId, billingCycle }) => `${vaultId}|${billingCycle}`;
  const subRow = (id) => db.tables.subscriptions.find((row) => row.id === id);
  return {
    executions,
    listDueSubscriptions: async () => [],
    getSubscriptionForPull: async (id) => {
      const row = subRow(id);
      return row && ['active', 'past_due'].includes(row.status) ? structuredClone(row) : null;
    },
    getCycle: async (cycleKey) => executions.get(key(cycleKey)) ?? null,
    rearmFailedCycle: async ({ vaultId, billingCycle, subscriptionId, expectedTransactionHash, clearTransactionHash }) => {
      const existing = executions.get(key({ vaultId, billingCycle }));
      if (!existing) {
        executions.set(key({ vaultId, billingCycle }), { subscription_id: subscriptionId, state: 'retry', attempt_count: 0, transaction_hash: null });
        return { outcome: 'rearmed', retryAfterSeconds: 0 };
      }
      if (existing.state !== 'failed' || (existing.transaction_hash ?? null) !== (expectedTransactionHash ?? null)) {
        return { outcome: 'conflict', retryAfterSeconds: 0 };
      }
      Object.assign(existing, { state: 'retry', attempt_count: 0, transaction_hash: clearTransactionHash ? null : existing.transaction_hash });
      return { outcome: 'rearmed', retryAfterSeconds: 0 };
    },
    claimCycle: async (claim) => {
      const execution = executions.get(key(claim));
      if (!execution || execution.state !== 'retry') return { claimed: false, attemptCount: 0, transactionHash: null };
      execution.state = 'processing';
      if (!execution.transaction_hash) execution.attempt_count += 1;
      return { claimed: true, attemptCount: execution.attempt_count, transactionHash: execution.transaction_hash };
    },
    saveTransactionHash: async (claim, hash) => { executions.get(key(claim)).transaction_hash = hash; },
    retryCycle: async (claim) => { executions.get(key(claim)).state = 'retry'; },
    settleCycle: async (claim, { transactionHash, nextBillingDate }) => {
      Object.assign(executions.get(key(claim)), { state: 'settled', transaction_hash: transactionHash });
      // settle_recurring_pull_cycle resets the dunning fields
      Object.assign(subRow(claim.subscriptionId), {
        status: 'active', next_billing_date: nextBillingDate.toISOString(), retry_count: 0,
        dunning_status: null, next_dunning_retry_at: null, last_failure: null,
      });
    },
    failCycle: async (claim, { transactionHash }) => {
      Object.assign(executions.get(key(claim)), { state: 'failed', transaction_hash: transactionHash ?? null });
    },
  };
}

function buildWorker() {
  return createRecurringPullWorker({
    store,
    relayer: {
      preparePullAuthorization: async () => ({ authEntryXdr: 'unsigned', validUntilLedger: 900 }),
      verifyPullAuthorization: async () => 'verified',
      // The pull succeeds only when the customer's wallet holds the amount.
      relayPull: async ({ onSubmitted, confirm }) => {
        const txHash = `tx-${chain.transactions.size + 1}`;
        const status = chain.balance >= AMOUNT ? 'SUCCESS' : 'FAILED';
        if (status === 'SUCCESS') chain.balance -= AMOUNT;
        chain.transactions.set(txHash, status);
        await onSubmitted({ txHash });
        await confirm({}, txHash);
        return { status, txHash };
      },
    },
    signer: { signPullAuthorization: async () => 'signed' },
    contractId: 'CCONTRACT',
    networkPassphrase: 'test',
    waitForTransaction: async (hash) => ({ status: chain.transactions.get(hash) }),
    settle: async () => {},
    // Same as index.js: a failed pull marks the subscription past due again.
    fail: async ({ sub }) => { await markSubscriptionPastDue(db, sub.id, { fetchImpl }); },
    getTransactionStatus: async (hash) => chain.transactions.get(hash),
    logger: { info() {}, warn() {}, error() {} },
  });
}

const successfulPulls = () => [...chain.transactions.values()].filter((status) => status === 'SUCCESS').length;
const sub = () => db.tables.subscriptions.find((row) => row.id === SUB_ID);
const webhookEvents = () => fetchImpl.mock.calls
  .filter(([url]) => String(url).startsWith('https://hooks.acme.test'))
  .map(([, init]) => JSON.parse(init.body));
const emails = () => fetchImpl.mock.calls
  .filter(([url]) => url === 'https://api.resend.com/emails')
  .map(([, init]) => JSON.parse(init.body));

const run = (now, options = {}) => processDunningRetries(db, {
  now: new Date(now), fetchImpl, requestPull: worker.requestPull, env: EMAIL_ENV, ...options,
});

beforeEach(() => {
  db = createFakeSupabase({
    subscriptions: [pastDueSub()],
    dunning_workflows: [],
    audit_logs: [],
    webhooks: [{ id: 'wh-1', merchant_id: MERCHANT_ID, url: 'https://hooks.acme.test/orbit', active: true, events: ['*'], signing_secret: 'whsec' }],
    webhook_deliveries: [],
  });
  chain = { balance: 0, transactions: new Map() };
  store = pullStore();
  worker = buildWorker();
  fetchImpl = vi.fn(async (url) => (url === 'https://api.resend.com/emails'
    ? { ok: true, status: 200, json: async () => ({ id: 'email-1' }) }
    : { ok: true, status: 200, text: async () => 'ok' }));
});

describe('dunning retries pull the failed cycle (#488)', () => {
  it('charges at the next step once funds are added, and the subscription stays subscribed', async () => {
    const first = await run('2026-12-02T00:00:00Z');
    expect(first.results[0]).toMatchObject({ action: 'scheduled_next_retry', retry_count: 1, failure_reason: 'Soroban transaction failed on-chain' });
    expect(sub()).toMatchObject({ status: 'past_due', retry_count: 1, dunning_status: 'in_progress' });

    chain.balance = AMOUNT; // the customer tops up
    const second = await run('2026-12-04T00:00:00Z');
    expect(second.results[0]).toMatchObject({ action: 'recovered', status: 'active', transaction_hash: 'tx-2' });
    expect(sub()).toMatchObject({ status: 'active', dunning_status: 'recovered', retry_count: 0, next_dunning_retry_at: null });
    expect(successfulPulls()).toBe(1);

    const events = webhookEvents().map((e) => e.event);
    expect(events).toEqual(['dunning.attempt_failed', 'dunning.recovered']);
  });

  it('never charges a cycle twice', async () => {
    chain.balance = AMOUNT * 3;
    await run('2026-12-02T00:00:00Z');
    expect(successfulPulls()).toBe(1);

    // A recovered subscription is no longer in dunning; later runs do nothing.
    const again = await run('2026-12-09T00:00:00Z');
    expect(again.processed).toBe(0);

    // Even when asked directly, the settled cycle is not pulled again.
    sub().status = 'past_due';
    sub().next_billing_date = DUE;
    const direct = await worker.requestPull(SUB_ID, { minIntervalSeconds: 0, resumeInFlight: true });
    expect(direct.status).toBe('already_settled');
    expect(successfulPulls()).toBe(1);
    expect(chain.balance).toBe(AMOUNT * 2);
  });

  it('sends dunning.attempt_failed with the reason only after a real failed pull', async () => {
    await run('2026-12-02T00:00:00Z');
    const [event] = webhookEvents();
    expect(event).toMatchObject({
      event: 'dunning.attempt_failed',
      subscription_id: SUB_ID,
      reason: 'Soroban transaction failed on-chain',
      transaction_hash: 'tx-1',
      retry_count: 1,
      next_retry_at: '2026-12-04T00:00:00.000Z',
    });
    expect(chain.transactions.size).toBe(1);
  });

  it('a failed dunning pull does not restart the workflow', async () => {
    await run('2026-12-02T00:00:00Z');
    await run('2026-12-04T00:00:00Z');
    // The worker's failure path called markSubscriptionPastDue each time.
    expect(sub()).toMatchObject({ retry_count: 2, dunning_status: 'in_progress', next_dunning_retry_at: '2026-12-06T00:00:00.000Z' });
    expect(webhookEvents().filter((e) => e.event === 'subscription.past_due')).toHaveLength(0);
  });

  it('cancels only after the final attempt really fails, and tells the customer about the vault', async () => {
    for (const day of ['2026-12-02', '2026-12-04', '2026-12-06']) await run(`${day}T00:00:00Z`);
    expect(sub().status).toBe('past_due');

    const final = await run('2026-12-08T00:00:00Z');
    expect(final.results[0]).toMatchObject({
      action: 'cancelled',
      status: 'cancelled',
      retry_count: 4,
      vault: { state: 'open', funds: 'remain_with_customer', close_via: 'customer_portal' },
      email: { sent: true },
    });
    expect(chain.transactions.size).toBe(4);
    expect(sub()).toMatchObject({ status: 'cancelled', dunning_status: 'exhausted' });

    const cancelled = webhookEvents().find((e) => e.event === 'subscription.cancelled');
    expect(cancelled).toMatchObject({ reason: 'dunning_exhausted', failure_reason: 'Soroban transaction failed on-chain', customer_notified: true });
    expect(cancelled.vault.funds).toBe('remain_with_customer');

    const last = emails().at(-1);
    expect(last.to).toEqual(['jane@example.com']);
    expect(last.subject).toBe('Your Pro subscription has been cancelled');
    expect(last.html).toContain('Acme Studio has cancelled your subscription');
    expect(last.html).toContain('any USDC left in it is still yours');
    expect(last.html).toContain('https://app.orbit.test/portal');
  });

  it('does not cancel without a real final attempt', async () => {
    sub().retry_count = 3;

    const noWorker = await run('2026-12-08T00:00:00Z', { requestPull: null });
    expect(noWorker.results[0]).toMatchObject({ action: 'deferred', reason: 'pull_worker_unavailable' });

    const inFlight = await run('2026-12-08T00:00:00Z', { requestPull: async () => ({ status: 'locked' }) });
    expect(inFlight.results[0]).toMatchObject({ action: 'deferred', reason: 'locked' });

    const broken = await run('2026-12-08T00:00:00Z', { requestPull: async () => { throw new Error('rpc down'); } });
    expect(broken.results[0]).toMatchObject({ action: 'deferred', reason: 'error', error: 'rpc down' });

    expect(sub()).toMatchObject({ status: 'past_due', retry_count: 3 });
    expect(webhookEvents()).toHaveLength(0);
    expect(emails()).toHaveLength(0);
  });

  it('a step without retry_pull sends its reminder without pulling', async () => {
    db.tables.dunning_workflows.push({
      merchant_id: MERCHANT_ID,
      steps: [
        { day: 1, retry_pull: false, step_type: 'polite_reminder', email_subject: '{{merchant_name}}: {{plan_name}} is unpaid', email_body: 'Pay {{amount}} at {{recovery_url}}' },
        { day: 4, retry_pull: true, step_type: 'final_attempt', email_subject: 'Cancelled', email_body: 'Final attempt failed.' },
      ],
    });
    const result = await run('2026-12-02T00:00:00Z');
    expect(result.results[0]).toMatchObject({ action: 'reminder_sent', retry_count: 1, next_dunning_retry_at: '2026-12-05T00:00:00.000Z' });
    expect(chain.transactions.size).toBe(0);
    expect(webhookEvents().map((e) => e.event)).toEqual(['dunning.reminder_sent']);
    expect(emails()[0].subject).toBe('Acme Studio: Pro is unpaid');
    expect(emails()[0].html).toContain('Pay 10.00 USDC at https://app.orbit.test/pay/plan-1?recovery=true');
  });
});

describe('customer emails (#488)', () => {
  it('are sent only when the merchant set up email and the customer gave an address', async () => {
    const skipped = async (mutate, env = EMAIL_ENV) => {
      db.tables.subscriptions = [pastDueSub()];
      mutate(sub());
      const out = await run('2026-12-02T00:00:00Z', { env, requestPull: async () => ({ status: 'failed', error: 'x' }) });
      return out.results[0].email;
    };
    expect(await skipped((s) => { s.plans.merchants.notification_email = null; })).toEqual({ sent: false, reason: 'merchant_email_not_configured' });
    expect(await skipped(() => {}, {})).toEqual({ sent: false, reason: 'email_provider_not_configured' });
    expect(await skipped((s) => { s.metadata = {}; })).toEqual({ sent: false, reason: 'no_customer_email' });
    expect(emails()).toHaveLength(0);

    expect(await skipped(() => {})).toEqual({ sent: true, provider_message_id: 'email-1' });
    expect(emails()).toHaveLength(1);
  });
});

describe("the merchant's workflow applies from the first step (#488)", () => {
  it('markSubscriptionPastDue schedules the saved first step', async () => {
    db.tables.subscriptions = [pastDueSub({ status: 'active', dunning_status: null, retry_count: 0, next_dunning_retry_at: null })];
    db.tables.dunning_workflows.push({
      merchant_id: MERCHANT_ID,
      steps: [
        { day: 2, retry_pull: true, step_type: 'polite_reminder', email_subject: 's', email_body: 'b' },
        { day: 9, retry_pull: true, step_type: 'final_attempt', email_subject: 's', email_body: 'b' },
      ],
    });
    await markSubscriptionPastDue(db, SUB_ID, { now: new Date('2026-12-01T00:00:00Z'), fetchImpl });
    expect(sub()).toMatchObject({ status: 'past_due', dunning_status: 'pending', retry_count: 0, next_dunning_retry_at: '2026-12-03T00:00:00.000Z' });
    expect(projectDunningCancellation(sub(), { workflowSteps: db.tables.dunning_workflows[0].steps })).toBe('2026-12-10T00:00:00.000Z');
  });

  it('a run scoped to one merchant leaves other merchants alone', async () => {
    db.tables.subscriptions.push(pastDueSub({ id: OTHER_SUB_ID, plans: plan({ id: 'plan-2', merchant_id: OTHER_MERCHANT_ID }) }));
    const requestPull = vi.fn(async () => ({ status: 'failed', error: 'x' }));
    const result = await run('2026-12-02T00:00:00Z', { merchantId: MERCHANT_ID, requestPull });
    expect(result.results.map((r) => r.subscription_id)).toEqual([SUB_ID]);
    expect(requestPull).toHaveBeenCalledTimes(1);
  });
});

describe('workflow builder options all have an effect (#488)', () => {
  it('no longer offers a grace discount, and the final attempt must pull', () => {
    expect(DEFAULT_WORKFLOW_STEPS.some((s) => s.step_type === 'grace_discount')).toBe(false);
    const finalWithoutPull = DEFAULT_WORKFLOW_STEPS.map((s, i) => (i === 3 ? { ...s, retry_pull: false } : s));
    expect(validateWorkflowSteps(finalWithoutPull)).toContain('step 4 is a final_attempt and must retry the pull');
    const discount = DEFAULT_WORKFLOW_STEPS.map((s, i) => (i === 2 ? { ...s, email_body: '{{discount_pct}}% off' } : s));
    expect(validateWorkflowSteps(discount).join(' ')).toContain('discount_pct');
  });

  it('a saved legacy grace discount step does not promise a discount', async () => {
    db.tables.dunning_workflows.push({
      merchant_id: MERCHANT_ID,
      steps: [
        { day: 1, retry_pull: true, step_type: 'grace_discount', grace_discount_pct: 10, email_subject: '10% off', email_body: 'Get {{discount_pct}}% off' },
        { day: 3, retry_pull: true, step_type: 'final_attempt', email_subject: 's', email_body: 'b' },
      ],
    });
    await run('2026-12-02T00:00:00Z');
    expect(emails()[0].subject).toBe('Your Pro payment is still outstanding');
    expect(emails()[0].html).not.toContain('off');
  });
});
