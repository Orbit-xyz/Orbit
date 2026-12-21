import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
describe('atomic gift issuance, claims and plan migrations (#465 #466)', () => {
  let db; let merchant; let legacy; let target; let subscription;
  const wallet = 'G' + 'A'.repeat(55);
  beforeAll(async () => {
    db = new PGlite();
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
  }, 60000);
  afterAll(async () => db?.close());
  beforeEach(async () => {
    await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await db.exec(fs.readFileSync(path.resolve(__dirname, '../schema.sql'), 'utf8'));
    merchant = (await db.query("INSERT INTO merchants (wallet_address,name) VALUES ('GMERCHANT','M') RETURNING id")).rows[0].id;
    legacy = (await db.query("INSERT INTO plans (merchant_id,name,usdc_amount,interval_seconds) VALUES ($1,'Legacy',100000000,2592000) RETURNING id", [merchant])).rows[0].id;
    target = (await db.query("INSERT INTO plans (merchant_id,name,usdc_amount,interval_seconds) VALUES ($1,'New',200000000,2592000) RETURNING id", [merchant])).rows[0].id;
    subscription = (await db.query("INSERT INTO subscriptions (plan_id,customer_wallet_address,next_billing_date,status) VALUES ($1,$2,NOW(),'active') RETURNING id", [legacy, wallet])).rows[0].id;
  }, 60000);
  const batch = async () => (await db.query(
    "INSERT INTO gift_pass_batches (merchant_id,plan_id,plan_name,quantity,months,unit_price,total_amount,created_by_wallet,amount_units,token_contract_id,destination_wallet,payment_memo) VALUES ($1,$2,'Legacy',1,3,10,30,$3,300000000,'CTOKEN','GTREASURY',$4) RETURNING id",
    [merchant, legacy, wallet, 'c'.repeat(64)])).rows[0].id;
  const issue = async (id, tx, code) => (await db.query(
    'SELECT confirm_paid_gift_batch($1,$2,$3,$4::jsonb) AS issued', [merchant, id, tx, JSON.stringify([code])])).rows[0].issued;
  const claim = async (hash) => (await db.query('SELECT claim_paid_gift_pass($1,$2) AS pass', [hash, wallet])).rows[0].pass;
  const campaign = async (from = legacy, to = target, owner = merchant) => (await db.query(
    "SELECT create_plan_migration($1,$2,$3,10,NOW()+INTERVAL '30 days','CORBIT','CTOKEN','Test SDF Network ; September 2015') AS id", [owner, from, to])).rows[0].id;

  it('issues hashes once and refuses reusing a payment for another batch', async () => {
    const first = await batch(); const second = await batch();
    const issued = await issue(first, 'a'.repeat(64), 'b'.repeat(64));
    expect(issued.passes).toHaveLength(1);
    expect(issued.passes[0]).not.toHaveProperty('code_hash');
    expect(issued.passes[0]).not.toHaveProperty('claim_url');
    await expect(issue(first, 'a'.repeat(64), 'd'.repeat(64))).rejects.toMatchObject({ code: '23505' });
    await expect(issue(second, 'a'.repeat(64), 'e'.repeat(64))).rejects.toMatchObject({ code: '23505' });
    expect((await db.query('SELECT payment_status FROM gift_pass_batches WHERE id=$1', [second])).rows[0].payment_status).toBe('pending');
  });
  it('claims exactly once under parallel requests and refuses expired or revoked claims', async () => {
    const id = await batch(); const hash = 'b'.repeat(64);
    await issue(id, 'a'.repeat(64), hash);
    const claims = await Promise.all([claim(hash), claim(hash)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claims.find(Boolean).claimed_by_wallet).toBe(wallet);
    await db.query("UPDATE gift_pass_codes SET state='unclaimed',expires_at=NOW()-INTERVAL '1 second' WHERE code_hash=$1", [hash]);
    expect(await claim(hash)).toBeNull();
    await db.query("UPDATE gift_pass_codes SET state='revoked',expires_at=NOW()+INTERVAL '1 day' WHERE code_hash=$1", [hash]);
    expect(await claim(hash)).toBeNull();
  });
  it('rolls back issuance entirely when one generated hash is invalid', async () => {
    const id = await batch();
    await expect(issue(id, 'a'.repeat(64), 'bad')).rejects.toMatchObject({ code: '23514' });
    expect((await db.query('SELECT count(*)::int AS n FROM gift_pass_codes')).rows[0].n).toBe(0);
    expect((await db.query('SELECT payment_status FROM gift_pass_batches WHERE id=$1', [id])).rows[0].payment_status).toBe('pending');
  });
  it('persists only real active subscribers and closes the legacy plan to new signups', async () => {
    const id = await campaign();
    const records = (await db.query('SELECT * FROM plan_migration_subscribers WHERE campaign_id=$1', [id])).rows;
    expect(records).toHaveLength(1); expect(records[0].subscription_id).toBe(subscription);
    expect(records[0].status).toBe('pending'); expect(records[0].vault_tx_hash).toBeNull();
    await expect(db.query("INSERT INTO subscriptions (plan_id,customer_wallet_address,next_billing_date) VALUES ($1,'GOTHER',NOW())", [legacy])).rejects.toMatchObject({ code: '23514' });
    const empty = (await db.query("INSERT INTO plans (merchant_id,name,usdc_amount,interval_seconds) VALUES ($1,'Empty',300000000,2592000) RETURNING id", [merchant])).rows[0].id;
    const emptyCampaign = await campaign(empty);
    expect((await db.query('SELECT count(*)::int AS n FROM plan_migration_subscribers WHERE campaign_id=$1', [emptyCampaign])).rows[0].n).toBe(0);
  });
  it('rejects cross-merchant plans and commits subscriber state together with the new agreed price', async () => {
    const outsider = (await db.query("INSERT INTO merchants (wallet_address,name) VALUES ('GOTHER','Other') RETURNING id")).rows[0].id;
    await expect(campaign(legacy, target, outsider)).rejects.toMatchObject({ code: 'P0002' });
    const id = await campaign();
    const record = (await db.query('SELECT id FROM plan_migration_subscribers WHERE campaign_id=$1', [id])).rows[0].id;
    const confirm = (a, b) => db.query('SELECT confirm_plan_migration($1,$2,$3,NOW()+INTERVAL \'30 days\') AS ok', [record, a, b]);
    expect((await confirm('a'.repeat(64), 'b'.repeat(64))).rows[0].ok).toBe(true);
    const row = (await db.query('SELECT plan_id,agreed_usdc_amount FROM subscriptions WHERE id=$1', [subscription])).rows[0];
    expect(row.plan_id).toBe(target); expect(Number(row.agreed_usdc_amount)).toBe(180000000);
    expect((await confirm('a'.repeat(64), 'b'.repeat(64))).rows[0].ok).toBe(true);
    expect((await confirm('c'.repeat(64), 'd'.repeat(64))).rows[0].ok).toBe(false);
  });
  it('refuses expired campaigns without changing the subscription', async () => {
    const id = await campaign();
    await db.query("UPDATE plan_migration_campaigns SET sunset_at=NOW()-INTERVAL '1 second' WHERE id=$1", [id]);
    const record = (await db.query('SELECT id FROM plan_migration_subscribers WHERE campaign_id=$1', [id])).rows[0].id;
    expect((await db.query("SELECT confirm_plan_migration($1,$2,$3,NOW()) AS ok", [record, 'a'.repeat(64), 'b'.repeat(64)])).rows[0].ok).toBe(false);
    expect((await db.query('SELECT plan_id FROM subscriptions WHERE id=$1', [subscription])).rows[0].plan_id).toBe(legacy);
  });
});
