import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createRequire } from 'node:module';
import { createFakeSupabase } from './fakeSupabase.js';

const require = createRequire(import.meta.url);
const { registerDomainRoutes } = require('../domains.js');

function buildApp(supabase, { authed = true, merchantId = 'merch-1' } = {}) {
  const app = express();
  app.use(express.json());
  const authenticateMerchant = (req, res, next) => {
    if (!authed) return res.status(401).json({ error: 'Unauthorized' });
    req.merchant = { id: merchantId };
    next();
  };
  registerDomainRoutes(app, () => supabase, authenticateMerchant);
  return app;
}

describe('domains routes (#407)', () => {
  it('rejects unauthenticated requests with 401', async () => {
    const app = buildApp(createFakeSupabase({ merchant_domains: [] }), { authed: false });
    const res = await request(app).get('/domains');
    expect(res.status).toBe(401);
  });

  it('validates hostname format and rejects invalid or duplicate domains', async () => {
    const supabase = createFakeSupabase({ merchant_domains: [] });
    const app = buildApp(supabase);

    const invalid = await request(app).post('/domains').send({ domain: 'not a valid host!' });
    expect(invalid.status).toBe(400);

    const created = await request(app).post('/domains').send({ domain: 'Pay.Example.COM' });
    expect(created.status).toBe(201);
    expect(created.body.domain.domain).toBe('pay.example.com');
    expect(created.body.domain.verification_status).toBe('pending_dns');

    const dup = await request(app).post('/domains').send({ domain: 'pay.example.com' });
    expect(dup.status).toBe(409);
  });

  it('scopes list and delete to the authenticated merchant', async () => {
    const supabase = createFakeSupabase({
      merchant_domains: [
        {
          id: 'dom-1',
          merchant_id: 'merch-1',
          domain: 'pay.one.com',
          verification_status: 'active',
          verification_token: 'tok1',
          cname_target: 'cname.orbit.app',
          vanity_slugs: [],
          created_at: '2026-12-01T00:00:00.000Z',
        },
        {
          id: 'dom-2',
          merchant_id: 'merch-2',
          domain: 'pay.two.com',
          verification_status: 'active',
          verification_token: 'tok2',
          cname_target: 'cname.orbit.app',
          vanity_slugs: [],
          created_at: '2026-12-01T00:00:00.000Z',
        },
      ],
    });
    const app = buildApp(supabase, { merchantId: 'merch-1' });

    const listRes = await request(app).get('/domains');
    expect(listRes.status).toBe(200);
    expect(listRes.body.domains).toHaveLength(1);
    expect(listRes.body.domains[0].domain).toBe('pay.one.com');

    const delOther = await request(app).delete('/domains/dom-2');
    expect(delOther.status).toBe(404);

    const delOwn = await request(app).delete('/domains/dom-1');
    expect(delOwn.status).toBe(200);
    expect(delOwn.body.deleted).toBe(true);
  });
});
