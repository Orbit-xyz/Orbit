import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostedLinkUrl, mapApiPaymentLink } from '../src/lib/payment-links.ts';

const apiLink = (overrides = {}) => ({
  id: '0b7c6a52-1f0e-4c1d-9a7b-3e2f1d0c9b8a',
  plan_id: 'p1',
  title: 'Advisory retainer',
  headline: null,
  logo_url: null,
  terms_url: null,
  cta_text: 'Pay with USDC',
  accent_color: '#111827',
  redirect_url: null,
  collect_email: false,
  collect_discord: false,
  active: true,
  plans: { id: 'p1', name: 'Pro', usdc_amount: '200000000', interval_seconds: 2592000, currency: 'USDC' },
  ...overrides,
});

test('maps an API link to a dashboard row with amounts converted from raw units', () => {
  const row = mapApiPaymentLink(apiLink(), 'https://app.orbit.test');
  assert.deepEqual(row, {
    id: apiLink().id,
    title: 'Advisory retainer',
    amount: 20,
    currency: 'USDC',
    type: 'recurring',
    intervalDays: 30,
    url: `https://app.orbit.test/pay/${apiLink().id}`,
    clicks: 0,
    conversions: 0,
    network: 'stellar-testnet',
    status: 'active',
  });
});

test('inactive links show as disabled and a missing plan does not crash', () => {
  const row = mapApiPaymentLink(apiLink({ active: false, plans: null }), 'https://x.test');
  assert.equal(row.status, 'disabled');
  assert.equal(row.amount, 0);
  assert.equal(row.currency, 'USDC');
  assert.equal(row.intervalDays, undefined);
});

test('short intervals round to at least one day', () => {
  const row = mapApiPaymentLink(apiLink({ plans: { id: 'p', name: 'n', usdc_amount: 1, interval_seconds: 3600 } }), 'https://x.test');
  assert.equal(row.intervalDays, 1);
});

test('hosted URL points at the /pay page', () => {
  assert.equal(hostedLinkUrl('abc', 'https://orbit.test'), 'https://orbit.test/pay/abc');
});
