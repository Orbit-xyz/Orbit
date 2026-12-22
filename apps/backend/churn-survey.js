const { z } = require('zod');
const { Parser } = require('json2csv');
const { createRateLimiter } = require('./rateLimit');
const { StrKey } = require('@stellar/stellar-sdk');
const walletProof = require('./wallet-proof');

const ChurnSurveyResponseSchema = z.object({
    merchant_id: z.string().uuid(),
    subscriber_wallet: z.string(),
    plan_id: z.string().uuid().nullable().optional(),
    reason: z.string().min(1).max(255),
    comment: z.string().max(5000).nullable().optional(),
    retention_accepted: z.boolean().optional(),
});

const SurveyAggregateQuerySchema = z.object({
    merchant_id: z.string().uuid(),
    start_date: z.string().datetime().optional(),
    end_date: z.string().datetime().optional(),
});

async function submitChurnSurveyResponse(db, {
    merchantId,
    subscriberWallet,
    planId,
    reason,
    comment,
    retentionAccepted,
}) {
    const { data, error } = await db
        .from('churn_survey_responses')
        .insert({
            merchant_id: merchantId,
            subscriber_wallet: subscriberWallet,
            plan_id: planId,
            reason,
            comment,
            retention_accepted: retentionAccepted || false,
        })
        .select();

    if (error) throw error;
    return data[0];
}

async function getChurnSurveyAggregates(db, {
    merchantId,
    startDate = null,
    endDate = null,
}) {
    let query = db
        .from('churn_survey_responses')
        .select('reason, retention_accepted, created_at')
        .eq('merchant_id', merchantId);

    if (startDate) {
        query = query.gte('created_at', startDate);
    }

    if (endDate) {
        query = query.lte('created_at', endDate);
    }

    const { data, error } = await query;

    if (error) throw error;

    // Calculate aggregates
    const reasons = {};
    let retentionCount = 0;
    let totalResponses = 0;

    (data || []).forEach(response => {
        totalResponses++;

        reasons[response.reason] = (reasons[response.reason] || 0) + 1;

        if (response.retention_accepted) {
            retentionCount++;
        }
    });

    return {
        total_responses: totalResponses,
        reason_counts: reasons,
        retention_acceptance_rate: totalResponses > 0 ? retentionCount / totalResponses : 0,
        retention_accepted_count: retentionCount,
    };
}

async function getChurnSurveyRawData(db, {
    merchantId,
    startDate = null,
    endDate = null,
    limit = 10000,
}) {
    let query = db
        .from('churn_survey_responses')
        .select('*')
        .eq('merchant_id', merchantId);

    if (startDate) {
        query = query.gte('created_at', startDate);
    }

    if (endDate) {
        query = query.lte('created_at', endDate);
    }

    const { data, error } = await query
        .order('created_at', { ascending: false })
        .limit(limit);

    if (error) throw error;
    return data || [];
}

async function exportChurnSurveyData(db, {
    merchantId,
    startDate = null,
    endDate = null,
}) {
    const data = await getChurnSurveyRawData(db, {
        merchantId,
        startDate,
        endDate,
    });

    if (data.length === 0) {
        return '';
    }

    const fields = ['id', 'subscriber_wallet', 'plan_id', 'reason', 'comment', 'retention_accepted', 'created_at'];
    const parser = new Parser({ fields });

    try {
        const safe = data.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
            typeof value === 'string' && /^[\s\u0000-\u001f]*[=+@\-\t\r]/.test(value) ? "'" + value : value,
        ])));
        return parser.parse(safe);
    } catch (error) {
        throw new Error(`CSV export failed: ${error.message}`);
    }
}

async function getChurnSurveyResponsesByReason(db, merchantId, reason) {
    const { data, error } = await db
        .from('churn_survey_responses')
        .select('*')
        .eq('merchant_id', merchantId)
        .eq('reason', reason)
        .order('created_at', { ascending: false });

    if (error) throw error;
    return data || [];
}

// Checks that the subscriber really subscribes to one of the merchant's plans (and
// to `planId` when given), so a survey cannot be filed against someone else's merchant.
async function subscriberBelongsToMerchant(db, { merchantId, subscriberWallet, planId }) {
    let query = db
        .from('subscriptions')
        .select('id, plans!inner(merchant_id)')
        .eq('customer_wallet_address', subscriberWallet)
        .eq('plans.merchant_id', merchantId);
    if (planId) query = query.eq('plan_id', planId);
    const { data, error } = await query.limit(1);
    if (error) throw error;
    return Array.isArray(data) && data.length > 0;
}

// Merchant routes use the authenticated merchant; only submitting a survey is public (#529).
function registerChurnSurveyRoutes(app, getSupabase, authenticateMerchant) {
    const submitLimit = createRateLimiter({
        name: 'churn-survey-submit',
        store: app.locals.rateLimiters?.ip?.store,
        windowMs: Number(process.env.CHURN_SURVEY_RATE_LIMIT_WINDOW_MS) || 10 * 60 * 1000,
        limit: Number(process.env.CHURN_SURVEY_RATE_LIMIT_MAX) || 10,
        keyGenerator: (req) => req.ip,
        message: 'Too many survey submissions, please retry later',
    });
    const handle = (fn) => async (req, res) => {
        try {
            const db = getSupabase();
            if (!db) return res.status(503).json({ error: 'Database unavailable' });
            await fn(db, req, res);
        } catch (error) {
            res.status(400).json({ error: error.message });
        }
    };
    const dateOrNull = (value) => (value ? new Date(value).toISOString() : null);

    // Scope the one-use challenge to this merchant and subscriber wallet.
    app.post('/api/churn-survey/challenge', submitLimit, handle(async (db, req, res) => {
        const { merchant_id, subscriber_wallet, plan_id } = req.body || {};
        const parsed = z.object({ merchant_id: z.string().uuid(), subscriber_wallet: z.string().refine(StrKey.isValidEd25519PublicKey), plan_id: z.string().uuid().nullable().optional() }).safeParse({ merchant_id, subscriber_wallet, plan_id });
        if (!parsed.success) return res.status(400).json({ error: 'Invalid merchant, subscriber or plan' });
        if (!await subscriberBelongsToMerchant(db, { merchantId: merchant_id, subscriberWallet: subscriber_wallet, planId: plan_id })) return res.status(403).json({ error: 'Subscriber does not belong to this merchant or plan' });
        res.json(await walletProof.issueChallenge(db, { wallet: subscriber_wallet, planId: `churn:${merchant_id}` }));
    }));

    const submit = handle(async (db, req, res) => {
        const { merchant_id, subscriber_wallet, plan_id, reason, comment, retention_accepted, wallet_proof } = req.body || {};
        ChurnSurveyResponseSchema.parse({ merchant_id, subscriber_wallet, plan_id, reason, comment, retention_accepted });
        if (!StrKey.isValidEd25519PublicKey(subscriber_wallet)) return res.status(400).json({ error: 'Invalid subscriber wallet' });
        if (!await subscriberBelongsToMerchant(db, { merchantId: merchant_id, subscriberWallet: subscriber_wallet, planId: plan_id })) return res.status(403).json({ error: 'Subscriber does not belong to this merchant or plan' });
        if (!await walletProof.consumeProof(db, { wallet: subscriber_wallet, planId: `churn:${merchant_id}`, proof: wallet_proof })) return res.status(401).json({ error: 'A fresh proof of wallet ownership is required' });
        const response = await submitChurnSurveyResponse(db, { merchantId: merchant_id, subscriberWallet: subscriber_wallet, planId: plan_id, reason, comment, retentionAccepted: retention_accepted });
        res.status(201).json({ response });
    });
    app.post('/api/churn-survey/submit', submitLimit, submit);
    app.post('/churn-surveys', submitLimit, submit);
    app.get('/churn-surveys', authenticateMerchant, handle(async (db, req, res) => {
        res.json({ responses: await getChurnSurveyRawData(db, { merchantId: req.merchant.id }) });
    }));

    // Get survey aggregates (merchant endpoint)
    app.get('/api/churn-survey/aggregates', authenticateMerchant, handle(async (db, req, res) => {
        const { start_date, end_date } = req.query;
        const aggregates = await getChurnSurveyAggregates(db, {
            merchantId: req.merchant.id,
            startDate: dateOrNull(start_date),
            endDate: dateOrNull(end_date),
        });
        res.json(aggregates);
    }));

    // Export survey data as CSV
    app.get('/api/churn-survey/export', authenticateMerchant, handle(async (db, req, res) => {
        const { start_date, end_date } = req.query;
        const csv = await exportChurnSurveyData(db, {
            merchantId: req.merchant.id,
            startDate: dateOrNull(start_date),
            endDate: dateOrNull(end_date),
        });

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="churn-survey-${Date.now()}.csv"`);
        res.send(csv);
    }));

    // Get responses by reason (merchant endpoint)
    app.get('/api/churn-survey/responses-by-reason', authenticateMerchant, handle(async (db, req, res) => {
        const { reason } = req.query;
        if (!reason) {
            return res.status(400).json({ error: 'reason required' });
        }
        res.json({ responses: await getChurnSurveyResponsesByReason(db, req.merchant.id, reason) });
    }));
}

module.exports = {
    submitChurnSurveyResponse,
    getChurnSurveyAggregates,
    getChurnSurveyRawData,
    exportChurnSurveyData,
    getChurnSurveyResponsesByReason,
    registerChurnSurveyRoutes,
};
