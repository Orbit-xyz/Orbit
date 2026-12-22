const crypto = require('crypto');
const { sendServerError } = require('./server-error');
const { z } = require('zod');
const { StrKey } = require('@stellar/stellar-sdk');

/**
 * GDPR/CCPA Cryptographic Data Shredding & Privacy Erasure (#138)
 *
 * Implements per-user envelope encryption with unique Data Encryption Keys (DEKs).
 * Cryptographic erasure destroys the user's DEK, rendering encrypted PII mathematically
 * unrecoverable. Anonymizes personal identifiers and IP logs while preserving financial
 * totals, transaction counts, and accounting integrity.
 * Issues tamper-evident compliance deletion certificates.
 */

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96 bits recommended for GCM
const AUTH_TAG_LENGTH = 16; // 128 bits
const MIN_SECRET_LENGTH = 32;
const DEV_SECRET_BYTES = 32;

const DEV_SECRETS = new Map();

function isProduction() {
    return process.env.NODE_ENV === 'production';
}

function resolveSecret({ name, aliases = [], purpose }) {
    const names = [name, ...aliases];
    for (const n of names) {
        const value = process.env[n];
        if (value && value.trim()) {
            if (value.trim().length < MIN_SECRET_LENGTH) {
                throw new Error(`${n} must be at least ${MIN_SECRET_LENGTH} characters`);
            }
            return { value: value.trim(), keyId: `${n}:sha256:${crypto.createHash('sha256').update(value.trim()).digest('hex').slice(0, 12)}` };
        }
    }
    if (isProduction()) {
        throw new Error(`${name} is required in production (${purpose})`);
    }
    if (!DEV_SECRETS.has(name)) {
        DEV_SECRETS.set(name, crypto.randomBytes(DEV_SECRET_BYTES).toString('hex'));
    }
    const value = DEV_SECRETS.get(name);
    return { value, keyId: `dev:${name}` };
}

function getMasterKeyMaterial() {
    return resolveSecret({
        name: 'PRIVACY_MASTER_KEY',
        aliases: ['PII_ENCRYPTION_MASTER_KEY'],
        purpose: 'encrypts per-subject data encryption keys',
    });
}

function getComplianceSigningMaterial() {
    return resolveSecret({
        name: 'PRIVACY_COMPLIANCE_SIGNING_SECRET',
        purpose: 'signs tamper-evident erasure certificates',
    });
}

// Master Key derivation (KEK - Key Encryption Key)
function getMasterKey() {
    const rawKey = getMasterKeyMaterial().value;
    return crypto.createHash('sha256').update(rawKey).digest();
}

function getComplianceSigningSecret() {
    return getComplianceSigningMaterial().value;
}

/**
 * Generates a new 256-bit cryptographically secure DEK.
 */
function generateUserDek() {
    return crypto.randomBytes(32);
}

/**
 * Encrypts a DEK using the Master KEK.
 */
function encryptDek(dek, masterKey = getMasterKey(), keyId = getMasterKeyMaterial().keyId) {
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, masterKey, iv);
    const encrypted = Buffer.concat([cipher.update(dek), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
        encryptedDek: encrypted.toString('hex'),
        iv: iv.toString('hex'),
        authTag: authTag.toString('hex'),
        keyId,
    };
}

/**
 * Decrypts an encrypted DEK using the Master KEK.
 */
function decryptDek(encryptedDekHex, ivHex, authTagHex, masterKey = getMasterKey()) {
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const decipher = crypto.createDecipheriv(ALGORITHM, masterKey, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(Buffer.from(encryptedDekHex, 'hex')), decipher.final()]);
    return decrypted;
}

/**
 * Encrypts subscriber PII using their unique DEK.
 */
function encryptPii(plaintext, dek) {
    if (!plaintext) return null;
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, dek, iv);
    const encrypted = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return JSON.stringify({
        c: encrypted.toString('base64'),
        iv: iv.toString('base64'),
        t: authTag.toString('base64'),
    });
}

/**
 * Decrypts subscriber PII using their unique DEK.
 */
function decryptPii(encryptedJson, dek) {
    if (!encryptedJson) return null;
    try {
        const parsed = JSON.parse(encryptedJson);
        const iv = Buffer.from(parsed.iv, 'base64');
        const authTag = Buffer.from(parsed.t, 'base64');
        const ciphertext = Buffer.from(parsed.c, 'base64');
        const decipher = crypto.createDecipheriv(ALGORITHM, dek, iv);
        decipher.setAuthTag(authTag);
        const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        return decrypted.toString('utf8');
    } catch {
        return null;
    }
}

/**
 * Computes deterministic one-way subject hash for key management and certificates.
 */
function computeSubjectHash(merchantId, customerWallet) {
    return crypto.createHash('sha256').update(`${merchantId}:${customerWallet.trim()}`).digest('hex');
}

/**
 * Computes deterministic pseudonym for anonymizing records without retaining PII.
 */
function computePseudonym(merchantId, customerWallet) {
    const hash = crypto.createHash('sha256').update(`anon:${merchantId}:${customerWallet.trim()}`).digest('hex');
    return `anon_${hash.slice(0, 20)}`;
}

/**
 * Retrieves or initializes the user's DEK.
 */
async function getOrCreateUserDek(supabase, merchantId, customerWallet) {
    const subjectHash = computeSubjectHash(merchantId, customerWallet);

    const { data: existing, error: selectErr } = await supabase
        .from('user_encryption_keys')
        .select('*')
        .eq('merchant_id', merchantId)
        .eq('subject_hash', subjectHash)
        .maybeSingle();

    if (selectErr) throw selectErr;

    if (existing) {
        if (existing.status === 'shredded' || !existing.encrypted_dek) {
            return null; // Key was permanently shredded
        }
        const dek = decryptDek(existing.encrypted_dek, existing.iv, existing.auth_tag);
        return dek;
    }

    // Generate new DEK and encrypt with KEK
    const newDek = generateUserDek();
    const { encryptedDek, iv, authTag, keyId } = encryptDek(newDek);

    const baseRow = {
        merchant_id: merchantId,
        subject_hash: subjectHash,
        encrypted_dek: encryptedDek,
        iv,
        auth_tag: authTag,
        status: 'active',
        created_at: new Date().toISOString(),
    };
    const { error: insertErr } = await supabase.from('user_encryption_keys').insert({ ...baseRow, key_id: keyId });
    if (insertErr) {
        const missingKeyIdColumn = ['42703', 'PGRST204'].includes(insertErr.code) &&
            /key_id/i.test(insertErr.message || '');
        if (!missingKeyIdColumn) throw insertErr;
        const { error: fallbackError } = await supabase.from('user_encryption_keys').insert(baseRow);
        if (fallbackError) throw fallbackError;
    }

    return newDek;
}

/**
 * Permanently and irreversibly destroys the user's DEK.
 */
async function destroyUserDek(supabase, merchantId, customerWallet) {
    const subjectHash = computeSubjectHash(merchantId, customerWallet);

    // Overwrite with random garbage first, then nullify to prevent any forensic recovery.
    const tombstoneGarbage = crypto.randomBytes(32).toString('hex');
    const { error: overwriteErr } = await supabase.from('user_encryption_keys').update({
        encrypted_dek: tombstoneGarbage,
        iv: null,
        auth_tag: null,
        status: 'shredded',
        shredded_at: new Date().toISOString(),
    }).eq('merchant_id', merchantId).eq('subject_hash', subjectHash);
    if (overwriteErr) throw overwriteErr;

    // Final purge of key material
    const { error } = await supabase.from('user_encryption_keys').update({
        encrypted_dek: null,
        iv: null,
        auth_tag: null,
        status: 'shredded',
        shredded_at: new Date().toISOString(),
    }).eq('merchant_id', merchantId).eq('subject_hash', subjectHash);
    if (error) throw error;

    return true;
}

/**
 * Signs compliance certificate using HMAC-SHA256 to ensure it is tamper-evident.
 */
function signCertificate(certificateData) {
    const secret = getComplianceSigningSecret();
    const payload = JSON.stringify(certificateData, Object.keys(certificateData).sort());
    return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

/**
 * Executes GDPR/CCPA cryptographic shredding and anonymization workflow.
 */
async function executeErasureRequest({
    supabase,
    merchantId,
    customerWalletAddress,
    reason = 'GDPR/CCPA Right to Erasure Request',
}) {
    const subjectHash = computeSubjectHash(merchantId, customerWalletAddress);
    const pseudonym = computePseudonym(merchantId, customerWalletAddress);

    // Purge survey text even on retries of older erasure certificates.
    const { error: surveyError } = await supabase.from('churn_survey_responses').delete()
        .eq('merchant_id', merchantId).eq('subscriber_wallet', customerWalletAddress);
    if (surveyError) throw surveyError;

    // 1. Check idempotency: Return existing certificate if already shredded
    const { data: existingCert, error: certLookupErr } = await supabase
        .from('compliance_deletion_certificates')
        .select('*')
        .eq('merchant_id', merchantId)
        .eq('subject_hash', subjectHash)
        .maybeSingle();
    if (certLookupErr) throw certLookupErr;

    if (existingCert && existingCert.certificate_data) {
        return {
            idempotent: true,
            certificate: existingCert.certificate_data,
            signature: existingCert.signature,
        };
    }

    const counts = {
        subscriptions: 0,
        auditLogs: 0,
        paymentTransactions: 0,
    };

    // 3. Anonymize Subscriptions: replace wallet with pseudonym, wipe PII metadata, cancel status
    const { data: subRows, error: subLookupErr } = await supabase
        .from('subscriptions')
        .select('id, plans!inner(merchant_id)')
        .eq('customer_wallet_address', customerWalletAddress)
        .eq('plans.merchant_id', merchantId);
    if (subLookupErr) throw subLookupErr;

    if (subRows && subRows.length > 0) {
        const subIds = subRows.map((s) => s.id);
        const { count, error: subUpdateErr } = await supabase
            .from('subscriptions')
            .update({
                customer_wallet_address: pseudonym,
                status: 'cancelled',
                metadata: {},
            }, { count: 'exact' })
            .in('id', subIds);
        if (subUpdateErr) throw subUpdateErr;
        counts.subscriptions = count ?? subRows.length;
    }

    // 4. Anonymize Audit Logs: redact actor and mask IP
    const { count: auditCount, error: auditErr } = await supabase
        .from('audit_logs')
        .update({
            actor_address: pseudonym,
            ip_address: '0.0.0.0',
            changes_before: null,
            changes_after: null,
        }, { count: 'exact' })
        .eq('merchant_id', merchantId)
        .eq('actor_address', customerWalletAddress);
    if (auditErr) throw auditErr;
    counts.auditLogs = auditCount ?? 0;

    // 5. Anonymize Financial Records (payment_transactions):
    // Preserves amounts, tx_hash, settled_at, status, plan_id, while anonymizing customer wallet
    const { count: txCount, error: txErr } = await supabase
        .from('payment_transactions')
        .update({
            customer_wallet_address: pseudonym,
        }, { count: 'exact' })
        .eq('merchant_id', merchantId)
        .eq('customer_wallet_address', customerWalletAddress);
    if (txErr) throw txErr;
    counts.paymentTransactions = txCount ?? 0;

    // Destroy the key only after every identifying record was anonymized.
    await destroyUserDek(supabase, merchantId, customerWalletAddress);

    // 6. Generate tamper-evident compliance deletion certificate
    const shreddedAt = new Date().toISOString();
    const certificateId = crypto.randomUUID();

    const certificate = {
        certificate_id: certificateId,
        merchant_id: merchantId,
        subject_hash: subjectHash,
        pseudonym,
        erasure_method: 'crypto_shredding_aes_256_gcm_dek_destruction',
        dek_destroyed: true,
        reason,
        shredded_at: shreddedAt,
        records_anonymized: counts,
        kek_key_id: getMasterKeyMaterial().keyId,
        signing_key_id: getComplianceSigningMaterial().keyId,
    };

    const signature = signCertificate(certificate);

    // Save certificate
    const { error: certificateErr } = await supabase.from('compliance_deletion_certificates').insert({
        id: certificateId,
        merchant_id: merchantId,
        subject_hash: subjectHash,
        certificate_data: certificate,
        signature,
        created_at: shreddedAt,
    });
    if (certificateErr) throw certificateErr;

    return {
        idempotent: false,
        certificate,
        signature,
    };
}

const erasureRequestSchema = z.object({
    customer_wallet_address: z.string().min(10, 'Valid customer wallet address required'),
    reason: z.string().max(255).optional(),
});

function registerPrivacyRoutes(app, { getPrimarySupabase, authenticateMerchant }) {
    /**
     * POST /privacy/erasure-request (#138)
     * GDPR/CCPA Cryptographic Data Shredding Endpoint
     */
    app.post('/privacy/erasure-request', authenticateMerchant, async (req, res) => {
        const parseResult = erasureRequestSchema.safeParse(req.body);
        if (!parseResult.success) {
            return res.status(400).json({ error: parseResult.error.issues[0].message });
        }

        const { customer_wallet_address, reason } = parseResult.data;

        // Validate wallet format if it's a Stellar address
        if (customer_wallet_address.startsWith('G') && !StrKey.isValidEd25519PublicKey(customer_wallet_address)) {
            return res.status(400).json({ error: 'Invalid Stellar Ed25519 public address' });
        }

        try {
            const supabase = getPrimarySupabase(app);
            if (!supabase) {
                return res.status(500).json({ error: 'Primary database client not initialized' });
            }

            const merchantId = req.merchant.id;
            const result = await executeErasureRequest({
                supabase,
                merchantId,
                customerWalletAddress: customer_wallet_address,
                reason,
            });

            return res.status(result.idempotent ? 200 : 201).json({
                success: true,
                message: result.idempotent
                    ? 'Erasure request was previously completed. Replaying deletion certificate.'
                    : 'Cryptographic data shredding and record anonymization completed successfully.',
                certificate: result.certificate,
                signature: result.signature,
            });
        } catch (err) {
            console.error('Error processing privacy erasure request:', err);
            return sendServerError(res, err, 'privacy erasure request');
        }
    });
}

module.exports = {
    generateUserDek,
    encryptDek,
    decryptDek,
    encryptPii,
    decryptPii,
    computeSubjectHash,
    computePseudonym,
    getOrCreateUserDek,
    destroyUserDek,
    signCertificate,
    executeErasureRequest,
    registerPrivacyRoutes,
};
