import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLATFORM_FEE_CAP_SATS,
  PLATFORM_FEE_CAP_USDB,
  PLATFORM_FEE_TIER_RATE,
  PLATFORM_FEE_TIER_THRESHOLD_SATS,
  PLATFORM_FEE_TIER_USD,
  feeCommittedByInvoice,
  netOfFeeSats,
  netOfFeeUsdb,
  platformFeeDisplay,
  platformFeeSats,
  platformFeeUsdb,
} from "./fees.ts";

/** One bitcoin, in sats. */
const BTC = 100_000_000;

describe("platformFeeSats — tier boundary", () => {
  it("charges the day-to-day 1% strictly below one bitcoin", () => {
    expect(platformFeeSats(BTC - 1_000_000)).toBe(990_000);
    expect(platformFeeSats(BTC / 2)).toBe(500_000);
    expect(platformFeeSats(BTC / 100)).toBe(10_000);
  });

  it("charges the 0.3% DEX rate at one bitcoin and above", () => {
    expect(platformFeeSats(BTC)).toBe(300_000);
    expect(platformFeeSats(BTC + 1)).toBe(300_000);
    expect(platformFeeSats(2 * BTC)).toBe(600_000);
  });

  it("drops at the tier line — moving a bitcoin costs less than moving just under one", () => {
    expect(platformFeeSats(BTC - 100)).toBe(999_999);
    expect(platformFeeSats(BTC)).toBe(300_000);
  });

  it("caps the 0.3% tier from ~3.34 bitcoin upward", () => {
    expect(platformFeeSats(3 * BTC)).toBe(900_000);
    expect(platformFeeSats(10 * BTC)).toBe(PLATFORM_FEE_CAP_SATS); // 0.3% would be 3M
  });

  it("rounds to the nearest sat", () => {
    expect(platformFeeSats(333)).toBe(3); // 3.33 → 3
    expect(platformFeeSats(334)).toBe(3); // 3.34 → 3
    expect(platformFeeSats(150)).toBe(2); // 1.5 rounds up
    expect(platformFeeSats(149)).toBe(1); // 1.49 rounds down
  });

  it("rounding can carry an amount just below the threshold onto the cap", () => {
    // 99,999,990 × 1% = 999,999.9 → rounds to 1,000,000, which is the cap.
    expect(platformFeeSats(BTC - 10)).toBe(PLATFORM_FEE_CAP_SATS);
    // One sat further down clears it.
    expect(platformFeeSats(BTC - 100)).toBe(999_999);
  });
});

describe("platformFeeSats — cap", () => {
  it("caps vault-scale movements at 1M sats", () => {
    expect(platformFeeSats(100 * BTC)).toBe(PLATFORM_FEE_CAP_SATS); // 0.3% would be 30M sats
    expect(platformFeeSats(1000 * BTC)).toBe(PLATFORM_FEE_CAP_SATS);
  });

  it("never returns more than the cap and never less than 1 sat", () => {
    expect(platformFeeSats(1)).toBe(1); // round(0.01) → 0, floor of 1 sat
    expect(platformFeeSats(0)).toBe(1);
    for (let sats = 0; sats <= 250 * BTC; sats += 123_457) {
      const fee = platformFeeSats(sats);
      expect(fee).toBeLessThanOrEqual(PLATFORM_FEE_CAP_SATS);
      expect(fee).toBeGreaterThanOrEqual(1);
    }
  });
});

describe("platformFeeUsdb — tier boundary", () => {
  it("charges 1% under $50,000", () => {
    expect(platformFeeUsdb(100)).toBe(1);
    expect(platformFeeUsdb(1_000)).toBe(10);
    expect(platformFeeUsdb(49_998)).toBeCloseTo(499.98, 10);
  });

  it("charges 0.3% at $50,000 and above", () => {
    expect(platformFeeUsdb(50_000)).toBe(150);
    expect(platformFeeUsdb(100_000)).toBe(300);
    expect(platformFeeUsdb(150_000)).toBe(450);
  });

  it("rounds to whole cents", () => {
    expect(platformFeeUsdb(12.5)).toBeCloseTo(0.13, 10); // 0.125 rounds up
    expect(platformFeeUsdb(12.34)).toBeCloseTo(0.12, 10);
    expect(platformFeeUsdb(0)).toBeCloseTo(0.01, 10); // floor of one cent
  });
});

describe("platformFeeUsdb — cap", () => {
  it("caps at 500 USDB", () => {
    expect(platformFeeUsdb(1_000_000)).toBe(PLATFORM_FEE_CAP_USDB); // 0.3% would be 3,000
    expect(platformFeeUsdb(10_000_000)).toBe(PLATFORM_FEE_CAP_USDB);
  });

  it("never returns more than the cap and never less than one cent", () => {
    for (let usd = 0; usd <= 1_500_000; usd += 1_237) {
      const fee = platformFeeUsdb(usd);
      expect(fee).toBeLessThanOrEqual(PLATFORM_FEE_CAP_USDB);
      expect(fee).toBeGreaterThanOrEqual(0.01);
    }
  });
});

describe("sats/USDB fee agreement", () => {
  it("the sats and USDB tier thresholds describe the same line", () => {
    // 1 BTC == PLATFORM_FEE_TIER_USD at the documented rate implies the
    // sats threshold is exactly one bitcoin and the USD tier is 50k.
    expect(PLATFORM_FEE_TIER_THRESHOLD_SATS).toBe(BTC);
    expect(PLATFORM_FEE_TIER_USD).toBe(50_000);
    expect(PLATFORM_FEE_TIER_RATE).toBe(0.003);
  });

  it("fees are monotonically non-decreasing within each tier", () => {
    let prevSats = 1;
    for (let sats = 1; sats < PLATFORM_FEE_TIER_THRESHOLD_SATS; sats += 157_079) {
      const fee = platformFeeSats(sats);
      expect(fee).toBeGreaterThanOrEqual(prevSats);
      prevSats = fee;
    }
    prevSats = platformFeeSats(PLATFORM_FEE_TIER_THRESHOLD_SATS);
    for (let sats = PLATFORM_FEE_TIER_THRESHOLD_SATS; sats <= 200 * BTC; sats += 314_159) {
      const fee = platformFeeSats(sats);
      expect(fee).toBeGreaterThanOrEqual(prevSats);
      prevSats = fee;
    }

    let prevUsd = 0;
    for (let usd = 1; usd < PLATFORM_FEE_TIER_USD; usd += 785) {
      const fee = platformFeeUsdb(usd);
      expect(fee).toBeGreaterThanOrEqual(prevUsd);
      prevUsd = fee;
    }
    prevUsd = platformFeeUsdb(PLATFORM_FEE_TIER_USD);
    for (let usd = PLATFORM_FEE_TIER_USD; usd <= 1_500_000; usd += 1_571) {
      const fee = platformFeeUsdb(usd);
      expect(fee).toBeGreaterThanOrEqual(prevUsd);
      prevUsd = fee;
    }
  });
});

describe("net-of-fee amounts", () => {
  it("recipient receives the approved amount minus the fee — the wallet never needs more than approved", () => {
    expect(netOfFeeSats(BTC / 100)).toBe(990_000); // 1% → recipient gets 990k of 1M
    expect(netOfFeeSats(BTC)).toBe(BTC - 300_000);
    expect(netOfFeeSats(100 * BTC)).toBe(100 * BTC - PLATFORM_FEE_CAP_SATS);
    expect(netOfFeeSats(1)).toBe(0); // fee floor eats a 1-sat payment
    expect(netOfFeeUsdb(100)).toBeCloseTo(99, 10);
    expect(netOfFeeUsdb(50_000)).toBeCloseTo(49_850, 10);
    expect(netOfFeeUsdb(1_000_000)).toBeCloseTo(999_500, 10); // cap
  });

  it("total debited (net + fee) equals the approved amount exactly", () => {
    for (let sats = 1; sats <= 250 * BTC; sats += 111_111) {
      expect(netOfFeeSats(sats) + platformFeeSats(sats)).toBe(sats);
    }
    for (let usd = 1; usd <= 1_500_000; usd += 997) {
      expect(netOfFeeUsdb(usd) + platformFeeUsdb(usd)).toBeCloseTo(usd, 6);
    }
  });

  it("a fixed BOLT-11 invoice cannot be short-paid; other rails can", () => {
    expect(feeCommittedByInvoice("lnbc1m…")).toBe(true);
    expect(feeCommittedByInvoice("lntb1m…")).toBe(true);
    expect(feeCommittedByInvoice("treasury@bitmoot.xyz")).toBe(false);
    expect(feeCommittedByInvoice("sp1abc")).toBe(false);
    expect(feeCommittedByInvoice("bc1abc")).toBe(false);
  });
});

describe("platformFeeDisplay", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is null when no platform fee address is configured", () => {
    vi.stubEnv("VITE_PLATFORM_FEE_ADDRESS", "");
    expect(platformFeeDisplay("lightning", 100, null)).toBeNull();
    expect(platformFeeDisplay(null, null, null)).toBeNull();
  });

  it("formats the sats fee exactly as computed, as included in the amount", () => {
    vi.stubEnv("VITE_PLATFORM_FEE_ADDRESS", "sp1test");
    expect(platformFeeDisplay("lightning", BTC + 3, null)).toBe("incl. 300,000 sats fee");
    expect(platformFeeDisplay("onchain", 100 * BTC, null)).toBe("incl. 1,000,000 sats fee");
    expect(platformFeeDisplay("lightning", null, null)).toBeNull();
  });

  it("formats the USDB fee to two decimals, as included in the amount", () => {
    vi.stubEnv("VITE_PLATFORM_FEE_ADDRESS", "sp1test");
    expect(platformFeeDisplay("usdb", null, 100)).toBe("incl. 1.00 USDB fee");
    expect(platformFeeDisplay("usdb", null, 100_000)).toBe("incl. 300.00 USDB fee");
    expect(platformFeeDisplay("usdb", null, null)).toBeNull();
  });
});
