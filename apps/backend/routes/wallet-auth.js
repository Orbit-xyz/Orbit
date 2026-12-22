const crypto = require('crypto');
const { Keypair, StrKey } = require('@stellar/stellar-sdk');
const { hashApiKey } = require('../apiKeys');
const { createRateLimiter } = require('../rateLimit');

function registerWalletAuth(app, getSupabase, authenticateMerchant) {
    const sharedRateLimitStore = app.locals.rateLimiters?.ip?.store;
    const walletChallengeIpLimit = createRateLimiter({
        name: 'wallet-challenge-ip',
        store: sharedRateLimitStore,
        windowMs: 5 * 60 * 1000,
        limit: Number(process.env.WALLET_CHALLENGE_IP_LIMIT) || 10,
        keyGenerator: (req) => req.ip,
    });
    const walletChallengeAddressLimit = createRateLimiter({
        name: 'wallet-challenge-address',
        store: sharedRateLimitStore,
        windowMs: 5 * 60 * 1000,
        limit: Number(process.env.WALLET_CHALLENGE_ADDRESS_LIMIT) || 5,
        keyGenerator: (req) => req.body?.address?.toUpperCase(),
    });

    app.post('/auth/wallet/challenge', walletChallengeIpLimit, walletChallengeAddressLimit, async (req, res) => {
        const address = req.body?.address;
        if (!StrKey.isValidEd25519PublicKey(address || '')) {
            return res.status(400).json({ error: 'Invalid wallet address' });
        }
        const supabase = getSupabase();
        if (!supabase) return res.status(503).json({ error: 'Authentication service unavailable' });

        const nonce = crypto.randomBytes(32).toString('hex');
        const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
        const message = `Orbit merchant sign-in\nWallet: ${address}\nNonce: ${nonce}\nExpires: ${expiresAt}`;

        try {
            const { error } = await supabase.from('wallet_auth_challenges').insert({
                nonce, address, message, expires_at: expiresAt,
            });
            if (error) throw error;
            res.json({ nonce, message, expires_at: expiresAt });
        } catch (error) {
            console.error('Failed to create wallet authentication challenge:', error);
            res.status(500).json({ error: 'Failed to create wallet authentication challenge' });
        }
    });

    app.post('/auth/wallet/verify', async (req, res) => {
        const { nonce, signature, name } = req.body || {};
        if (typeof nonce !== 'string' || typeof signature !== 'string' || signature.length > 512) {
            return res.status(400).json({ error: 'nonce and signature are required' });
        }
        if (name !== undefined && (typeof name !== 'string' || (name.trim() && name.trim().length < 2))) {
            return res.status(400).json({ error: 'Merchant name must contain at least two characters' });
        }

        const supabase = getSupabase();
        if (!supabase) return res.status(503).json({ error: 'Authentication service unavailable' });

        try {
            const { data: challenge, error: challengeError } = await supabase
                .from('wallet_auth_challenges')
                .select('nonce, address, message')
                .eq('nonce', nonce)
                .is('used_at', null)
                .gt('expires_at', new Date().toISOString())
                .maybeSingle();
            if (challengeError) throw challengeError;

            let validSignature = false;
            try {
                validSignature = Boolean(challenge && Keypair.fromPublicKey(challenge.address)
                    .verifyMessage(challenge.message, Buffer.from(signature, 'base64')));
            } catch {
                validSignature = false;
            }
            if (!validSignature) {
                return res.status(401).json({ error: 'Invalid or expired wallet proof' });
            }

            const usedAt = new Date().toISOString();
            const { data: consumed, error: consumeError } = await supabase
                .from('wallet_auth_challenges')
                .update({ used_at: usedAt })
                .eq('nonce', nonce)
                .is('used_at', null)
                .gt('expires_at', usedAt)
                .select('nonce')
                .maybeSingle();
            if (consumeError) throw consumeError;
            if (!consumed) {
                return res.status(401).json({ error: 'Wallet challenge has already been used or expired' });
            }

            const merchantName = typeof name === 'string' ? name.trim().slice(0, 255) : '';
            const { data: existingMerchant, error: existingError } = await supabase.from('merchants')
                .select('id,name,wallet_address,created_at')
                .eq('wallet_address', challenge.address)
                .maybeSingle();
            if (existingError) throw existingError;

            const { data: merchant, error: merchantError } = await supabase.from('merchants')
                .upsert({
                    wallet_address: challenge.address,
                    name: merchantName || existingMerchant?.name || `Merchant ${challenge.address.slice(0, 8)}`,
                }, { onConflict: 'wallet_address' })
                .select('id,name,wallet_address,created_at')
                .single();
            if (merchantError) throw merchantError;

            const token = `oms_${crypto.randomBytes(32).toString('hex')}`;
            const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
            const { error: sessionError } = await supabase.from('merchant_sessions').insert({
                merchant_id: merchant.id,
                token_hash: hashApiKey(token),
                expires_at: expiresAt,
            });
            if (sessionError) throw sessionError;

            res.json({
                token,
                expires_at: expiresAt,
                user: {
                    id: merchant.id,
                    name: merchant.name,
                    wallet_address: merchant.wallet_address,
                    created_at: merchant.created_at,
                },
            });
        } catch (error) {
            console.error('Wallet authentication failed:', error);
            res.status(500).json({ error: 'Wallet authentication failed' });
        }
    });

    app.get('/auth/wallet/session', authenticateMerchant, (req, res) => {
        if (req.apiKey?.authType !== 'wallet_session') {
            return res.status(401).json({ error: 'Wallet session required' });
        }
        res.json({ user: req.merchant });
    });

    app.post('/auth/wallet/signout', authenticateMerchant, async (req, res) => {
        if (req.apiKey?.authType !== 'wallet_session' || !req.merchantSession?.id) {
            return res.status(401).json({ error: 'Wallet session required' });
        }
        const { error } = await getSupabase().from('merchant_sessions')
            .update({ revoked_at: new Date().toISOString() })
            .eq('id', req.merchantSession.id)
            .is('revoked_at', null);
        if (error) {
            console.error('Failed to revoke wallet session:', error);
            return res.status(500).json({ error: 'Failed to revoke wallet session' });
        }
        res.status(204).end();
    });

    const challengeCleanup = setInterval(async () => {
        try {
            const supabase = getSupabase();
            if (!supabase) return;
            const { error } = await supabase.from('wallet_auth_challenges')
                .delete()
                .lt('expires_at', new Date().toISOString());
            if (error) console.error('Failed to clean up expired wallet challenges:', error);
        } catch (error) {
            console.error('Failed to clean up expired wallet challenges:', error);
        }
    }, 60 * 1000);
    challengeCleanup.unref?.();
}

module.exports = { registerWalletAuth };
