import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import app from '../index.js';
import { ROUTE_PERMISSIONS } from '../permissions.js';
import { createFakeSupabase } from './fakeSupabase.js';
import { makeApiKey } from './helpers.js';

// #486: organization roles apply to every merchant route, not only to the
// organization routes.

const merchantId = '7f8b9a10-b2c3-4d5e-a6f7-112233445566';
const organizationId = '0a0a0a0a-0000-4000-8000-000000000001';
const ownerWallet = 'GOWNERWALLET';
const wallets = { admin: 'GADMINWALLET', developer: 'GDEVWALLET', viewer: 'GVIEWERWALLET' };
const placeholderId = '11111111-1111-4111-8111-111111111111';

const memberKey = (role, id) => makeApiKey({
  merchantId,
  walletAddress: ownerWallet,
  id,
  organization_member_wallet: wallets[role],
  organization_id: organizationId,
});

const keys = {
  owner: makeApiKey({ merchantId, walletAddress: ownerWallet, id: 'aaaaaaaa-0000-4000-8000-000000000001' }),
  admin: memberKey('admin', 'aaaaaaaa-0000-4000-8000-000000000002'),
  developer: memberKey('developer', 'aaaaaaaa-0000-4000-8000-000000000003'),
  viewer: memberKey('viewer', 'aaaaaaaa-0000-4000-8000-000000000004'),
};

let db;
beforeEach(() => {
  db = createFakeSupabase({
    api_keys: Object.values(keys).map((k) => k.row),
    merchants: [{ id: merchantId, name: 'Acme', wallet_address: ownerWallet }],
    organizations: [{ id: organizationId, merchant_id: merchantId, name: 'Acme', slug: 'acme' }],
    organization_members: [
      { id: 'm-owner', organization_id: organizationId, wallet_address: ownerWallet, role: 'owner' },
      { id: 'm-admin', organization_id: organizationId, wallet_address: wallets.admin, role: 'admin' },
      { id: 'm-dev', organization_id: organizationId, wallet_address: wallets.developer, role: 'developer' },
      { id: 'm-viewer', organization_id: organizationId, wallet_address: wallets.viewer, role: 'viewer' },
    ],
    webhooks: [],
  });
  app.locals.supabase = db;
  app.locals.fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => 'ok' });
  app.locals.rateLimiters.ip.reset();
  app.locals.rateLimiters.apiKey.reset();
});
afterEach(() => {
  delete app.locals.supabase;
  delete app.locals.fetchImpl;
});

// Every route whose handler chain includes the merchant authorization step.
const merchantRoutes = () => {
  const routes = [];
  for (const layer of app.router.stack) {
    if (!layer.route) continue;
    if (!layer.route.stack.some((l) => l.handle?.__merchantAuth)) continue;
    for (const method of Object.keys(layer.route.methods)) {
      routes.push([method.toUpperCase(), layer.route.path]);
    }
  }
  return [...new Map(routes.map((r) => [r.join(' '), r])).values()];
};

const concretePath = (path) => path.replace(/:[A-Za-z]+/g, placeholderId);

describe('route permission inventory', () => {
  it('finds the merchant routes', () => {
    expect(merchantRoutes().length).toBeGreaterThan(100);
  });

  it('declares a permission for every merchant route', () => {
    const missing = merchantRoutes().map((r) => r.join(' ')).filter((key) => !ROUTE_PERMISSIONS[key]);
    expect(missing).toEqual([]);
  });

  it('has no entries for routes that no longer exist', () => {
    const live = new Set(merchantRoutes().map((r) => r.join(' ')));
    const stale = Object.keys(ROUTE_PERMISSIONS)
      .filter((key) => !key.endsWith(' /graphql'))
      .filter((key) => !live.has(key));
    expect(stale).toEqual([]);
  });
});

describe('a viewer key', () => {
  // Signing out only ends the caller's own wallet session, and API keys are
  // refused there before any role check.
  const writeRoutes = merchantRoutes()
    .filter(([method]) => method !== 'GET')
    .filter(([method, path]) => `${method} ${path}` !== 'POST /auth/wallet/signout');

  it.each(writeRoutes)('gets a 403 on %s %s', async (method, path) => {
    const res = await request(app)[method.toLowerCase()](concretePath(path))
      .set('Authorization', keys.viewer.header)
      .send({});
    expect(res.status).toBe(403);
  });

  it('can read', async () => {
    const res = await request(app).get('/plans').set('Authorization', keys.viewer.header);
    expect(res.status).not.toBe(403);
    expect(res.status).not.toBe(401);
  });

  it('cannot change webhooks or their signing secrets', async () => {
    const create = await request(app).post('/webhooks').set('Authorization', keys.viewer.header)
      .send({ url: 'https://hooks.merchant.example/x', events: ['*'] });
    expect(create.status).toBe(403);
    expect(db.tables.webhooks).toHaveLength(0);
  });
});

describe('role levels', () => {
  it('lets a developer manage webhooks but not plans or coupons', async () => {
    const hook = await request(app).post('/webhooks').set('Authorization', keys.developer.header)
      .send({ url: 'https://hooks.merchant.example/x', events: ['*'] });
    expect(hook.status).toBe(201);

    const plan = await request(app).post('/plans').set('Authorization', keys.developer.header).send({});
    expect(plan.status).toBe(403);
    expect(plan.body.required_role).toBe('admin');
    const coupon = await request(app).post('/coupons').set('Authorization', keys.developer.header).send({});
    expect(coupon.status).toBe(403);
  });

  it('keeps legacy merchant keys without a member working as owner keys', async () => {
    const res = await request(app).post('/webhooks').set('Authorization', keys.owner.header)
      .send({ url: 'https://hooks.merchant.example/owner', events: ['*'] });
    expect(res.status).toBe(201);
  });

  it('applies a role change on the next request', async () => {
    const before = await request(app).post('/webhooks').set('Authorization', keys.developer.header)
      .send({ url: 'https://hooks.merchant.example/a', events: ['*'] });
    expect(before.status).toBe(201);

    const demote = await request(app)
      .patch(`/organizations/${organizationId}/members/${wallets.developer}`)
      .set('Authorization', keys.admin.header)
      .send({ role: 'viewer' });
    expect(demote.status).toBe(200);

    const after = await request(app).post('/webhooks').set('Authorization', keys.developer.header)
      .send({ url: 'https://hooks.merchant.example/b', events: ['*'] });
    expect(after.status).toBe(403);
  });
});

describe('removing a member', () => {
  it('revokes the member\'s keys so they get a 401', async () => {
    const removed = await request(app)
      .delete(`/organizations/${organizationId}/members/${wallets.developer}`)
      .set('Authorization', keys.admin.header);
    expect(removed.status).toBe(204);
    expect(db.tables.api_keys.find((k) => k.id === keys.developer.row.id).revoked_at).toBeTruthy();

    const res = await request(app).get('/plans').set('Authorization', keys.developer.header);
    expect(res.status).toBe(401);
  });

  it('rejects a member key even if its membership disappears without revocation', async () => {
    db.tables.organization_members = db.tables.organization_members.filter((m) => m.wallet_address !== wallets.viewer);
    const res = await request(app).get('/plans').set('Authorization', keys.viewer.header);
    expect(res.status).toBe(401);
  });
});

describe('creating keys', () => {
  it('refuses general merchant keys (which act as owner) to non-owners', async () => {
    for (const role of ['admin', 'developer', 'viewer']) {
      const res = await request(app).post('/api-keys').set('Authorization', keys[role].header)
        .send({ name: 'escalate', environment: 'test' });
      expect(res.status).toBe(403);
    }
  });

  it('refuses a member key for a higher role', async () => {
    const res = await request(app).post(`/organizations/${organizationId}/api-keys`)
      .set('Authorization', keys.admin.header)
      .send({ name: 'escalate', environment: 'test', wallet_address: ownerWallet });
    expect(res.status).toBe(403);
  });

  it('binds a member key to its organization', async () => {
    const res = await request(app).post(`/organizations/${organizationId}/api-keys`)
      .set('Authorization', keys.admin.header)
      .send({ name: 'ci', environment: 'test', wallet_address: wallets.viewer });
    expect(res.status).toBe(201);
    expect(res.body.api_key.organization_id).toBe(organizationId);
    expect(res.body.api_key.organization_member_wallet).toBe(wallets.viewer);
  });
});
