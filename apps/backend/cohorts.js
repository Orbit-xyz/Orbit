'use strict';

const monthKey = (value) => new Date(value).toISOString().slice(0, 7);
const monthIndex = (value) => { const d = new Date(value); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };
const endOfMonth = (index) => new Date(Date.UTC(Math.floor(index / 12), index % 12 + 1, 1));

const historyOf = (sub) => sub.subscription_status_history || sub.history || [];

// A customer who cancelled and subscribed to the same plan again has several rows
// (#499). Count them as one customer, acquired with the first row; the status at a
// month boundary is the newest status change of any of their rows before it.
function mergeReturningCustomers(subscriptions) {
    const byCustomer = new Map();
    for (const sub of subscriptions) {
        const key = `${sub.plan_id}|${sub.customer_wallet_address}`;
        if (!byCustomer.has(key)) byCustomer.set(key, []);
        byCustomer.get(key).push(sub);
    }
    return [...byCustomer.values()].map((rows) => {
        if (rows.length === 1) return rows[0];
        rows.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
        const history = rows.flatMap((row, index) => {
            const own = historyOf(row);
            // A returning row with no recorded history became active when it was created
            return index > 0 && own.length === 0 ? [{ status: 'active', changed_at: row.created_at }] : own;
        });
        return { ...rows[0], subscription_status_history: history, subscription_ids: rows.map((row) => row.id) };
    });
}

function calculateCohorts(subscriptions, { planId, from, to, months = 12 } = {}) {
    const filtered = mergeReturningCustomers(subscriptions).filter((s) => (!planId || s.plan_id === planId) && (!from || Date.parse(s.created_at) >= Date.parse(from)) && (!to || Date.parse(s.created_at) < Date.parse(to)));
    const grouped = new Map();
    for (const sub of filtered) {
        const key = monthKey(sub.created_at);
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(sub);
    }
    return [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([cohort, members]) => {
        const acquired = monthIndex(members[0].created_at);
        const cells = [];
        for (let offset = 0; offset < months; offset += 1) {
            const boundary = endOfMonth(acquired + offset);
            if (boundary > new Date()) break;
            const retained = [], churned = [];
            for (const member of members) {
                const events = [...historyOf(member)].sort((a, b) => Date.parse(a.changed_at) - Date.parse(b.changed_at));
                let status = 'active';
                for (const event of events) if (Date.parse(event.changed_at) < boundary.getTime()) status = event.status;
                (status === 'active' || status === 'pending_pull' ? retained : churned).push(member.customer_wallet_address);
            }
            cells.push({ month: offset, retained: retained.length, retention: members.length ? Math.round(retained.length * 10000 / members.length) / 100 : 0, churned_wallets: churned });
        }
        return { cohort, acquired: members.length, cells };
    });
}

function registerCohortRoutes(app, getSupabase, authenticateMerchant) {
    app.get('/analytics/cohorts', authenticateMerchant, async (req, res) => {
        const supabase = getSupabase();
        if (!supabase) return res.status(503).json({ error: 'Database not configured' });
        const { data, error } = await supabase.from('subscriptions').select('id,plan_id,customer_wallet_address,created_at,plans!inner(merchant_id,name),subscription_status_history(status,changed_at)').eq('plans.merchant_id', req.merchant.id);
        if (error) throw error;
        const cohorts = calculateCohorts(data || [], { planId: req.query.plan_id, from: req.query.from, to: req.query.to, months: Math.min(24, Math.max(1, Number(req.query.months) || 12)) });
        res.json({ cohorts });
    });
}
module.exports = { calculateCohorts, mergeReturningCustomers, registerCohortRoutes };
