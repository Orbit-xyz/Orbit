import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { computeActiveSubscriberCommitment, generateMrrAttestation } = require('../proofs.js');

const merchantId = '7f8b9a10-b2c3-4d5e-a6f7-112233445566';
const otherMerchantId = '0d4c2a6e-8f1b-4c3d-9e5a-6b7c8d9e0f12';

// Columns of `subscriptions` in schema.sql plus the 20261220000200 migration.
// `merchant_id` is deliberately absent: the merchant is on `plans`.
const SUBSCRIPTION_COLUMNS = new Set([
  'id', 'plan_id', 'customer_wallet_address', 'status', 'next_billing_date', 'retry_count',
  'next_dunning_retry_at', 'dunning_status', 'metadata', 'created_at', 'agreed_usdc_amount',
]);

const splitTopLevel = (text) => {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) { parts.push(current.trim()); current = ''; } else current += char;
  }
  parts.push(current.trim());
  return parts.filter(Boolean);
};

// A PostgREST-like stand-in that rejects what the real schema would reject.
function schemaDb(rows) {
  return {
    from(table) {
      const query = { table, select: '', filters: [] };
      const builder = {
        select(columns) { query.select = columns; return builder; },
        eq(column, value) { query.filters.push([column, value]); return builder; },
        insert: async () => ({ error: null }),
        then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
      };
      function run() {
        if (table !== 'subscriptions') return { data: [], error: null };
        const embeds = new Set();
        for (const part of splitTopLevel(query.select)) {
          const embed = part.match(/^(\w+)(?:!inner)?\(/);
          if (embed) { embeds.add(embed[1]); continue; }
          if (!SUBSCRIPTION_COLUMNS.has(part)) {
            return { data: null, error: { message: `column subscriptions.${part} does not exist` } };
          }
        }
        let result = rows;
        for (const [column, value] of query.filters) {
          if (column.includes('.')) {
            const [embed, field] = column.split('.');
            if (!embeds.has(embed)) return { data: null, error: { message: `unknown embed ${embed}` } };
            result = result.filter((row) => row[embed]?.[field] === value);
          } else if (!SUBSCRIPTION_COLUMNS.has(column)) {
            return { data: null, error: { message: `column subscriptions.${column} does not exist` } };
          } else {
            result = result.filter((row) => row[column] === value);
          }
        }
        return { data: result, error: null };
      }
      return builder;
    },
  };
}

const row = (id, merchant, usdc, extra = {}) => ({
  id, plan_id: `plan-${id}`, customer_wallet_address: `G${id}`, status: 'active',
  agreed_usdc_amount: null, plans: { id: `plan-${id}`, name: 'Pro', usdc_amount: usdc, merchant_id: merchant },
  ...extra,
});

describe('MRR proof reads subscribers through the plan (#520)', () => {
  it('counts only this merchant\'s active subscribers and sums their MRR', async () => {
    const db = schemaDb([
      row('a', merchantId, 500),
      row('b', merchantId, 200, { agreed_usdc_amount: 300 }),
      row('c', merchantId, 900, { status: 'cancelled' }),
      row('d', otherMerchantId, 1000),
    ]);
    const commitment = await computeActiveSubscriberCommitment({ supabase: db, merchantId });
    expect(commitment.active_subscriber_count).toBe(2);
    expect(commitment.aggregateMrr).toBe(800);
  });

  it('signs a proof with the real count and MRR, not zero', async () => {
    const db = schemaDb([row('a', merchantId, 500), row('b', merchantId, 700)]);
    const { attestation } = await generateMrrAttestation({
      supabase: db, merchantId, minMrr: 1000, signingSecret: 'test-secret',
    });
    expect(attestation.subscriber_count).toBe(2);
    expect(attestation.mrr_bounds.attested_mrr_exceeds_minimum).toBe(true);
  });

  it('returns an error instead of a signed zero proof when the read fails', async () => {
    const failing = {
      from: () => ({
        select() { return this; },
        eq() { return this; },
        then(resolve) { return Promise.resolve({ data: null, error: { message: 'connection reset' } }).then(resolve); },
        insert: async () => ({ error: null }),
      }),
    };
    await expect(computeActiveSubscriberCommitment({ supabase: failing, merchantId }))
      .rejects.toThrow(/could not read active subscribers.*connection reset/i);
    await expect(generateMrrAttestation({ supabase: failing, merchantId, signingSecret: 'test-secret' }))
      .rejects.toThrow(/could not read active subscribers/i);
  });
});
