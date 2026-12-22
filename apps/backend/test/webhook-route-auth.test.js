import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import app from '../index.js';
import { createFakeSupabase } from './fakeSupabase.js';
import { makeApiKey } from './helpers.js';

// Webhook management, audit logs, dunning and MRR attestations act on one
// merchant's data, so they must require that merchant's API key and must never
// reach another merchant's rows.

const merchantA = '7f8b9a10-b2c3-4d5e-a6f7-112233445566';
const merchantB = '00000000-0000-4000-8000-000000000000';
const webhookA = '11111111-1111-4111-8111-111111111111';
const webhookB = '22222222-2222-4222-8222-222222222222';
const deliveryB = '33333333-3333-4333-8333-333333333333';
const deadLetterB = '44444444-4444-4444-8444-444444444444';

const keyA = makeApiKey({ merchantId: merchantA, walletAddress: 'GAMERCHANTA', id: 'aaaaaaaa-0000-4000-8000-00000000000a' });
const keyB = makeApiKey({ merchantId: merchantB, walletAddress: 'GAMERCHANTB', id: 'bbbbbbbb-0000-4000-8000-00000000000b' });

const seed = () => createFakeSupabase({
  api_keys: [keyA.row, keyB.row],
  webhooks: [
    { id: webhookA, merchant_id: merchantA, url: 'https://a.example.com/hook', events: ['*'], signing_secret: 'whsec_secret_for_merchant_a', active: true },
    { id: webhookB, merchant_id: merchantB, url: 'https://b.example.com/hook', events: ['*'], signing_secret: 'whsec_secret_for_merchant_b', active: true },
  ],
  webhook_deliveries: [
    { id: deliveryB, merchant_id: merchantB, webhook_id: webhookB, event_type: 'payment.settled', payload: {} },
  ],
  webhook_dead_letters: [
    { id: deadLetterB, merchant_id: merchantB, webhook_id: webhookB, event_type: 'payment.settled', payload: {} },
  ],
  audit_logs: [
    { id: 'log-a', merchant_id: merchantA, action: 'plan.create' },
    { id: 'log-b', merchant_id: merchantB, action: 'plan.create' },
  ],
});

let db;
beforeEach(() => {
  db = seed();
  app.locals.supabase = db;
  app.locals.fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => 'ok' });
  app.locals.rateLimiters.ip.reset();
  app.locals.rateLimiters.apiKey.reset();
});
afterEach(() => {
  delete app.locals.supabase;
  delete app.locals.fetchImpl;
});

describe('merchant-scoped routes require an API key', () => {
  const routes = [
    ['get', '/webhooks'],
    ['post', '/webhooks'],
    ['put', `/webhooks/${webhookA}`],
    ['delete', `/webhooks/${webhookA}`],
    ['get', '/webhooks/deliveries'],
    ['post', `/webhooks/deliveries/${deliveryB}/resend`],
    ['get', '/webhooks/dead-letters'],
    ['post', `/webhooks/dead-letters/${deadLetterB}/replay`],
    ['post', '/webhooks/test'],
    ['post', `/webhooks/${webhookA}/rotate-secret`],
    ['post', `/webhooks/${webhookA}/verify`],
    ['post', `/webhooks/${webhookA}/backfill`],
    ['get', '/audit-logs'],
    ['post', '/dunning/process'],
    ['post', '/proofs/mrr-attestation'],
  ];

  it.each(routes)('%s %s returns 401 without a key', async (method, path) => {
    const res = await request(app)[method](path).query({ merchant_id: merchantA }).send({ merchant_id: merchantA });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('Bearer');
  });

  it.each([
    ['get', '/webhooks', 'query'],
    ['post', '/webhooks', 'body'],
    ['get', '/webhooks/deliveries', 'query'],
    ['get', '/webhooks/dead-letters', 'query'],
    ['post', '/webhooks/test', 'body'],
    ['get', '/audit-logs', 'query'],
    ['post', '/dunning/process', 'body'],
    ['post', '/proofs/mrr-attestation', 'body'],
  ])('%s %s rejects a merchant_id that is not the key\'s merchant', async (method, path, where) => {
    let req = request(app)[method](path).set('Authorization', keyA.header);
    req = where === 'query'
      ? req.query({ merchant_id: merchantB })
      : req.send({ merchant_id: merchantB, url: 'https://a.example.com/new' });
    const res = await req;
    expect(res.status).toBe(403);
  });
});

describe('webhook routes only see the key\'s own merchant', () => {
  it('lists only the caller\'s webhooks', async () => {
    const res = await request(app).get('/webhooks').set('Authorization', keyA.header);
    expect(res.status).toBe(200);
    expect(res.body.webhooks.map((w) => w.id)).toEqual([webhookA]);
  });

  it('creates a webhook for the key\'s merchant even without merchant_id', async () => {
    const res = await request(app)
      .post('/webhooks')
      .set('Authorization', keyA.header)
      .send({ url: 'https://a.example.com/new', events: ['payment.settled'] });
    expect(res.status).toBe(201);
    expect(res.body.webhook.merchant_id).toBe(merchantA);
  });

  it('cannot update, delete, rotate, verify or backfill another merchant\'s webhook', async () => {
    const auth = { Authorization: keyA.header };
    const results = await Promise.all([
      request(app).put(`/webhooks/${webhookB}`).set(auth).send({ url: 'https://attacker.example.com' }),
      request(app).delete(`/webhooks/${webhookB}`).set(auth),
      request(app).post(`/webhooks/${webhookB}/rotate-secret`).set(auth),
      request(app).post(`/webhooks/${webhookB}/verify`).set(auth),
      request(app).post(`/webhooks/${webhookB}/backfill`).set(auth).send({}),
    ]);
    for (const res of results) expect(res.status).toBe(404);

    const stored = db.tables.webhooks.find((w) => w.id === webhookB);
    expect(stored.url).toBe('https://b.example.com/hook');
    expect(stored.signing_secret).toBe('whsec_secret_for_merchant_b');
    expect(app.locals.fetchImpl).not.toHaveBeenCalled();
  });

  it('cannot resend another merchant\'s delivery or replay its dead letter', async () => {
    const resend = await request(app).post(`/webhooks/deliveries/${deliveryB}/resend`).set('Authorization', keyA.header);
    const replay = await request(app).post(`/webhooks/dead-letters/${deadLetterB}/replay`).set('Authorization', keyA.header);
    expect(resend.status).toBe(404);
    expect(replay.status).toBe(404);
    expect(app.locals.fetchImpl).not.toHaveBeenCalled();
  });

  it('rotating a secret keeps the stored secret as the previous one', async () => {
    const res = await request(app)
      .post(`/webhooks/${webhookA}/rotate-secret`)
      .set('Authorization', keyA.header)
      .send({ signing_secret: 'whsec_value_chosen_by_the_caller' });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');

    const stored = db.tables.webhooks.find((w) => w.id === webhookA);
    expect(stored.previous_signing_secret).toBe('whsec_secret_for_merchant_a');
    expect(stored.signing_secret).toBe(res.body.signing_secret);
    expect(stored.signing_secret).not.toBe('whsec_secret_for_merchant_a');
  });

  it('audit logs are scoped to the key\'s merchant', async () => {
    const res = await request(app).get('/audit-logs').set('Authorization', keyB.header);
    expect(res.status).toBe(200);
    expect(res.body.audit_logs.map((l) => l.id)).toEqual(['log-b']);
  });
});

describe('real webhook tester evidence (#467)', () => {
  it('returns the actual HTTP 500 response, headers, measured latency, and edited request body', async () => {
    db.tables.webhooks[0].url = 'https://93.184.216.34/hook';
    app.locals.fetchImpl = vi.fn().mockResolvedValue({
      ok: false, status: 500, headers: new Headers({ 'content-type': 'text/plain', 'x-receiver': 'test' }),
      text: async () => 'receiver rejected edited payload',
    });
    const response = await request(app).post('/webhooks/test').set('Authorization', keyA.header)
      .send({ webhook_id: webhookA, event_type: 'payment.settled', payload: { custom: 'edited' } });
    expect(response.status).toBe(200);
    expect(response.body.dispatched_count).toBe(1);
    const delivery = response.body.deliveries[0];
    expect(delivery.response_status).toBe(500);
    expect(delivery.status).not.toBe('success');
    expect(delivery.response_body).toBe('receiver rejected edited payload');
    expect(delivery.response_headers['x-receiver']).toBe('test');
    expect(delivery.latency_ms).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(delivery.request_body)).toMatchObject({ custom: 'edited', test: true });
    expect(app.locals.fetchImpl.mock.calls[0][1].body).toBe(delivery.request_body);
  });
  it('reports no matching endpoint and refuses arbitrary or other-merchant destinations', async () => {
    db.tables.webhooks[0].events = ['subscription.created'];
    const none = await request(app).post('/webhooks/test').set('Authorization', keyA.header)
      .send({ webhook_id: webhookA, event_type: 'payment.settled', payload: {} });
    expect(none.body.dispatched_count).toBe(0);
    expect(none.body.message).toMatch(/No registered endpoint/);
    expect((await request(app).post('/webhooks/test').set('Authorization', keyA.header)
      .send({ url: 'http://127.0.0.1', payload: {} })).status).toBe(400);
    expect((await request(app).post('/webhooks/test').set('Authorization', keyA.header)
      .send({ webhook_id: webhookB, payload: {} })).status).toBe(404);
    expect(app.locals.fetchImpl).not.toHaveBeenCalled();
  });
  it('records SSRF rejection as a failed delivery with no fabricated HTTP status', async () => {
    db.tables.webhooks[0].url = 'http://127.0.0.1/internal';
    const response = await request(app).post('/webhooks/test').set('Authorization', keyA.header)
      .send({ webhook_id: webhookA, payload: {} });
    expect(response.body.deliveries[0].response_status).toBe(0);
    expect(response.body.deliveries[0].status).not.toBe('success');
    expect(app.locals.fetchImpl).not.toHaveBeenCalled();
  });
});
