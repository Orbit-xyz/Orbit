import { Address, FeeBumpTransaction, TransactionBuilder, scValToNative } from "@stellar/stellar-sdk";

/** GET /price-reauthorizations/:token (#500) */
export type PriceChangeRequest = {
  status: "pending" | "authorized" | "expired" | "withdrawn" | "subscription_closed";
  subscription_id: string;
  customer_wallet_address: string | null;
  plan: { id: string | null; name: string | null; interval_seconds: number | null };
  merchant: { name: string | null; wallet_address: string | null };
  current_usdc_amount: string | null;
  new_usdc_amount: string | null;
  effective_date: string | null;
  expires_at: string | null;
  non_response_action: "keep_old_price" | "cancel";
  resolution: "kept_old_price" | "cancelled" | null;
  signing: { open: boolean; next_payment_due_at?: string | null; opens_by?: string; reason?: string } | null;
  network_passphrase: string;
};

export type PreparedTransaction = { purpose: "allowance" | "vault_terms"; transaction_xdr: string };

const USDC_DECIMALS = 7;

/** Raw token units → "12.5 USDC" */
export function formatUsdcUnits(units: string | number | null | undefined): string {
  if (units === null || units === undefined || units === "") return "—";
  const value = BigInt(String(units).split(".")[0]);
  const scale = 10n ** BigInt(USDC_DECIMALS);
  const fraction = (value % scale).toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "");
  return `${value / scale}${fraction ? `.${fraction}` : ""} USDC`;
}

type ContractCall = { functionName: { toString(): string }; args: Parameters<typeof scValToNative>[0][] };

function onlyCall(xdr: string, networkPassphrase: string) {
  const parsed = TransactionBuilder.fromXDR(xdr, networkPassphrase);
  if (parsed instanceof FeeBumpTransaction) throw new Error("Unexpected transaction shape.");
  const tx = parsed;
  if (tx.operations.length !== 1) throw new Error("Unexpected transaction shape.");
  const op = tx.operations[0] as unknown as { type: string; func?: { invokeContract?: ContractCall } };
  const call = op.type === "invokeHostFunction" ? op.func?.invokeContract : undefined;
  if (!call) throw new Error("Unexpected transaction shape.");
  return { source: tx.source, fn: call.functionName.toString(), args: call.args };
}

/**
 * Checks what the wallet is about to sign matches the page: an allowance for this
 * wallet, then update_vault_terms for this wallet and merchant at the shown price.
 */
export function checkPriceChangeTransactions(
  transactions: PreparedTransaction[],
  expected: { wallet: string; merchant: string; newAmount: string; networkPassphrase: string },
): void {
  if (transactions.length !== 2 || transactions[0].purpose !== "allowance" || transactions[1].purpose !== "vault_terms") {
    throw new Error("The approval transactions are not the expected ones.");
  }
  const allowance = onlyCall(transactions[0].transaction_xdr, expected.networkPassphrase);
  if (allowance.source !== expected.wallet || allowance.fn !== "approve"
    || Address.fromScVal(allowance.args[0]).toString() !== expected.wallet) {
    throw new Error("The allowance transaction does not match your wallet.");
  }
  const terms = onlyCall(transactions[1].transaction_xdr, expected.networkPassphrase);
  if (terms.source !== expected.wallet || terms.fn !== "update_vault_terms"
    || Address.fromScVal(terms.args[0]).toString() !== expected.wallet
    || Address.fromScVal(terms.args[1]).toString() !== expected.merchant
    || String(scValToNative(terms.args[2])) !== String(expected.newAmount)) {
    throw new Error("The new terms do not match the price shown on this page.");
  }
}
