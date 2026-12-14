import type { BreezSdk } from "@breeztech/breez-sdk-spark/web";
import type { PaymentMethod } from "./org";
import { payOrgLightningInvoice, sendSatsToSparkAddress, sendUsdb, withdrawOnchain } from "./spark.ts";
import {
  platformFeeSats,
  platformFeeUsdb,
} from "./fees-math.ts";

// The fee arithmetic lives in fees-math.ts (shared with member-side
// verification); re-exported here so callers keep one import path.
export {
  PLATFORM_FEE_RATE,
  PLATFORM_FEE_TIER_THRESHOLD_SATS,
  PLATFORM_FEE_TIER_RATE,
  PLATFORM_FEE_CAP_SATS,
  PLATFORM_FEE_CAP_USDB,
  PLATFORM_FEE_TIER_USD,
  platformFeeSats,
  platformFeeUsdb,
  netOfFeeSats,
  netOfFeeUsdb,
  feeCommittedByInvoice,
} from "./fees-math.ts";

/** The fee destination comes from the platform deployment, never from org settings. */
export function platformFeeAddress(): string | null {
  return import.meta.env.VITE_PLATFORM_FEE_ADDRESS?.trim() || null;
}

export function platformFeeDisplay(
  method: PaymentMethod | null,
  amountSats?: number | null,
  amountUsd?: number | null,
): string | null {
  if (!platformFeeAddress()) return null;
  if (method === "usdb") {
    return amountUsd != null ? `incl. ${platformFeeUsdb(amountUsd).toFixed(2)} USDB fee` : null;
  }
  return amountSats != null
    ? `incl. ${platformFeeSats(amountSats).toLocaleString("en-US")} sats fee`
    : null;
}

/**
 * Charge the platform fee from the same shared org wallet that made the
 * payment. A USDB fee needs a Spark destination; sats fees accept a Spark
 * address (Spark→Spark transfer), an on-chain address, or a Lightning
 * invoice/address.
 */
export async function payPlatformFee(
  wallet: BreezSdk,
  method: PaymentMethod,
  amountSats?: number | null,
  amountUsd?: number | null,
): Promise<string | null> {
  const address = platformFeeAddress();
  if (!address) return null;

  if (method === "usdb") {
    if (!address.startsWith("sp") || amountUsd == null) {
      throw new Error("USDB payments need a Spark platform fee address");
    }
    return sendUsdb(wallet, address, platformFeeUsdb(amountUsd));
  }

  if (amountSats == null) throw new Error("Fee amount could not be determined");
  const feeSats = platformFeeSats(amountSats);
  if (address.startsWith("bc1")) {
    return withdrawOnchain(wallet, address, feeSats);
  }
  // A Spark address receives the sats fee as a Spark→Spark transfer — cheap
  // enough for the small day-to-day 1% fees that an L1 withdrawal would eat
  // in miner fees. USDB fees use the same destination via sendUsdb.
  if (address.startsWith("sp1")) {
    return sendSatsToSparkAddress(wallet, address, feeSats);
  }
  // A BOLT-11 invoice commits to its own amount; a Lightning address needs
  // the computed fee passed in.
  const result = await payOrgLightningInvoice(
    wallet,
    address,
    undefined,
    address.startsWith("ln") ? undefined : feeSats,
  );
  return result.id;
}
