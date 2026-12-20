import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'http';
import { createRequire } from 'module';
import request from 'supertest';
import app from '../index.js';
import { createFakeSupabase } from './fakeSupabase.js';
import { makeApiKey } from './helpers.js';

// #485: webhook URLs are checked when saved and on every delivery, the
// connection is pinned to the checked address, redirects are not followed and
// the stored response body is bounded.

const require = createRequire(import.meta.url);
const {
  setHostResolver,
  isPrivateOrReservedIP,
  safeOutboundRequest,
  deliverToMerchantURL,
  pinnedLookup,
  MAX_RESPONSE_BODY_BYTES,
} = require('../webhook-security.js');

const merchantId = '7f8b9a10-b2c3-4d5e-a6f7-112233445566';
const webhookId = '11111111-1111-4111-8111-111111111111';
const key = makeApiKey({ merchantId, walletAddress: 'GAMERCHANTA', id: 'aaaaaaaa-0000-4000-8000-00000000000a' });

let db;
beforeEach(() => {
  db = createFakeSupabase({
    api_keys: [key.row],
    webhooks: [
      { id: webhookId, merchant_id: merchantId, url: 'https://hooks.merchant.example/orbit', events: ['*'], signing_secret: 'whsec_secret_for_merchant_a', active: true },
    ],
  });
  app.locals.supabase = db;
  app.locals.fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => 'ok' });
  app.locals.rateLimiters.ip.reset();
  app.locals.rateLimiters.apiKey.reset();
});
afterEach(() => {
  delete app.locals.supabase;
  delete app.locals.fetchImpl;
  vi.unstubAllEnvs();
});

const blockedUrls = [
  'http://127.0.0.1/hook',
  'http://169.254.169.254/latest/meta-data',
  'http://0.0.0.0/hook',
  'http://[::]/hook',
  'http://[::1]/hook',
  'http://[::ffff:7f00:1]/hook',
  'http://[fd12:3456::1]/hook',
  'http://[fe90::1]/hook',
  'http://10.1.2.3/hook',
  'http://localhost:4000/hook',
  'https://billing.internal/hook',
];

describe('webhook routes reject private targets', () => {
  it.each(blockedUrls)('POST /webhooks rejects %s with a 400', async (url) => {
    const res = await request(app).post('/webhooks').set('Authorization', key.header).send({ url, events: ['*'] });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not allowed/);
    expect(db.tables.webhooks).toHaveLength(1);
  });

  it.each(blockedUrls)('PUT /webhooks/:id rejects %s with a 400', async (url) => {
    const res = await request(app).put(`/webhooks/${webhookId}`).set('Authorization', key.header).send({ url });
    expect(res.status).toBe(400);
    expect(db.tables.webhooks[0].url).toBe('https://hooks.merchant.example/orbit');
  });

  it('rejects a hostname with a private AAAA record next to a public A record', async () => {
    setHostResolver(async () => ['93.184.216.34', 'fd00::5']);
    const res = await request(app).post('/webhooks').set('Authorization', key.header)
      .send({ url: 'https://dual.merchant.example/hook', events: ['*'] });
    expect(res.status).toBe(400);
  });

  it('accepts a public URL', async () => {
    const res = await request(app).post('/webhooks').set('Authorization', key.header)
      .send({ url: 'https://new.merchant.example/hook', events: ['*'] });
    expect(res.status).toBe(201);
  });

  it('allows local URLs in development only through the explicit setting', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('WEBHOOK_ALLOW_PRIVATE_URLS', 'true');
    const allowed = await request(app).post('/webhooks').set('Authorization', key.header)
      .send({ url: 'http://localhost:4000/hook', events: ['*'] });
    expect(allowed.status).toBe(201);

    vi.stubEnv('NODE_ENV', 'production');
    const refused = await request(app).post('/webhooks').set('Authorization', key.header)
      .send({ url: 'https://localhost:4000/hook', events: ['*'] });
    expect(refused.status).toBe(400);
  });
});

describe('deliveries re-check the target', () => {
  it('does not contact a hostname that changed to a private IP after it was saved', async () => {
    setHostResolver(async () => ['169.254.169.254']);
    const res = await request(app).post('/webhooks/test').set('Authorization', key.header)
      .send({ event_type: 'payment.settled' });
    expect(res.status).toBe(200);
    expect(app.locals.fetchImpl).not.toHaveBeenCalled();
    expect(res.body.deliveries[0].status).not.toBe('success');
    expect(res.body.deliveries[0].response_body).toMatch(/^Blocked: /);
  });

  it('delivers to a public target through a pinned dispatcher without following redirects', async () => {
    const res = await request(app).post('/webhooks/test').set('Authorization', key.header)
      .send({ event_type: 'payment.settled' });
    expect(res.status).toBe(200);
    expect(app.locals.fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = app.locals.fetchImpl.mock.calls[0];
    expect(init.redirect).toBe('error');
    expect(init.dispatcher).toBeDefined();
  });

  it('classifies the addresses named in #485 as private', () => {
    for (const ip of ['0.0.0.0', '::', '::ffff:7f00:1', 'fd12:3456::1', 'fe90::1']) {
      expect(isPrivateOrReservedIP(ip)).toBe(true);
    }
    expect(isPrivateOrReservedIP('8.8.8.8')).toBe(false);
    expect(isPrivateOrReservedIP('::ffff:8.8.8.8')).toBe(false);
  });
});

describe('the pinned request path against a real socket', () => {
  let server;
  let port;
  const hits = [];

  beforeEach(async () => {
    hits.length = 0;
    server = http.createServer((req, res) => {
      hits.push(req.url);
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: `http://127.0.0.1:${port}/secret` });
        return res.end();
      }
      if (req.url === '/large') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('x'.repeat(MAX_RESPONSE_BODY_BYTES * 4));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"received":true}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    // Private targets are needed to reach the local test server.
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('WEBHOOK_ALLOW_PRIVATE_URLS', 'true');
  });
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('connects to the checked address, whatever the system resolver would say', async () => {
    // "pinned.test" has no real DNS record; the request only works because
    // the dispatcher's lookup answers with the address that was checked.
    setHostResolver(async () => ['127.0.0.1']);
    const result = await safeOutboundRequest(`http://pinned.test:${port}/hook`, { body: '{}' });
    expect(result.status).toBe(200);
    expect(hits).toEqual(['/hook']);
  });

  it('does not follow a redirect to a private address', async () => {
    setHostResolver(async () => ['127.0.0.1']);
    const result = await deliverToMerchantURL(`http://pinned.test:${port}/redirect`, { headers: {}, body: '{}' });
    expect(result.ok).toBe(false);
    expect(hits).toEqual(['/redirect']);
  });

  it('keeps only a bounded prefix of the response body', async () => {
    setHostResolver(async () => ['127.0.0.1']);
    const result = await deliverToMerchantURL(`http://pinned.test:${port}/large`, { headers: {}, body: '{}' });
    expect(result.ok).toBe(true);
    expect(result.responseBody.length).toBe(MAX_RESPONSE_BODY_BYTES);
  });

  it('answers lookups with the pinned address in both callback forms', () => {
    const lookup = pinnedLookup('203.0.114.7');
    lookup('rebound.example', {}, (err, address, family) => {
      expect([err, address, family]).toEqual([null, '203.0.114.7', 4]);
    });
    lookup('rebound.example', { all: true }, (err, addresses) => {
      expect(addresses).toEqual([{ address: '203.0.114.7', family: 4 }]);
    });
  });
});
