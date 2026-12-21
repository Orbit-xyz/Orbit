import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Address, Contract, Keypair, Memo, Networks, StrKey, TransactionBuilder, nativeToScVal } from "@stellar/stellar-sdk";
import { checkPreparedCall } from "../src/lib/live-consent.ts";
const wallet = Keypair.random().publicKey();
const destination = Keypair.random().publicKey();
const token = StrKey.encodeContract(Buffer.alloc(32, 1));
const memo = "a".repeat(64);
function prepare(amount = 100n, contract = token) {
  const transaction = new TransactionBuilder(new Account(wallet, "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call("transfer", Address.fromString(wallet).toScVal(),
      Address.fromString(destination).toScVal(), nativeToScVal(amount, { type: "i128" })))
    .addMemo(Memo.hash(Buffer.from(memo, "hex"))).setTimeout(60).build();
  return { transaction_xdr: transaction.toXDR(), network_passphrase: Networks.TESTNET };
}
test("wallet signing validates the contract, amount, destination and request memo", () => {
  const expected = { wallet, contract: token, fn: "transfer", args: [wallet, destination, "100"], memo };
  assert.doesNotThrow(() => checkPreparedCall(prepare(), expected));
  assert.throws(() => checkPreparedCall(prepare(101n), expected));
  assert.throws(() => checkPreparedCall(prepare(100n, StrKey.encodeContract(Buffer.alloc(32, 2))), expected));
  assert.throws(() => checkPreparedCall(prepare(), { ...expected, args: [wallet, wallet, "100"] }));
  assert.throws(() => checkPreparedCall(prepare(), { ...expected, memo: "b".repeat(64) }));
});
