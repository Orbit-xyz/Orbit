import test from 'node:test';
import assert from 'node:assert/strict';
import { Account, Address, Contract, Keypair, Networks, StrKey, TransactionBuilder, nativeToScVal } from '@stellar/stellar-sdk';
import { checkPriceChangeTransactions, formatUsdcUnits } from '../src/lib/price-change.ts';

const ORBIT = StrKey.encodeContract(Buffer.alloc(32, 7));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 9));
const wallet = Keypair.random().publicKey();
const merchant = Keypair.random().publicKey();
const networkPassphrase = Networks.TESTNET;

const build = (source, contract, fn, ...args) => new TransactionBuilder(new Account(source, '1'), { fee: '100', networkPassphrase })
  .addOperation(new Contract(contract).call(fn, ...args)).setTimeout(30).build().toXDR();
const allowance = (from = wallet) => ({ purpose: 'allowance', transaction_xdr: build(from, TOKEN, 'approve',
  Address.fromString(from).toScVal(), Address.fromString(ORBIT).toScVal(), nativeToScVal(144n, { type: 'i128' }), nativeToScVal(5000, { type: 'u32' })) });
const terms = (amount = 12n, to = merchant, fn = 'update_vault_terms') => ({ purpose: 'vault_terms', transaction_xdr: build(wallet, ORBIT, fn,
  Address.fromString(wallet).toScVal(), Address.fromString(to).toScVal(), nativeToScVal(amount, { type: 'i128' }), nativeToScVal(2592000n, { type: 'u64' })) });
const expected = { wallet, merchant, newAmount: '12', networkPassphrase };

test('accepts the allowance and new terms shown on the page (#500)', () => {
  assert.doesNotThrow(() => checkPriceChangeTransactions([allowance(), terms()], expected));
});

test('refuses terms for another amount, merchant or function', () => {
  assert.throws(() => checkPriceChangeTransactions([allowance(), terms(99n)], expected), /price shown/);
  assert.throws(() => checkPriceChangeTransactions([allowance(), terms(12n, Keypair.random().publicKey())], expected), /price shown/);
  assert.throws(() => checkPriceChangeTransactions([allowance(), terms(12n, merchant, 'update_vault')], expected), /price shown/);
  assert.throws(() => checkPriceChangeTransactions([allowance(Keypair.random().publicKey()), terms()], expected), /wallet/);
  assert.throws(() => checkPriceChangeTransactions([terms(), allowance()], expected), /expected ones/);
});

test('formats raw USDC units', () => {
  assert.equal(formatUsdcUnits('12000000'), '1.2 USDC');
  assert.equal(formatUsdcUnits(10000000), '1 USDC');
  assert.equal(formatUsdcUnits(null), '—');
});
