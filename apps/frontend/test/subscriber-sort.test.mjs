import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareNextPull, nextPullTimestamp } from '../src/lib/subscriber-sort.ts';

const NOW = Date.UTC(2026, 11, 13);
const DAY = 86_400_000;
const iso = (days) => new Date(NOW + days * DAY).toISOString();
const sub = (id, fields) => ({ id, status: 'active', nextPullDate: '', ...fields });

const sortIds = (records, direction) =>
  [...records].sort((a, b) => compareNextPull(a, b, direction, NOW)).map((r) => r.id);

test('ascending is chronological, not alphabetical', () => {
  const records = [
    sub('in30', { nextPullDate: 'In 30 days', nextBillingAt: iso(30) }),
    sub('today', { status: 'pending_pull', nextPullDate: 'Due Now', nextBillingAt: iso(0) }),
    sub('in3', { nextPullDate: 'In 3 days', nextBillingAt: iso(3) }),
    sub('in12', { nextPullDate: 'In 12 days', nextBillingAt: iso(12) }),
  ];
  assert.deepEqual(sortIds(records, 'asc'), ['today', 'in3', 'in12', 'in30']);
  assert.deepEqual(sortIds(records, 'desc'), ['in30', 'in12', 'in3', 'today']);
});

test('records without a next pull sort last in both directions', () => {
  const records = [
    sub('cancelled', { status: 'cancelled', nextPullDate: 'Cancelled' }),
    sub('in5', { nextBillingAt: iso(5) }),
    sub('paused', { status: 'paused', nextPullDate: 'Paused by User', nextBillingAt: iso(1) }),
    sub('in1', { nextBillingAt: iso(1) }),
    sub('churned', { status: 'churned', nextPullDate: 'Cancelled' }),
  ];
  assert.deepEqual(sortIds(records, 'asc').slice(0, 2), ['in1', 'in5']);
  assert.deepEqual(sortIds(records, 'desc').slice(0, 2), ['in5', 'in1']);
  for (const direction of ['asc', 'desc']) {
    assert.deepEqual(new Set(sortIds(records, direction).slice(2)), new Set(['cancelled', 'paused', 'churned']));
  }
});

test('past-due vaults use the next dunning retry time', () => {
  const pastDue = sub('retry', { status: 'past_due', nextPullDate: 'Retry in 2d', nextBillingAt: iso(-5), nextDunningRetryAt: iso(2) });
  assert.equal(nextPullTimestamp(pastDue, NOW), NOW + 2 * DAY);
});

test('falls back to the display label when no ISO date is set', () => {
  assert.equal(nextPullTimestamp(sub('a', { nextPullDate: 'Due Now' }), NOW), NOW);
  assert.equal(nextPullTimestamp(sub('b', { nextPullDate: 'In 1 day' }), NOW), NOW + DAY);
  assert.equal(nextPullTimestamp(sub('c', { status: 'past_due', nextPullDate: 'Retry in 4d' }), NOW), NOW + 4 * DAY);
  assert.equal(nextPullTimestamp(sub('d', { status: 'past_due', nextPullDate: 'Retry Due Now' }), NOW), NOW);
  assert.equal(nextPullTimestamp(sub('e', { nextPullDate: 'Active' }), NOW), null);
});

test('invalid ISO dates fall back to the label instead of producing NaN', () => {
  assert.equal(nextPullTimestamp(sub('x', { nextPullDate: 'In 7 days', nextBillingAt: 'not-a-date' }), NOW), NOW + 7 * DAY);
});
