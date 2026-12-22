import { FeeBumpTransaction, StrKey, TransactionBuilder, rpc, scValToNative } from "@stellar/stellar-sdk";
import type { WalletAdapter } from "./wallet-adapters";

export type PreparedCall = { transaction_xdr: string; network_passphrase: string };
export type ExpectedCall = { wallet: string; contract: string; fn: string; args: string[]; memo: string };
const member = (object: unknown, key: string): unknown => {
  const value = object && typeof object === "object" ? (object as Record<string, unknown>)[key] : undefined;
  return typeof value === "function" ? value.call(object) : value;
};
export function checkPreparedCall(prepared: PreparedCall, expected: ExpectedCall): void {
  const tx = TransactionBuilder.fromXDR(prepared.transaction_xdr, prepared.network_passphrase);
  if (tx instanceof FeeBumpTransaction || tx.source !== expected.wallet || tx.operations.length !== 1)
    throw new Error("Unexpected transaction source or operations.");
  const op = tx.operations[0];
  const call = op.type === "invokeHostFunction" ? member(member(op, "func"), "invokeContract") : undefined;
  if (!call || (op.source && op.source !== expected.wallet)) throw new Error("Unexpected contract invocation.");
  const address = member(call, "contractAddress");
  const contractId = member(address, "contractId");
  const contract = typeof address === "string" ? address
    : StrKey.encodeContract((member(contractId, "value") || contractId) as Parameters<typeof StrKey.encodeContract>[0]);
  if (contract !== expected.contract || String(member(call, "functionName")) !== expected.fn || tx.memo.type !== "hash"
    || Array.from(tx.memo.value as Uint8Array).map((v) => v.toString(16).padStart(2, "0")).join("") !== expected.memo)
    throw new Error("The transaction does not match the displayed request.");
  const rawArgs = member(call, "args") as Parameters<typeof scValToNative>[0][];
  const args = rawArgs.map((arg) => String(scValToNative(arg)));
  if (args.length !== expected.args.length || expected.args.some((value, i) => value !== "*" && value !== args[i]))
    throw new Error("The transaction arguments do not match the displayed terms.");
  if (expected.fn === "approve" && (!/^[0-9]+$/.test(args[3]) || Number(args[3]) <= 0))
    throw new Error("Invalid allowance expiration.");
}

export async function signAndSubmit(adapter: WalletAdapter, prepared: PreparedCall, expected: ExpectedCall): Promise<string> {
  checkPreparedCall(prepared, expected);
  const signed = await adapter.signTransaction(prepared.transaction_xdr, { address: expected.wallet, networkPassphrase: prepared.network_passphrase });
  const original = TransactionBuilder.fromXDR(prepared.transaction_xdr, prepared.network_passphrase);
  const transaction = TransactionBuilder.fromXDR(signed, prepared.network_passphrase);
  if (Array.from(original.hash()).join() !== Array.from(transaction.hash()).join())
    throw new Error("The wallet changed the transaction.");
  const server = new rpc.Server(process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org");
  const sent = await server.sendTransaction(transaction);
  if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") throw new Error("The network did not accept the transaction. Please retry.");
  // Returning a hash is not confirmation. The backend verifies SUCCESS and the exact invocation.
  return sent.hash;
}

export async function waitForConfirmation(hash: string): Promise<void> {
  const server = new rpc.Server(process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org");
  for (let attempt = 0; attempt < 30; attempt++) {
    const transaction = await server.getTransaction(hash);
    if (transaction.status === "SUCCESS") return;
    if (transaction.status === "FAILED") throw Object.assign(new Error("The transaction failed on-chain. You can retry signing."), { transactionFailed: true });
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("The transaction is still pending. Retry confirmation with the saved transaction hash.");
}

export async function signWalletChallenge(adapter: WalletAdapter, wallet: string, challenge: { transaction: string; network_passphrase: string }): Promise<string> {
  const tx = TransactionBuilder.fromXDR(challenge.transaction, challenge.network_passphrase);
  if (tx instanceof FeeBumpTransaction || tx.source !== wallet || tx.sequence !== "0"
    || tx.operations.length !== 1 || tx.operations[0].type !== "manageData"
    || !tx.operations[0].name.startsWith("orbit subscribe gift:"))
    throw new Error("Unexpected wallet ownership challenge.");
  return adapter.signTransaction(challenge.transaction, { address: wallet, networkPassphrase: challenge.network_passphrase });
}
