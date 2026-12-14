/**
 * Pure fee arithmetic — no wallet, no network. Kept free of imports so both
 * the payment executor (fees.ts) and the independent member verification
 * (spark.ts amountCheck) can share exactly one formula.
 *
 * Semantics: the protocol fee is DEDUCTED FROM the approved amount, not
 * charged on top. The recipient receives the payment net of the fee, and the
 * org wallet never debits more than the amount the council approved — a
 * wallet holding exactly the approved amount can always execute.
 */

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

/** What the recipient receives: the approved amount less the fee. */
export function netOfFeeSats(amountSats: number): number {
  return Math.max(0, amountSats - platformFeeSats(amountSats));
}

export function netOfFeeUsdb(amountUsd: number): number {
  return Math.max(0, amountUsd - platformFeeUsdb(amountUsd));
}

/** A BOLT-11 invoice commits to its own amount and cannot be short-paid —
 *  the fee cannot be deducted from it. Every other rail (Lightning address,
 *  Spark address, on-chain, USDB) accepts the net amount. */
export function feeCommittedByInvoice(recipient: string): boolean {
  return recipient.startsWith("ln");
}
