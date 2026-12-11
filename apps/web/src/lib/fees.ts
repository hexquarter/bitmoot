import type { BreezSdk } from "@breeztech/breez-sdk-spark/web";
import type { PaymentMethod } from "./org";
import { payOrgLightningInvoice, sendSatsToSparkAddress, sendUsdb, withdrawOnchain } from "./spark.ts";

/** Platform fee charged on every approved payment, tiered like an exchange:
 *  1% on payments under a bitcoin — the day-to-day line — dropping to 0.3%
 *  (the standard DEX taker fee) on a bitcoin and up, and hard-capped so a
 *  vault-scale movement is never tolled. Not configurable by orgs. */
export const PLATFORM_FEE_RATE = 0.01;
/** Payments at or above ONE BITCOIN pay the DEX rate instead. */
export const PLATFORM_FEE_TIER_THRESHOLD_SATS = 100_000_000;
export const PLATFORM_FEE_TIER_RATE = 0.003;
/** Upper bound of the protocol fee on one payment (0.01 BTC ≈ $500 at
 *  ~$50k/BTC). A 100 BTC sweep exits for 0.01 BTC, not 0.3 BTC. */
export const PLATFORM_FEE_CAP_SATS = 1_000_000;
/** USDB equivalent of the cap; the tier threshold mirrors it in dollars. */
export const PLATFORM_FEE_CAP_USDB = 500;
export const PLATFORM_FEE_TIER_USD = 50_000;

/** The fee destination comes from the platform deployment, never from org settings. */
export function platformFeeAddress(): string | null {
  return import.meta.env.VITE_PLATFORM_FEE_ADDRESS?.trim() || null;
}

export function platformFeeSats(amountSats: number): number {
  const rate =
    amountSats >= PLATFORM_FEE_TIER_THRESHOLD_SATS ? PLATFORM_FEE_TIER_RATE : PLATFORM_FEE_RATE;
  return Math.min(
    PLATFORM_FEE_CAP_SATS,
    Math.max(1, Math.round(amountSats * rate)),
  );
}

export function platformFeeUsdb(amountUsd: number): number {
  const rate = amountUsd >= PLATFORM_FEE_TIER_USD ? PLATFORM_FEE_TIER_RATE : PLATFORM_FEE_RATE;
  return Math.min(
    PLATFORM_FEE_CAP_USDB,
    Math.max(0.01, Math.round(amountUsd * rate * 100) / 100),
  );
}

export function platformFeeDisplay(
  method: PaymentMethod | null,
  amountSats?: number | null,
  amountUsd?: number | null,
): string | null {
  if (!platformFeeAddress()) return null;
  if (method === "usdb") {
    return amountUsd != null ? `${platformFeeUsdb(amountUsd).toFixed(2)} USDB fee` : null;
  }
  return amountSats != null ? `${platformFeeSats(amountSats).toLocaleString("en-US")} sats fee` : null;
}

/**
 * Charge the platform fee from the same shared org wallet that made the
 * payment. A USDB fee needs a Spark destination; sats fees accept a Spark
 * address (Spark→Spark transfer), an on-chain address, or a Lightning
 * invoice/address.
 */export async function payPlatformFee(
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
