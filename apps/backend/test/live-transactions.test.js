import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { Account, Address, Contract, Keypair, Memo, Networks, StrKey, TransactionBuilder, nativeToScVal } from '@stellar/stellar-sdk';
const require = createRequire(import.meta.url);
const { confirmedCall, verifyGiftPayment, integerUnits, memoFor } = require('../live-transactions');

const payer = Keypair.random();
const destination = Keypair.random().publicKey();
const token = StrKey.encodeContract(Buffer.alloc(32, 1));

function payment({ amount = 100n, receiver = destination, contract = token, memo = memoFor('gift-batch', 'one') } = {}) {
  const tx = new TransactionBuilder(new Account(payer.publicKey(), '1'), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call('transfer', Address.fromString(payer.publicKey()).toScVal(),
      Address.fromString(receiver).toScVal(), nativeToScVal(amount, { type: 'i128' })))
    .addMemo(Memo.hash(Buffer.from(memo, 'hex'))).setTimeout(60).build();
  tx.sign(payer);
  return { tx, hash: tx.hash().toString('hex'), server: { getTransaction: async () => ({ status: 'SUCCESS', ledger: 10, envelopeXdr: tx.toXDR() }) } };
}
const batch = (hash) => ({
  tx_hash: hash, token_contract_id: token, destination_wallet: destination,
  created_by_wallet: payer.publicKey(), amount_units: '100', payment_memo: memoFor('gift-batch', 'one'),
});
describe('confirmed gift-payment evidence (#465)', () => {
  it('accepts only the exact confirmed transfer', async () => {
    const { server, hash } = payment();
    await expect(verifyGiftPayment(server, batch(hash))).resolves.toMatchObject({ fn: 'transfer', ledger: 10 });
    expect(integerUnits('100.0000000')).toBe(100n);
    expect(() => integerUnits('1.5')).toThrow();
  });
  it.each([{ amount: 99n }, { receiver: payer.publicKey() }, { memo: memoFor('gift-batch', 'another') }])('rejects changed payment terms %o', async (change) => {
    const { server, hash } = payment(change);
    await expect(verifyGiftPayment(server, batch(hash))).rejects.toMatchObject({ status: 422 });
  });
  it.each(['NOT_FOUND', 'PENDING', 'FAILED'])('never confirms a %s transaction', async (status) => {
    await expect(confirmedCall({ getTransaction: async () => ({ status }) }, 'a'.repeat(64), {}))
      .rejects.toMatchObject({ status: status === 'FAILED' ? 422 : 409 });
  });
  it('rejects evidence returned for a different hash or token', async () => {
    const { server } = payment();
    await expect(verifyGiftPayment(server, batch('f'.repeat(64)))).rejects.toMatchObject({ status: 422 });
    const other = payment({ contract: StrKey.encodeContract(Buffer.alloc(32, 2)) });
    await expect(verifyGiftPayment(other.server, batch(other.hash))).rejects.toMatchObject({ status: 422 });
  });
});
