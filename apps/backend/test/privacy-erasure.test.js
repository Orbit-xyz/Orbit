import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { computeSubjectHash, executeErasureRequest } from '../privacy.js';
import { createFakeSupabase } from './fakeSupabase.js';

const MERCHANT_ID = '7f8b9a10-b2c3-4d5e-a6f7-112233445566';
const CUSTOMER_WALLET = 'GABCDEFGHIJKLMN';
const SUBJECT_HASH = computeSubjectHash(MERCHANT_ID, CUSTOMER_WALLET);

const makeSupabase = () =>
  createFakeSupabase({
    compliance_deletion_certificates: [],
    user_encryption_keys: [{
      merchant_id: MERCHANT_ID,
      subject_hash: SUBJECT_HASH,
      encrypted_dek: 'encrypted-key',
      iv: 'iv',
      auth_tag: 'tag',
      status: 'active',
    }],
    subscriptions: [{
      id: 'subscription-1',
      customer_wallet_address: CUSTOMER_WALLET,
      status: 'active',
      metadata: { email: 'customer@example.com' },
      plans: { merchant_id: MERCHANT_ID },
    }],
    audit_logs: [{
      id: 'audit-1',
      merchant_id: MERCHANT_ID,
      actor_address: CUSTOMER_WALLET,
      ip_address: '203.0.113.1',
      changes_before: { email: 'customer@example.com' },
      changes_after: { email: 'customer@example.com' },
    }],
    payment_transactions: [{
      id: 'payment-1',
      merchant_id: MERCHANT_ID,
      customer_wallet_address: CUSTOMER_WALLET,
      amount_usdc_units: 100,
    }],
  });

describe('GDPR erasure Supabase queries', () => {
  const masterKey = process.env.PRIVACY_MASTER_KEY;
  const signingKey = process.env.PRIVACY_COMPLIANCE_SIGNING_SECRET;

  beforeEach(() => {
    process.env.PRIVACY_MASTER_KEY = 'test-master-kek-secret-key-only-32-bytes';
    process.env.PRIVACY_COMPLIANCE_SIGNING_SECRET = 'test-compliance-signing-secret-32-bytes';
  });

  afterEach(() => {
    if (masterKey === undefined) delete process.env.PRIVACY_MASTER_KEY;
    else process.env.PRIVACY_MASTER_KEY = masterKey;
    if (signingKey === undefined) delete process.env.PRIVACY_COMPLIANCE_SIGNING_SECRET;
    else process.env.PRIVACY_COMPLIANCE_SIGNING_SECRET = signingKey;
  });

  it('runs with Supabase-style thenable queries and records completed erasure counts', async () => {
    const supabase = makeSupabase();

    await expect(executeErasureRequest({
      supabase,
      merchantId: MERCHANT_ID,
      customerWalletAddress: CUSTOMER_WALLET,
    })).resolves.toMatchObject({
      idempotent: false,
      certificate: {
        dek_destroyed: true,
        records_anonymized: { subscriptions: 1, auditLogs: 1, paymentTransactions: 1 },
      },
    });

    expect(supabase.tables.subscriptions[0]).toMatchObject({
      customer_wallet_address: expect.stringMatching(/^anon_/),
      status: 'cancelled',
      metadata: {},
    });
    expect(supabase.tables.audit_logs[0]).toMatchObject({
      actor_address: expect.stringMatching(/^anon_/),
      ip_address: '0.0.0.0',
      changes_before: null,
      changes_after: null,
    });
    expect(supabase.tables.payment_transactions[0].customer_wallet_address).toMatch(/^anon_/);
    expect(supabase.tables.user_encryption_keys[0]).toMatchObject({
      encrypted_dek: null,
      status: 'shredded',
    });
    expect(supabase.tables.compliance_deletion_certificates).toHaveLength(1);
  });

  it('stops on a reported database error and does not destroy the DEK or issue a certificate', async () => {
    const supabase = makeSupabase();
    const originalFrom = supabase.from;
    vi.spyOn(supabase, 'from').mockImplementation((table) => {
      const query = originalFrom(table);
      if (table !== 'audit_logs') return query;

      const update = query.update.bind(query);
      query.update = (...args) => {
        const builder = update(...args);
        builder.then = (resolve, reject) =>
          Promise.resolve({ data: null, count: null, error: { message: 'audit store unavailable' } })
            .then(resolve, reject);
        return builder;
      };
      return query;
    });

    await expect(executeErasureRequest({
      supabase,
      merchantId: MERCHANT_ID,
      customerWalletAddress: CUSTOMER_WALLET,
    })).rejects.toMatchObject({ message: 'audit store unavailable' });

    expect(supabase.tables.user_encryption_keys[0].status).toBe('active');
    expect(supabase.tables.compliance_deletion_certificates).toHaveLength(0);
  });
});
