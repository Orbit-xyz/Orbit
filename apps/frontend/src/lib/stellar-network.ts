import { Networks } from "@stellar/stellar-sdk";

const configuredNetwork = process.env.NEXT_PUBLIC_STELLAR_NETWORK?.trim().toUpperCase() || "TESTNET";

if (configuredNetwork !== "TESTNET" && configuredNetwork !== "PUBLIC") {
  throw new Error("NEXT_PUBLIC_STELLAR_NETWORK must be TESTNET or PUBLIC.");
}

export const STELLAR_NETWORK = configuredNetwork;
export const STELLAR_NETWORK_PASSPHRASE =
  STELLAR_NETWORK === "PUBLIC" ? Networks.PUBLIC : Networks.TESTNET;
export const HORIZON_URL =
  STELLAR_NETWORK === "PUBLIC"
    ? "https://horizon.stellar.org"
    : "https://horizon-testnet.stellar.org";
