import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createMigrationToken, verifyMigrationToken } = require('../plan-migrations');
const secret = 'test-only-secret-'.repeat(4);
const record = { id: 'record-one', link_nonce: 'nonce-one' };
const campaign = { sunset_at: '2030-01-01T00:00:00.000Z' };
describe('server-issued migration consent links (#466)', () => {
  it('binds the subscriber record and nonce to the stored expiry', () => {
    const token = createMigrationToken(record, campaign, secret);
    expect(verifyMigrationToken(token, { secret, now: Date.parse('2029-01-01') }))
      .toMatchObject({ id: record.id, nonce: record.link_nonce, exp: Date.parse(campaign.sunset_at) / 1000 });
  });
  it('rejects changed payloads, signatures, wrong keys and expired links', () => {
    const token = createMigrationToken(record, campaign, secret);
    const [payload, signature] = token.split('.');
    const changed = Buffer.from(JSON.stringify({ v: 1, id: 'someone-else', nonce: record.link_nonce, exp: 1893456000 })).toString('base64url');
    for (const value of [changed + '.' + signature, payload + '.' + 'A'.repeat(43), 'demo_fake']) {
      expect(() => verifyMigrationToken(value, { secret, now: 0 })).toThrow();
    }
    expect(() => verifyMigrationToken(token, { secret: 'different-test-key'.repeat(4), now: 0 })).toThrow();
    expect(() => verifyMigrationToken(token, { secret, now: Date.parse(campaign.sunset_at) })).toThrow(/expired/);
  });
  it('refuses absent or short server secrets', () => {
    expect(() => createMigrationToken(record, campaign, 'short')).toThrow(/server-only/);
  });
});
