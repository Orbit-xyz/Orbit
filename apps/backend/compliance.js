const { sendServerError } = require('./server-error');
const { z } = require('zod');
const crypto = require('crypto');

const exportQuery = z.object({
  year: z.coerce.number().int().min(2000).max(3000),
  format: z.enum(['json', 'csv']).default('json'),
});

const taxProfileSchema = z.object({
  businessLegalName: z.string().trim().min(1).max(255).optional(),
  registeredEntityAddress: z.string().trim().min(1).max(500).optional(),
  city: z.string().trim().max(128).optional(),
  stateProvince: z.string().trim().max(128).optional(),
  postalCode: z.string().trim().max(32).optional(),
  country: z.string().trim().min(2).max(8).transform((v) => v.toUpperCase()).optional(),
  taxId: z.string().trim().min(1).max(128).optional(),
  clearTaxId: z.boolean().optional(),
  vatNumber: z.string().trim().max(128).optional(),
  clearVatNumber: z.boolean().optional(),
});

const contractorTaxSchema = z.object({
  walletAddress: z.string().trim().min(1).max(128),
  legalName: z.string().trim().min(1).max(255).optional(),
  country: z.string().trim().min(2).max(8).transform((v) => v.toUpperCase()).optional(),
  taxId: z.string().trim().max(128).optional(),
  clearTaxId: z.boolean().optional(),
  taxForm: z.enum(['W-9', 'W-8BEN', 'pending']).optional(),
  withholdingExempt: z.boolean().optional(),
  submittedAt: z.string().datetime().nullable().optional(),
  notes: z.string().trim().max(500).optional(),
});

const TAX_ID_ALGO = 'aes-256-gcm';
const TAX_ID_IV_LENGTH = 12;
const MASK_CHAR_RE = /[*•●Xx]/;

function taxIdEncryptionKey() {
  const raw = process.env.TAX_ID_ENCRYPTION_KEY || process.env.PRIVACY_MASTER_KEY || process.env.PII_ENCRYPTION_MASTER_KEY;
  if (raw && raw.trim()) return crypto.createHash('sha256').update(raw.trim()).digest();
  if (process.env.NODE_ENV === 'production') {
    throw new Error('TAX_ID_ENCRYPTION_KEY (or PRIVACY_MASTER_KEY) is required in production');
  }
  return crypto.createHash('sha256').update('orbit-dev-tax-id-key').digest();
}

function encryptTaxId(value) {
  const clean = String(value || '').trim();
  if (!clean) return '';
  const key = taxIdEncryptionKey();
  const iv = crypto.randomBytes(TAX_ID_IV_LENGTH);
  const cipher = crypto.createCipheriv(TAX_ID_ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({ v: 1, c: encrypted.toString('base64'), iv: iv.toString('base64'), t: tag.toString('base64') });
}

function decryptTaxId(value) {
  const clean = String(value || '').trim();
  if (!clean) return '';
  try {
    const parsed = JSON.parse(clean);
    if (!parsed || parsed.v !== 1 || !parsed.c || !parsed.iv || !parsed.t) return clean;
    const key = taxIdEncryptionKey();
    const decipher = crypto.createDecipheriv(TAX_ID_ALGO, key, Buffer.from(parsed.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(parsed.t, 'base64'));
    const out = Buffer.concat([decipher.update(Buffer.from(parsed.c, 'base64')), decipher.final()]);
    return out.toString('utf8');
  } catch {
    return clean;
  }
}

function hasMaskedChars(value) {
  return MASK_CHAR_RE.test(String(value || ''));
}

function looksMaskedTaxId(value) {
  const clean = String(value || '').trim();
  if (!clean) return false;
  if (!clean.includes('*')) return false;
  return /^[*\s-]+[A-Za-z0-9]+$/.test(clean) || /^[*]+$/.test(clean);
}

function assertUnmasked(fieldName, value) {
  if (value === undefined) return;
  const clean = String(value || '').trim();
  if (!clean) return;
  if (looksMaskedTaxId(clean)) {
    const err = new Error(`${fieldName} must not contain a masked value`);
    err.status = 400;
    throw err;
  }
}

function taxIdMeta(value) {
  const real = decryptTaxId(value);
  const clean = String(real || '').trim();
  return {
    hasTaxId: Boolean(clean),
    taxIdLast4: clean ? clean.slice(-4) : '',
  };
}

function serializeTaxProfile(row) {
  if (!row) return null;
  const tax = taxIdMeta(row.tax_id);
  const vat = taxIdMeta(row.vat_number);
  return {
    businessLegalName: row.business_legal_name,
    registeredEntityAddress: row.registered_entity_address,
    city: row.city || '',
    stateProvince: row.state_province || '',
    postalCode: row.postal_code || '',
    country: row.country,
    hasTaxId: tax.hasTaxId,
    taxIdLast4: tax.taxIdLast4,
    hasVatNumber: vat.hasTaxId,
    vatNumberLast4: vat.taxIdLast4,
    updatedAt: row.updated_at,
  };
}

function serializeContractorRecord(row) {
  const tax = taxIdMeta(row.tax_id);
  return {
    walletAddress: row.wallet_address,
    legalName: row.legal_name,
    country: row.country,
    hasTaxId: tax.hasTaxId,
    taxIdLast4: tax.taxIdLast4,
    taxForm: row.tax_form,
    withholdingExempt: Boolean(row.withholding_exempt),
    submittedAt: row.submitted_at || null,
    notes: row.notes || undefined,
  };
}

function registerComplianceRoutes(app, getSupabase, authenticateMerchant) {
  app.get('/compliance/tax-export', authenticateMerchant, async (req, res) => {
    const parsed = exportQuery.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
    const supabase = getSupabase();
    if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
    try {
      const start = `${parsed.data.year}-01-01T00:00:00.000Z`;
      const end = `${parsed.data.year + 1}-01-01T00:00:00.000Z`;
      const { data, error } = await supabase
        .from('tax_transactions')
        .select('*')
        .eq('merchant_id', req.merchant.id)
        .gte('created_at', start)
        .lt('created_at', end)
        .order('created_at', { ascending: true });
      if (error) throw error;
      if (parsed.data.format === 'csv') {
        const rows = data || [];
        const columns = ['recipient_wallet', 'amount', 'currency', 'tax_type', 'created_at'];
        const csv = [
          columns.join(','),
          ...rows.map((row) => columns.map((key) => JSON.stringify(row[key] ?? '')).join(',')),
        ].join('\n');
        res.type('text/csv').attachment(`orbit-tax-${parsed.data.year}.csv`).send(csv);
      } else {
        res.json({ year: parsed.data.year, records: data || [] });
      }
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/compliance/tax-profile', authenticateMerchant, async (req, res) => {
    const supabase = getSupabase();
    if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
    try {
      const { data, error } = await supabase
        .from('merchant_tax_profiles')
        .select('*')
        .eq('merchant_id', req.merchant.id)
        .maybeSingle();
      if (error) throw error;
      res.json({ profile: serializeTaxProfile(data) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/compliance/tax-profile', authenticateMerchant, async (req, res) => {
    const parsed = taxProfileSchema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
    const supabase = getSupabase();
    if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
    const p = parsed.data;
    try {
      assertUnmasked('taxId', p.taxId);
      assertUnmasked('vatNumber', p.vatNumber);
      if (p.clearTaxId && p.taxId !== undefined) {
        return res.status(400).json({ error: 'Provide either taxId or clearTaxId, not both' });
      }
      if (p.clearVatNumber && p.vatNumber !== undefined) {
        return res.status(400).json({ error: 'Provide either vatNumber or clearVatNumber, not both' });
      }
      const { data: existing, error: existingErr } = await supabase
        .from('merchant_tax_profiles')
        .select('*')
        .eq('merchant_id', req.merchant.id)
        .maybeSingle();
      if (existingErr) throw existingErr;

      const required = ['businessLegalName', 'registeredEntityAddress', 'country'];
      if (!existing) {
        for (const k of required) {
          if (!p[k]) return res.status(400).json({ error: `${k} is required` });
        }
        if (p.taxId === undefined && !p.clearTaxId) return res.status(400).json({ error: 'taxId is required' });
      }

      const nextTaxId = p.clearTaxId ? null : (p.taxId !== undefined ? encryptTaxId(p.taxId) : (existing?.tax_id ?? null));
      const nextVat = p.clearVatNumber ? null : (p.vatNumber !== undefined ? (p.vatNumber ? encryptTaxId(p.vatNumber) : null) : (existing?.vat_number ?? null));

      const row = {
        merchant_id: req.merchant.id,
        business_legal_name: p.businessLegalName ?? existing?.business_legal_name,
        registered_entity_address: p.registeredEntityAddress ?? existing?.registered_entity_address,
        city: p.city !== undefined ? (p.city || null) : (existing?.city ?? null),
        state_province: p.stateProvince !== undefined ? (p.stateProvince || null) : (existing?.state_province ?? null),
        postal_code: p.postalCode !== undefined ? (p.postalCode || null) : (existing?.postal_code ?? null),
        country: p.country ?? existing?.country,
        tax_id: nextTaxId,
        vat_number: nextVat,
        updated_at: new Date().toISOString(),
      };
      if (!row.business_legal_name || !row.registered_entity_address || !row.country) {
        return res.status(400).json({ error: 'businessLegalName, registeredEntityAddress, and country are required' });
      }
      if (!row.tax_id) return res.status(400).json({ error: 'taxId is required' });

      const { data, error } = await supabase
        .from('merchant_tax_profiles')
        .upsert(row, { onConflict: 'merchant_id' })
        .select()
        .single();
      if (error) throw error;
      res.json({ profile: serializeTaxProfile(data) });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.get('/compliance/contractors', authenticateMerchant, async (req, res) => {
    const supabase = getSupabase();
    if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
    try {
      const { data, error } = await supabase
        .from('contractor_tax_records')
        .select('*')
        .eq('merchant_id', req.merchant.id)
        .order('updated_at', { ascending: false });
      if (error) throw error;
      res.json({ contractors: (data || []).map(serializeContractorRecord) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/compliance/contractors', authenticateMerchant, async (req, res) => {
    const parsed = contractorTaxSchema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
    const supabase = getSupabase();
    if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
    const c = parsed.data;
    try {
      assertUnmasked('taxId', c.taxId);
      if (c.clearTaxId && c.taxId !== undefined) {
        return res.status(400).json({ error: 'Provide either taxId or clearTaxId, not both' });
      }
      const { data: existing, error: existingErr } = await supabase
        .from('contractor_tax_records')
        .select('*')
        .eq('merchant_id', req.merchant.id)
        .eq('wallet_address', c.walletAddress)
        .maybeSingle();
      if (existingErr) throw existingErr;

      if (!existing) {
        if (!c.legalName || !c.country) {
          return res.status(400).json({ error: 'legalName and country are required for new contractor records' });
        }
      }

      const nextTaxId = c.clearTaxId ? '' : (c.taxId !== undefined ? (c.taxId ? encryptTaxId(c.taxId) : '') : (existing?.tax_id ?? ''));
      const nextTaxForm = c.taxForm ?? existing?.tax_form ?? 'pending';
      const submittedAt = c.submittedAt !== undefined
        ? c.submittedAt
        : (nextTaxForm !== 'pending' && !existing?.submitted_at ? new Date().toISOString() : (existing?.submitted_at || null));

      const row = {
        merchant_id: req.merchant.id,
        wallet_address: c.walletAddress,
        legal_name: c.legalName ?? existing?.legal_name,
        country: c.country ?? existing?.country,
        tax_id: nextTaxId,
        tax_form: nextTaxForm,
        withholding_exempt: c.withholdingExempt ?? existing?.withholding_exempt ?? false,
        submitted_at: submittedAt,
        notes: c.notes !== undefined ? (c.notes || null) : (existing?.notes ?? null),
        updated_at: new Date().toISOString(),
      };
      if (!row.legal_name || !row.country) {
        return res.status(400).json({ error: 'legalName and country are required' });
      }

      const { data, error } = await supabase
        .from('contractor_tax_records')
        .upsert(row, { onConflict: 'merchant_id,wallet_address' })
        .select()
        .single();
      if (error) throw error;
      res.json({ contractor: serializeContractorRecord(data) });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });
}

module.exports = { registerComplianceRoutes, encryptTaxId, decryptTaxId, looksMaskedTaxId, taxIdMeta };
