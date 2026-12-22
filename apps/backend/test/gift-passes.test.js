import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createRequire } from 'node:module';
import { Keypair } from '@stellar/stellar-sdk';
import { createFakeSupabase } from './fakeSupabase.js';
const require = createRequire(import.meta.url);
const { registerGiftPassRoutes, codeHash } = require('../gift-passes.js');
const merchant = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const id = '00000000-0000-4000-8000-000000000003';
const code = 'ORB-' + 'ab'.repeat(24);
const wallet = Keypair.random().publicKey();
const pass = (extra = {}) => ({ id, merchant_id: merchant, batch_id: id, code_hash: codeHash(code), state: 'unclaimed', expires_at: '2035-01-01', gift_pass_batches: { payment_status: 'confirmed' }, ...extra });
function appFor(db, { merchantId = merchant, authed = true, ...options } = {}) {
  const app = express(); app.use(express.json());
  registerGiftPassRoutes(app, () => db, (req, res, next) => {
    if (!authed) return res.status(401).json({ error: 'Unauthorized' });
    req.merchant = { id: merchantId, wallet_address: wallet }; next();
  }, options);
  return app;
}
describe('payment-backed gift passes (#465)', () => {
  it('requires merchant authentication and hides all claim secrets on list', async () => {
    const db = createFakeSupabase({ gift_pass_codes: [pass(), pass({ id: 'other', merchant_id: other })] });
    expect((await request(appFor(db, { authed: false })).get('/gift-passes')).status).toBe(401);
    const list = await request(appFor(db)).get('/gift-passes');
    expect(list.body.passes).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(codeHash(code));
    expect(JSON.stringify(list.body)).not.toContain(code);
  });
  it('rejects arbitrary claim mutations and only revokes owned unclaimed passes', async () => {
    const db = createFakeSupabase({ gift_pass_codes: [pass()] });
    expect((await request(appFor(db)).patch('/gift-passes/' + id).send({ state: 'claimed', claimed_by: wallet })).status).toBe(405);
    expect((await request(appFor(db, { merchantId: other })).delete('/gift-passes/' + id)).status).toBe(404);
    expect((await request(appFor(db)).delete('/gift-passes/' + id)).body.revoked).toBe(true);
    expect(db.tables.gift_pass_codes[0].state).toBe('revoked');
  });
  it.each([
    [{ state: 'claimed' }, 409, 'code_already_claimed'],
    [{ state: 'revoked' }, 410, 'code_revoked'],
    [{ expires_at: '2000-01-01' }, 410, 'code_expired'],
  ])('rejects unavailable codes before asking for a signature', async (extra, status, expected) => {
    const proof = { issueChallenge: vi.fn() };
    const response = await request(appFor(createFakeSupabase({ gift_pass_codes: [pass(extra)] }), { walletProof: proof }))
      .post('/gift-passes/challenge').send({ code, wallet_address: wallet });
    expect(response.status).toBe(status); expect(response.body.code).toBe(expected);
    expect(proof.issueChallenge).not.toHaveBeenCalled();
  });
  it('requires a valid one-time wallet proof before claiming', async () => {
    const db = createFakeSupabase({ gift_pass_codes: [pass()] });
    db.rpc = vi.fn();
    const response = await request(appFor(db, { walletProof: { consumeProof: async () => false } }))
      .post('/gift-passes/claim').send({ code, wallet_address: wallet });
    expect(response.status).toBe(401); expect(db.rpc).not.toHaveBeenCalled();
  });
  it('does not issue codes for a failed or wrong payment, and scopes batches to their merchant', async () => {
    const db = createFakeSupabase({ gift_pass_batches: [{ id, merchant_id: merchant, payment_status: 'pending', quantity: 1 }] });
    db.rpc = vi.fn();
    const verifyGiftPayment = vi.fn().mockRejectedValue(Object.assign(new Error('wrong payment'), { status: 422 }));
    const app = appFor(db, { verifyGiftPayment, getSorobanServer: () => ({}) });
    expect((await request(app).post('/gift-passes/confirm-payment').send({ batch_id: id, tx_hash: 'a'.repeat(64) })).status).toBe(422);
    expect(db.rpc).not.toHaveBeenCalled();
    expect((await request(appFor(db, { merchantId: other })).post('/gift-passes/confirm-payment').send({ batch_id: id, tx_hash: 'a'.repeat(64) })).status).toBe(404);
  });
  it('rate-limits public claim attempts', async () => {
    const app = appFor(createFakeSupabase());
    let response;
    for (let i = 0; i < 21; i++) response = await request(app).post('/gift-passes/claim').send({});
    expect(response.status).toBe(429);
  });
});
