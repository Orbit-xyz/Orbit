import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createRequire } from 'node:module';
import { createFakeSupabase } from './fakeSupabase.js';

const require = createRequire(import.meta.url);
const { registerComplianceRoutes } = require('../compliance.js');

function buildApp(supabase, { authed = true, merchantId = 'merch-1' } = {}) {
  const app = express();
  app.use(express.json());
  const authenticateMerchant = (req, res, next) => {
    if (!authed) return res.status(401).json({ error: 'Unauthorized' });
    req.merchant = { id: merchantId };
    next();
  };
  registerComplianceRoutes(app, () => supabase, authenticateMerchant);
  return app;
}

describe('compliance', () => {
  it('rejects unauthenticated requests with 401', async () => {
    const app = buildApp(createFakeSupabase({}), { authed: false });
    const res = await request(app).get('/compliance/tax-export?year=2026');
    expect(res.status).toBe(401);
  });

  it('validates year and format query parameters', async () => {
    const app = buildApp(createFakeSupabase({ tax_transactions: [] }));
    const badYear = await request(app).get('/compliance/tax-export?year=1999');
    expect(badYear.status).toBe(400);

    const badFormat = await request(app).get('/compliance/tax-export?year=2026&format=xml');
    expect(badFormat.status).toBe(400);
  });

  it('exports year-scoped records as JSON and CSV', async () => {
    const base = createFakeSupabase({
      tax_transactions: [
        {
          id: 't1',
          merchant_id: 'merch-1',
          recipient_wallet: 'GW1',
          amount: '100',
          currency: 'USDC',
          tax_type: 'vat',
          created_at: '2026-03-10T00:00:00.000Z',
        },
        {
          id: 't2',
          merchant_id: 'merch-1',
          recipient_wallet: 'GW2',
          amount: '200',
          currency: 'USDC',
          tax_type: 'vat',
          created_at: '2025-12-31T23:59:59.000Z',
        },
      ],
    });
    const supabase = {
      from: (table) => {
        const b = base.from(table);
        b.lt = (col, val) => b.lte(col, val);
        return b;
      },
    };
    const app = buildApp(supabase);

    const jsonRes = await request(app).get('/compliance/tax-export?year=2026');
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.body.year).toBe(2026);
    expect(jsonRes.body.records).toHaveLength(1);

    const csvRes = await request(app).get('/compliance/tax-export?year=2026&format=csv');
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(csvRes.text).toContain('recipient_wallet,amount,currency,tax_type,created_at');
    expect(csvRes.text).toContain('"GW1"');
  });

  it('persists tax profile and contractor records per merchant and masks tax IDs (#408)', async () => {
    const supabase = createFakeSupabase({
      merchant_tax_profiles: [],
      contractor_tax_records: [],
    });
    const app1 = buildApp(supabase, { merchantId: 'merch-1' });
    const app2 = buildApp(supabase, { merchantId: 'merch-2' });

    const putProfile = await request(app1).put('/compliance/tax-profile').send({
      businessLegalName: 'Acme Corp',
      registeredEntityAddress: '100 Main St',
      country: 'us',
      taxId: '84-2194812',
    });
    expect(putProfile.status).toBe(200);
    expect(putProfile.body.profile.hasTaxId).toBe(true);
    expect(putProfile.body.profile.taxIdLast4).toBe('4812');
    expect(putProfile.body.profile.taxId).toBeUndefined();

    const getProfile2 = await request(app2).get('/compliance/tax-profile');
    expect(getProfile2.status).toBe(200);
    expect(getProfile2.body.profile).toBeNull();

    const putContractor = await request(app1).put('/compliance/contractors').send({
      walletAddress: 'GD3AGJRMLRKRTQKBVMLT6AW34IZZ3IEALRHTY247BBNISVS452SMQDPG',
      legalName: 'Charlie Vance',
      country: 'US',
      taxId: '12-3456789',
      taxForm: 'W-9',
      withholdingExempt: false,
    });
    expect(putContractor.status).toBe(200);
    expect(putContractor.body.contractor.hasTaxId).toBe(true);
    expect(putContractor.body.contractor.taxIdLast4).toBe('6789');

    const list1 = await request(app1).get('/compliance/contractors');
    expect(list1.status).toBe(200);
    expect(list1.body.contractors).toHaveLength(1);
    expect(list1.body.contractors[0].taxIdLast4).toBe('6789');
  });

  it('keeps stored tax ids when non-sensitive fields change and rejects masked values (#483)', async () => {
    const supabase = createFakeSupabase({
      merchant_tax_profiles: [],
      contractor_tax_records: [],
    });
    const app = buildApp(supabase, { merchantId: 'merch-1' });

    const created = await request(app).put('/compliance/tax-profile').send({
      businessLegalName: 'Acme Corp',
      registeredEntityAddress: '100 Main St',
      country: 'US',
      taxId: '84-2194812',
    });
    expect(created.status).toBe(200);

    const edited = await request(app).put('/compliance/tax-profile').send({
      registeredEntityAddress: '200 Market St',
    });
    expect(edited.status).toBe(200);
    expect(edited.body.profile.hasTaxId).toBe(true);
    expect(edited.body.profile.taxIdLast4).toBe('4812');

    const masked = await request(app).put('/compliance/tax-profile').send({
      taxId: '******4812',
    });
    expect(masked.status).toBe(400);
    expect(masked.body.error).toMatch(/masked/i);

    const storedRow = supabase.tables.merchant_tax_profiles[0];
    expect(storedRow.tax_id).not.toBe('84-2194812');
    expect(storedRow.tax_id).not.toContain('******');

    const c = await request(app).put('/compliance/contractors').send({
      walletAddress: 'GD3AGJRMLRKRTQKBVMLT6AW34IZZ3IEALRHTY247BBNISVS452SMQDPG',
      legalName: 'Charlie Vance',
      country: 'US',
      taxId: '12-3456789',
      taxForm: 'pending',
      withholdingExempt: false,
    });
    expect(c.status).toBe(200);

    const formOnly = await request(app).put('/compliance/contractors').send({
      walletAddress: 'GD3AGJRMLRKRTQKBVMLT6AW34IZZ3IEALRHTY247BBNISVS452SMQDPG',
      taxForm: 'W-9',
      withholdingExempt: true,
    });
    expect(formOnly.status).toBe(200);
    expect(formOnly.body.contractor.hasTaxId).toBe(true);
    expect(formOnly.body.contractor.taxIdLast4).toBe('6789');

    const maskedContractor = await request(app).put('/compliance/contractors').send({
      walletAddress: 'GD3AGJRMLRKRTQKBVMLT6AW34IZZ3IEALRHTY247BBNISVS452SMQDPG',
      taxId: '******6789',
    });
    expect(maskedContractor.status).toBe(400);
  });
});
