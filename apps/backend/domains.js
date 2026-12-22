const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const { z } = require('zod');

const HOSTNAME_REGEX =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function normalizeHostname(raw) {
  return String(raw || '').trim().toLowerCase();
}

function isValidHostname(raw) {
  return HOSTNAME_REGEX.test(normalizeHostname(raw));
}

const createDomainSchema = z.object({
  domain: z
    .string()
    .trim()
    .min(1, 'Domain is required')
    .transform((v) => v.toLowerCase())
    .refine((v) => HOSTNAME_REGEX.test(v), 'Invalid hostname format (expected e.g. pay.example.com)'),
});

const slugSchema = z.object({
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/, 'Invalid slug'),
  plan_id: z.string().uuid('plan_id must be a valid UUID'),
}).strict();

const DNS_TIMEOUT_MS = Number(process.env.DOMAIN_DNS_TIMEOUT_MS) || 5000;
const VERIFY_MIN_INTERVAL_MS = Number(process.env.DOMAIN_VERIFY_MIN_INTERVAL_MS) || 5000;
const verifyAttempts = new Map();

const withTimeout = (promise, timeoutMs = DNS_TIMEOUT_MS) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error('DNS lookup timed out')), timeoutMs)),
]);

async function verifyDnsRecords(domain, token, {
  resolveTxt = (hostname) => dns.resolveTxt(hostname),
  resolveCname = (hostname) => dns.resolveCname(hostname),
  timeoutMs = DNS_TIMEOUT_MS,
} = {}) {
  const [txtRecords, cnameRecords] = await Promise.all([
    withTimeout(resolveTxt(`_orbit-verify.${domain}`), timeoutMs),
    withTimeout(resolveCname(domain), timeoutMs),
  ]);
  const expectedTxt = `orbit-verify=${token}`;
  const txtMatch = (txtRecords || []).some((record) =>
    (Array.isArray(record) ? record.join('') : String(record)).trim() === expectedTxt
  );
  const cnameMatch = (cnameRecords || []).some((record) =>
    String(record).replace(/\.$/, '').toLowerCase() === 'cname.orbit.app'
  );
  return { txtMatch, cnameMatch, verified: txtMatch && cnameMatch };
}

async function readCertificateStatus(domain, {
  fetchImpl = globalThis.fetch,
  certificateStatusUrl = process.env.ORBIT_CERTIFICATE_STATUS_URL,
  timeoutMs = DNS_TIMEOUT_MS,
} = {}) {
  // A deployment without a certificate provider must never claim SSL active.
  if (!certificateStatusUrl || typeof fetchImpl !== 'function') return { status: 'pending' };
  const base = certificateStatusUrl.replace(/\/$/, '');
  const response = await withTimeout(fetchImpl(`${base}/${encodeURIComponent(domain)}`, {
    headers: { accept: 'application/json' },
  }), timeoutMs);
  if (!response.ok) return { status: 'pending', error: `Certificate provider returned ${response.status}` };
  const body = await response.json();
  if (body?.active === true || body?.status === 'active' || body?.certificate_status === 'active') {
    return { status: 'active' };
  }
  if (body?.status === 'error' || body?.certificate_status === 'error') {
    return { status: 'error', error: body.error || 'Certificate issuance failed' };
  }
  return { status: 'pending' };
}

function domainResponse(row) {
  const verificationStatus = row.verification_status === 'active' && row.certificate_status !== 'active'
    ? 'verified'
    : row.verification_status;
  return {
    ...row,
    // `active` means both DNS ownership and a real certificate are present.
    verification_status: row.certificate_status === 'active' && row.verification_status === 'verified'
      ? 'active'
      : verificationStatus,
  };
}

function registerDomainRoutes(app, getSupabase, authenticateMerchant, options = {}) {
  const {
    resolveTxt,
    resolveCname,
    fetchImpl = globalThis.fetch,
    certificateStatusUrl,
  } = options;

  const verifyDomain = async (id, merchantId, { enforceRateLimit = true } = {}) => {
    const supabase = getSupabase();
    if (!supabase) return { status: 500, body: { error: 'Supabase client not initialized' } };
    const rateKey = `${merchantId}:${id}`;
    const lastAttempt = verifyAttempts.get(rateKey) || 0;
    if (enforceRateLimit && Date.now() - lastAttempt < VERIFY_MIN_INTERVAL_MS) {
      return { status: 429, headers: { 'Retry-After': String(Math.ceil((VERIFY_MIN_INTERVAL_MS - (Date.now() - lastAttempt)) / 1000)) }, body: { error: 'Domain verification is being rate limited' } };
    }
    verifyAttempts.set(rateKey, Date.now());
    const { data: domainRow, error: lookupError } = await supabase
      .from('merchant_domains').select('*').eq('id', id).eq('merchant_id', merchantId).maybeSingle();
    if (lookupError) throw lookupError;
    if (!domainRow) return { status: 404, body: { error: 'Domain not found' } };

    const checkedAt = new Date().toISOString();
    try {
      const dnsResult = await verifyDnsRecords(domainRow.domain, domainRow.verification_token, { resolveTxt, resolveCname });
      if (!dnsResult.verified) {
        const fields = {
          verification_status: 'pending_dns',
          certificate_status: 'pending',
          last_checked_at: checkedAt,
          last_error: `DNS records missing (TXT: ${dnsResult.txtMatch ? 'ok' : 'missing'}, CNAME: ${dnsResult.cnameMatch ? 'ok' : 'missing'})`,
        };
        const { data, error } = await supabase.from('merchant_domains').update(fields).eq('id', id).eq('merchant_id', merchantId).select().single();
        if (error) throw error;
        return { status: 200, body: { verified: false, domain: domainResponse(data), dns: dnsResult } };
      }
      const certificate = await readCertificateStatus(domainRow.domain, { fetchImpl, certificateStatusUrl });
      const fields = {
        verification_status: 'verified',
        certificate_status: certificate.status,
        dns_verified_at: domainRow.dns_verified_at || checkedAt,
        last_checked_at: checkedAt,
        last_error: certificate.error || null,
      };
      const { data, error } = await supabase.from('merchant_domains').update(fields).eq('id', id).eq('merchant_id', merchantId).select().single();
      if (error?.code === '23505') return { status: 409, body: { error: 'This domain is already verified by another merchant' } };
      if (error) throw error;
      return { status: 200, body: { verified: true, certificate_status: certificate.status, domain: domainResponse(data), dns: dnsResult } };
    } catch (err) {
      const fields = { verification_status: 'error', certificate_status: 'pending', last_checked_at: checkedAt, last_error: err.message };
      await supabase.from('merchant_domains').update(fields).eq('id', id).eq('merchant_id', merchantId);
      return { status: 200, body: { verified: false, domain: { ...domainResponse(domainRow), ...fields }, error: err.message } };
    }
  };
  app.get('/domains', authenticateMerchant, async (req, res) => {
    const supabase = getSupabase();
    if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
    try {
      const { data, error } = await supabase
        .from('merchant_domains')
        .select('*')
        .eq('merchant_id', req.merchant.id)
        .order('created_at', { ascending: false });
      if (error) throw error;
      res.json({ domains: (data || []).map(domainResponse) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/domains', authenticateMerchant, async (req, res) => {
    const parsed = createDomainSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0].message });
    }
    const supabase = getSupabase();
    if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });

    const domain = parsed.data.domain;
    try {
      const { data: existing, error: lookupError } = await supabase
        .from('merchant_domains')
        .select('id')
        .eq('merchant_id', req.merchant.id)
        .eq('domain', domain);
      if (lookupError) throw lookupError;
      if (Array.isArray(existing) && existing.length > 0) {
        return res.status(409).json({ error: 'Domain is already registered for this merchant' });
      }

      const token = crypto.randomBytes(16).toString('hex');
      const { data, error } = await supabase
        .from('merchant_domains')
        .insert([
          {
            merchant_id: req.merchant.id,
            domain,
            verification_status: 'pending_dns',
            certificate_status: 'pending',
            verification_token: token,
            cname_target: 'cname.orbit.app',
            vanity_slugs: [],
          },
        ])
        .select()
        .single();
      if (error) {
        if (error.code === '23505') {
          return res.status(409).json({ error: 'Domain is already registered for this merchant' });
        }
        throw error;
      }
      res.status(201).json({ domain: domainResponse(data) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/domains/:id', authenticateMerchant, async (req, res) => {
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ error: 'Domain ID is required' });
    const supabase = getSupabase();
    if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
    try {
      const { data, error } = await supabase
        .from('merchant_domains')
        .delete()
        .eq('id', id)
        .eq('merchant_id', req.merchant.id)
        .select();
      if (error) throw error;
      if (!data || data.length === 0) {
        return res.status(404).json({ error: 'Domain not found' });
      }
      res.json({ deleted: true, id });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/domains/:id/verify', authenticateMerchant, async (req, res) => {
    try {
      const result = await verifyDomain(String(req.params.id || '').trim(), req.merchant.id);
      if (result.headers) res.set(result.headers);
      res.status(result.status).json(result.body);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/domains/:id/slugs', authenticateMerchant, async (req, res) => {
    const parsed = slugSchema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
    const supabase = getSupabase();
    if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
    try {
      const { data: domain, error: domainError } = await supabase.from('merchant_domains').select('*').eq('id', req.params.id).eq('merchant_id', req.merchant.id).maybeSingle();
      if (domainError) throw domainError;
      if (!domain) return res.status(404).json({ error: 'Domain not found' });
      if (domain.verification_status !== 'verified' && domain.verification_status !== 'active') return res.status(409).json({ error: 'Verify the domain before adding a payment slug' });
      const { data: plan, error: planError } = await supabase.from('plans').select('id, name').eq('id', parsed.data.plan_id).eq('merchant_id', req.merchant.id).maybeSingle();
      if (planError) throw planError;
      if (!plan) return res.status(404).json({ error: 'Plan not found for this merchant' });
      const slugs = Array.isArray(domain.vanity_slugs) ? domain.vanity_slugs : [];
      if (slugs.some((item) => item.slug === parsed.data.slug)) return res.status(409).json({ error: 'That slug is already mapped' });
      const slug = { id: crypto.randomUUID(), slug: parsed.data.slug, planId: plan.id, planName: plan.name, createdAt: new Date().toISOString() };
      const { data, error } = await supabase.from('merchant_domains').update({ vanity_slugs: [...slugs, slug] }).eq('id', domain.id).eq('merchant_id', req.merchant.id).select().single();
      if (error) throw error;
      res.status(201).json({ slug, domain: domainResponse(data) });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.delete('/domains/:id/slugs/:slugId', authenticateMerchant, async (req, res) => {
    const supabase = getSupabase();
    if (!supabase) return res.status(500).json({ error: 'Supabase client not initialized' });
    try {
      const { data: domain, error } = await supabase.from('merchant_domains').select('*').eq('id', req.params.id).eq('merchant_id', req.merchant.id).maybeSingle();
      if (error) throw error;
      if (!domain) return res.status(404).json({ error: 'Domain not found' });
      const slugs = Array.isArray(domain.vanity_slugs) ? domain.vanity_slugs : [];
      const next = slugs.filter((item) => item.id !== req.params.slugId);
      if (next.length === slugs.length) return res.status(404).json({ error: 'Slug not found' });
      const { error: updateError } = await supabase.from('merchant_domains').update({ vanity_slugs: next }).eq('id', domain.id).eq('merchant_id', req.merchant.id);
      if (updateError) throw updateError;
      res.json({ deleted: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get('/domains/resolve', async (req, res) => {
    const hostname = normalizeHostname(req.query.hostname);
    const slug = String(req.query.slug || '').replace(/^\/+/, '').toLowerCase();
    if (!isValidHostname(hostname)) return res.status(404).json({ error: 'Domain not found' });
    const supabase = getSupabase();
    if (!supabase) return res.status(503).json({ error: 'Domain resolver unavailable' });
    const { data: domains, error } = await supabase.from('merchant_domains').select('domain, verification_status, certificate_status, vanity_slugs').eq('domain', hostname);
    if (error) return res.status(500).json({ error: error.message });
    const domain = (Array.isArray(domains) ? domains : []).find((candidate) => candidate.verification_status === 'verified' && candidate.certificate_status === 'active');
    if (!domain || domain.verification_status !== 'verified' || domain.certificate_status !== 'active') return res.status(404).json({ error: 'Domain is not verified' });
    const mapping = (domain.vanity_slugs || []).find((item) => item.slug === slug);
    if (!mapping) return res.status(404).json({ error: 'Payment page not found' });
    res.json({ plan_id: mapping.planId, slug: mapping.slug });
  });

  app.locals.verifyMerchantDomain = verifyDomain;
}

/**
 * Re-checks every claimed domain outside the request path. This catches DNS
 * records that are removed after verification and lets certificate providers
 * converge without requiring a dashboard visit.
 */
function startDomainVerificationWorker({ getSupabase, verifyDomain, intervalMs = 60_000, logger = console }) {
  let stopped = false;
  let current = null;
  const runOnce = async () => {
    const supabase = getSupabase();
    if (!supabase || typeof verifyDomain !== 'function') return;
    const { data, error } = await supabase
      .from('merchant_domains')
      .select('id, merchant_id')
      .in('verification_status', ['pending_dns', 'verified', 'active', 'error']);
    if (error) throw error;
    for (const domain of data || []) {
      try {
        await verifyDomain(domain.id, domain.merchant_id, { enforceRateLimit: false });
      } catch (err) {
        logger.warn('domain_verification_worker_failed', { domain_id: domain.id, error: err.message });
      }
    }
  };
  const tick = () => {
    if (stopped || current) return current;
    current = runOnce()
      .catch((err) => logger.warn('domain_verification_worker_query_failed', { error: err.message }))
      .finally(() => { current = null; });
    return current;
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return {
    timer,
    runOnce,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await current;
    },
  };
}

module.exports = {
  registerDomainRoutes,
  startDomainVerificationWorker,
  normalizeHostname,
  isValidHostname,
  verifyDnsRecords,
  readCertificateStatus,
};
