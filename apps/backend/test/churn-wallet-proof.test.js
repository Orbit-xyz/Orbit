import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { registerChurnSurveyRoutes } = require('../churn-survey.js');
const merchant = '7f8b9a10-b2c3-4d5e-a6f7-112233445566';
const otherMerchant = '0d4c2a6e-8f1b-4c3d-9e5a-6b7c8d9e0f12';
const subscriber = Keypair.random();
const stranger = Keypair.random();

function makeDb() {
  const tables = { customer_portal_challenges: [], churn_survey_responses: [], subscriptions: [{ id: 's1', customer_wallet_address: subscriber.publicKey(), plans: { merchant_id: merchant } }] };
  function from(table) {
    const filters = []; let mutation; let payload;
    const matches = row => filters.every(fn => fn(row));
    const execute = () => {
      const rows = tables[table] || [];
      if (mutation === 'insert') { const inserted = [payload].flat().map(row => ({ id: row.id || 'response-1', ...row })); rows.push(...inserted); return { data: inserted, error: null }; }
      const selected = rows.filter(matches);
      if (mutation === 'update') selected.forEach(row => Object.assign(row, payload));
      return { data: selected, error: null };
    };
    const query = {
      select: () => query, limit: () => query, order: () => query,
      eq: (key, value) => { filters.push(row => key.split('.').reduce((v, k) => v?.[k], row) === value); return query; },
      is: (key, value) => { filters.push(row => (row[key] ?? null) === value); return query; },
      gt: (key, value) => { filters.push(row => row[key] > value); return query; },
      insert: value => { mutation = 'insert'; payload = value; return query; },
      update: value => { mutation = 'update'; payload = value; return query; },
      maybeSingle: async () => { const result = execute(); return { ...result, data: result.data[0] || null }; },
      then: (resolve, reject) => Promise.resolve().then(execute).then(resolve, reject),
    };
    return query;
  }
  return { tables, from };
}

describe('churn survey subscriber proof', () => {
  let app, db;
  beforeEach(() => {
    db = makeDb(); app = express(); app.use(express.json());
    registerChurnSurveyRoutes(app, () => db, (req, res, next) => {
      if (!req.headers.authorization) return res.status(401).json({ error: 'Unauthorized' });
      req.merchant = { id: merchant }; next();
    });
  });
  const body = () => ({ merchant_id: merchant, subscriber_wallet: subscriber.publicKey(), reason: 'price' });
  async function challenge() { const res = await request(app).post('/api/churn-survey/challenge').send(body()); expect(res.status).toBe(200); return res.body; }
  function sign(keypair, c) { const tx = TransactionBuilder.fromXDR(c.transaction, c.network_passphrase); tx.sign(keypair); return { challenge_id: c.challenge_id, signed_transaction: tx.toXDR() }; }
  it('requires authentication and scopes reads to the authenticated merchant', async () => {
    expect((await request(app).get('/churn-surveys')).status).toBe(401);
    db.tables.churn_survey_responses.push({ id: 'one', merchant_id: merchant }, { id: 'two', merchant_id: otherMerchant });
    const res = await request(app).get(`/churn-surveys?merchant_id=${otherMerchant}`).set('Authorization', 'Bearer test');
    expect(res.body.responses.map(row => row.id)).toEqual(['one']);
  });
  it('rejects missing and wrong-wallet proofs, accepts a valid proof once', async () => {
    expect((await request(app).post('/churn-surveys').send(body())).status).toBe(401);
    const c = await challenge();
    expect((await request(app).post('/churn-surveys').send({ ...body(), wallet_proof: sign(stranger, c) })).status).toBe(401);
    const proof = sign(subscriber, c);
    expect((await request(app).post('/churn-surveys').send({ ...body(), wallet_proof: proof })).status).toBe(201);
    expect((await request(app).post('/churn-surveys').send({ ...body(), wallet_proof: proof })).status).toBe(401);
    expect(db.tables.churn_survey_responses).toHaveLength(1);
  });
});
