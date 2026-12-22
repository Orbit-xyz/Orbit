import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import app from '../index.js';
import { makeApiKey, withApiKeyRow } from './helpers.js';
import { createRequire } from 'node:module';
const walletProof = createRequire(import.meta.url)('../wallet-proof.js');

// These go through index.js, so they catch the way the routes are registered (#529).
describe('merchant notification and churn survey routes (#529)', () => {
  const merchantId = '7f8b9a10-b2c3-4d5e-a6f7-112233445566';
  const otherMerchantId = '0d4c2a6e-8f1b-4c3d-9e5a-6b7c8d9e0f12';
  const planId = 'e0b8e99b-5136-4d1d-9351-91a5db4fb056';
  const wallet = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const notificationId = '4a7f2e18-6c51-41b9-9cf3-90d1bf379b32';

  let apiKey;
  let tables;

  // A chainable query that resolves to `result` whichever call ends it.
  const query = (result = { data: [], error: null, count: 0 }) => {
    const q = {};
    for (const name of ['select', 'eq', 'gte', 'lte', 'order', 'update', 'delete', 'upsert', 'insert']) {
      q[name] = vi.fn(() => q);
    }
    q.range = vi.fn(() => Promise.resolve(result));
    q.limit = vi.fn(() => Promise.resolve(result));
    q.single = vi.fn(() => Promise.resolve(result));
    q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
    return q;
  };

  beforeEach(() => {
    tables = {};
    const mock = { from: vi.fn((table) => tables[table]) };
    apiKey = makeApiKey({ merchantId, walletAddress: wallet });
    app.locals.supabase = withApiKeyRow(mock, apiKey.row);
    app.locals.rateLimiters.ip.reset();
    app.locals.rateLimiters.apiKey.reset();
  });

  describe('notifications', () => {
    it('rejects every route without credentials', async () => {
      for (const [method, path] of [
        ['get', '/api/notifications'],
        ['get', '/api/notifications/unread-count'],
        ['post', '/api/notifications/mark-read'],
        ['delete', `/api/notifications/${notificationId}`],
        ['get', '/api/notifications/preferences'],
        ['post', '/api/notifications/preferences'],
      ]) {
        const res = await request(app)[method](`${path}?merchant_id=${merchantId}`).send({ merchant_id: merchantId });
        expect(res.status, `${method} ${path}`).toBe(401);
      }
    });

    it('lists only the authenticated merchant\'s notifications, ignoring merchant_id in the query', async () => {
      const rows = [{ id: notificationId, merchant_id: merchantId, title: 'Payment Failed' }];
      tables.merchant_notifications = query({ data: rows, error: null, count: 1 });

      const res = await request(app)
        .get(`/api/notifications?merchant_id=${otherMerchantId}`)
        .set('Authorization', apiKey.header);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ notifications: rows, total: 1 });
      expect(tables.merchant_notifications.eq).toHaveBeenCalledWith('merchant_id', merchantId);
      expect(tables.merchant_notifications.eq).not.toHaveBeenCalledWith('merchant_id', otherMerchantId);
    });

    it('marks as read and deletes only within the authenticated merchant', async () => {
      tables.merchant_notifications = query({ data: [{ id: notificationId }], error: null });

      const marked = await request(app)
        .post('/api/notifications/mark-read')
        .set('Authorization', apiKey.header)
        .send({ merchant_id: otherMerchantId, notification_id: notificationId });
      expect(marked.status).toBe(200);
      expect(tables.merchant_notifications.eq).toHaveBeenCalledWith('merchant_id', merchantId);
      expect(tables.merchant_notifications.eq).not.toHaveBeenCalledWith('merchant_id', otherMerchantId);

      const deleted = await request(app)
        .delete(`/api/notifications/${notificationId}?merchant_id=${otherMerchantId}`)
        .set('Authorization', apiKey.header);
      expect(deleted.status).toBe(200);
      expect(tables.merchant_notifications.eq).toHaveBeenCalledWith('id', notificationId);
      expect(tables.merchant_notifications.eq).not.toHaveBeenCalledWith('merchant_id', otherMerchantId);
    });

    it('stores preferences for the authenticated merchant only', async () => {
      tables.merchant_notification_preferences = query({ data: [{ merchant_id: merchantId }], error: null });
      const res = await request(app)
        .post('/api/notifications/preferences')
        .set('Authorization', apiKey.header)
        .send({ merchant_id: otherMerchantId, event_types: ['payment_failed'] });
      expect(res.status).toBe(200);
      expect(tables.merchant_notification_preferences.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ merchant_id: merchantId, event_types: ['payment_failed'] }),
        { onConflict: 'merchant_id' },
      );
    });
  });

  describe('churn survey', () => {
    it('rejects the merchant routes without credentials', async () => {
      for (const path of [
        '/api/churn-survey/aggregates',
        '/api/churn-survey/export',
        '/api/churn-survey/responses-by-reason?reason=price',
      ]) {
        const res = await request(app).get(`${path}${path.includes('?') ? '&' : '?'}merchant_id=${merchantId}`);
        expect(res.status, path).toBe(401);
      }
    });

    it('returns aggregates for the authenticated merchant, ignoring merchant_id in the query', async () => {
      tables.churn_survey_responses = query({
        data: [{ reason: 'price', retention_accepted: false, created_at: '2026-01-01T00:00:00Z' }],
        error: null,
      });
      const res = await request(app)
        .get(`/api/churn-survey/aggregates?merchant_id=${otherMerchantId}`)
        .set('Authorization', apiKey.header);
      expect(res.status).toBe(200);
      expect(tables.churn_survey_responses.eq).toHaveBeenCalledWith('merchant_id', merchantId);
      expect(tables.churn_survey_responses.eq).not.toHaveBeenCalledWith('merchant_id', otherMerchantId);
    });

    it('requires wallet proof and membership for a public survey', async () => {
      const body = { merchant_id: merchantId, subscriber_wallet: wallet, plan_id: planId, reason: 'price' };

      tables.subscriptions = query({ data: [], error: null });
      tables.churn_survey_responses = query({ data: [{ id: 'r1' }], error: null });
      const refused = await request(app).post('/api/churn-survey/submit').send(body);
      expect(refused.status).toBe(403);
      expect(tables.churn_survey_responses.insert).not.toHaveBeenCalled();

      tables.subscriptions = query({ data: [{ id: 's1' }], error: null });
      const missing = await request(app).post('/api/churn-survey/submit').send(body);
      expect(missing.status).toBe(401);
      expect(tables.churn_survey_responses.insert).not.toHaveBeenCalled();
      const consume = vi.spyOn(walletProof, 'consumeProof').mockResolvedValueOnce(true);
      const accepted = await request(app).post('/api/churn-survey/submit').send({ ...body, wallet_proof: { challenge_id: 'proof', signed_transaction: 'signed' } });
      expect(accepted.status).toBe(201);
      expect(accepted.body.response.id).toBe('r1');
      expect(consume).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ wallet, planId: `churn:${merchantId}` }));
      consume.mockRestore();
      expect(tables.subscriptions.eq).toHaveBeenCalledWith('plans.merchant_id', merchantId);
      expect(tables.subscriptions.eq).toHaveBeenCalledWith('plan_id', planId);
    });

    it('escapes spreadsheet formulas in CSV comments', async () => {
      tables.churn_survey_responses = query({ data: [{ id: '1', subscriber_wallet: wallet, reason: 'price', comment: '  =HYPERLINK("bad")', retention_accepted: false, created_at: '2026-01-01T00:00:00Z' }], error: null });
      const res = await request(app).get('/api/churn-survey/export').set('Authorization', apiKey.header);
      expect(res.status).toBe(200);
      expect(res.text).toContain("'  =HYPERLINK");
      expect(tables.churn_survey_responses.eq).toHaveBeenCalledWith('merchant_id', merchantId);
    });

    it('rate limits public survey submissions', async () => {
      tables.subscriptions = query({ data: [], error: null });
      const body = { merchant_id: merchantId, subscriber_wallet: wallet, reason: 'price' };
      let limited = false;
      for (let i = 0; i < 15 && !limited; i += 1) {
        limited = (await request(app).post('/api/churn-survey/submit').send(body)).status === 429;
      }
      expect(limited).toBe(true);
    });
  });
});
