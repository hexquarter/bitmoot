import { secp256k1 } from "@noble/curves/secp256k1";
import { bytesToNumberBE, hexToBytes, numberToBytesBE } from "@noble/curves/utils";
import { mod } from "@noble/curves/abstract/modular";
import { equalBytes } from "@noble/curves/utils";

/**
 * Shamir t-of-N secret sharing of the wallet seed with Feldman VSS
 * commitments, plus the resharing math behind member rotation.
 *
 * The 64-byte seed is carried as two secp256k1 scalars (its two halves,
 * canonically reduced). Two polynomials of degree t-1 share them; a member's
 * share is `{ index, v1, v2 }` where v_k = f_k(index). Any t shares
 * reconstruct the seed by Lagrange interpolation at 0; fewer reveal nothing.
 *
 * Every polynomial can carry a public Feldman commitment vector
 * `[g^a0, g^a1, …]`, which makes shares verifiable: a member (or the
 * coordinator) checks `g^{share} = Π commitments_k^{index^k}` before using a
 * contribution. Stale shares from an earlier generation fail this check —
 * that is what locks a departed member out after rotation.
 */

export const CURVE_N = secp256k1.CURVE.n;

export function scalarFromBytes(bytes: Uint8Array): bigint {
  return mod(bytesToNumberBE(bytes), CURVE_N);
}

export function scalarToBytes(value: bigint): Uint8Array {
  return numberToBytesBE(mod(value, CURVE_N), 32);
}

export function pointFromScalar(scalar: Uint8Array | bigint): Uint8Array {
  return secp256k1.getPublicKey(typeof scalar === "bigint" ? scalarToBytes(scalar) : scalar, true);
}

/** Evaluates polynomial coefficients (a0 + a1·x + …) at x mod n. */
export function polyEval(coeffs: bigint[], x: bigint): bigint {
  let acc = 0n;
  for (let i = coeffs.length - 1; i >= 0; i--) {
    acc = mod(acc * x + coeffs[i], CURVE_N);
  }
  return acc;
}

/** Lagrange coefficients: λ_i for each x, interpolating at `at`. */
export function lagrangeCoefficients(at: bigint, xs: bigint[]): bigint[] {
  return xs.map((_, i) => {
    let result = 1n;
    for (let j = 0; j < xs.length; j++) {
      if (i === j) continue;
      result = mod(result * mod((at - xs[j] + CURVE_N) % CURVE_N, CURVE_N), CURVE_N);
      result = mod(result * modInverse(mod(xs[i] - xs[j] + CURVE_N, CURVE_N)), CURVE_N);
    }
    return result;
  });
}

function modInverse(a: bigint): bigint {
  let lm = 1n, hm = 0n;
  let low = mod(a, CURVE_N), high = CURVE_N;
  while (low > 1n) {
    const r = high / low;
    const nm = hm - lm * r;
    const nw = high - low * r;
    hm = lm; lm = nm;
    high = low; low = nw;
  }
  return mod(lm, CURVE_N);
}

// ─── shares ────────────────────────────────────────────────────────────────

/** One member's share of both seed halves. */
export interface SeedShare {
  /** Non-zero share index (x coordinate). */
  index: number;
  v1: Uint8Array; // 32 bytes
  v2: Uint8Array; // 32 bytes
}

/** Splits a canonical 64-byte seed into N Shamir shares with threshold t. */
export function shamirSplit(
  seed: Uint8Array,
  threshold: number,
  indices: number[],
): SeedShare[] {
  if (seed.length !== 64) throw new Error("The wallet seed must be 64 bytes");
  if (threshold < 1 || threshold > indices.length) {
    throw new Error("Threshold must be between 1 and the member count");
  }
  const s1 = scalarFromBytes(seed.slice(0, 32));
  const s2 = scalarFromBytes(seed.slice(32, 64));
  const p1 = randomPoly(threshold, s1);
  const p2 = randomPoly(threshold, s2);
  return indices.map((index) => {
    if (!Number.isInteger(index) || index < 1 || index > 0x7fffffff) {
      throw new Error(`Bad share index ${index}`);
    }
    const x = BigInt(index);
    return { index, v1: scalarToBytes(polyEval(p1, x)), v2: scalarToBytes(polyEval(p2, x)) };
  });
}

function randomPoly(degree: number, constant: bigint): bigint[] {
  const coeffs: bigint[] = [constant];
  for (let i = 1; i < degree; i++) {
    coeffs.push(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32))));
  }
  return coeffs;
}

/** Reconstructs the seed from t valid shares (Lagrange at 0). */
export function shamirCombine(shares: SeedShare[]): Uint8Array {
  if (shares.length < 1) throw new Error("No shares to combine");
  const xs = shares.map((s) => BigInt(s.index));
  if (new Set(xs).size !== xs.length) throw new Error("Duplicate share indices");
  const lambdas = lagrangeCoefficients(0n, xs);
  let s1 = 0n;
  let s2 = 0n;
  for (let i = 0; i < shares.length; i++) {
    s1 = mod(s1 + mod(scalarFromBytes(shares[i].v1) * lambdas[i], CURVE_N), CURVE_N);
    s2 = mod(s2 + mod(scalarFromBytes(shares[i].v2) * lambdas[i], CURVE_N), CURVE_N);
  }
  const out = new Uint8Array(64);
  out.set(scalarToBytes(s1), 0);
  out.set(scalarToBytes(s2), 32);
  return out;
}

/** Canonical 64-byte seed for a raw BIP39 seed: halves reduced to scalars. */
export function canonicalSeed(seed: Uint8Array): Uint8Array {
  if (seed.length !== 64) throw new Error("The wallet seed must be 64 bytes");
  const out = new Uint8Array(64);
  out.set(scalarToBytes(scalarFromBytes(seed.slice(0, 32))), 0);
  out.set(scalarToBytes(scalarFromBytes(seed.slice(32, 64))), 32);
  return out;
}

// ─── Feldman commitments ───────────────────────────────────────────────────

/** Commitment vector for one polynomial: [g^{a0}, g^{a1}, …] compressed. */
export type PolyCommitment = Uint8Array[];

export interface CouncilCommitments {
  c1: PolyCommitment;
  c2: PolyCommitment;
}

export function commitPoly(coeffs: bigint[]): PolyCommitment {
  return coeffs.map((c) => pointFromScalar(c));
}

/**
 * Splits and commits in one step, so the commitments published to the
 * council provably describe the shares that were dealt.
 */
export function splitWithCommitments(
  seed: Uint8Array,
  threshold: number,
  indices: number[],
): { shares: SeedShare[]; commitments: CouncilCommitments } {
  if (seed.length !== 64) throw new Error("The wallet seed must be 64 bytes");
  const s1 = scalarFromBytes(seed.slice(0, 32));
  const s2 = scalarFromBytes(seed.slice(32, 64));
  const p1 = randomPoly(threshold, s1);
  const p2 = randomPoly(threshold, s2);
  const shares = indices.map((index) => {
    const x = BigInt(index);
    return { index, v1: scalarToBytes(polyEval(p1, x)), v2: scalarToBytes(polyEval(p2, x)) };
  });
  return {
    shares,
    commitments: { c1: commitPoly(p1), c2: commitPoly(p2) },
  };
}

/** Verifies one share against a commitment vector (Feldman). */
export function verifyShare(share: SeedShare, commitments: CouncilCommitments): boolean {
  return (
    verifyHalf(share.v1, share.index, commitments.c1) &&
    verifyHalf(share.v2, share.index, commitments.c2)
  );
}

function verifyHalf(v: Uint8Array, index: number, commitment: PolyCommitment): boolean {
  const x = BigInt(index);
  let acc = secp256k1.ProjectivePoint.ZERO;
  for (let k = 0; k < commitment.length; k++) {
    const point = secp256k1.ProjectivePoint.fromHex(hexToBytes(toHex(commitment[k])));
    acc = acc.add(point.multiply(mod(x ** BigInt(k), CURVE_N)));
  }
  // The share is a scalar: verify g^{share} against the committed polynomial.
  return equalBytes(acc.toRawBytes(true), pointFromScalar(v));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ─── resharing (member rotation) ───────────────────────────────────────────

/**
 * One contributor's resharing package for a rotation. The contributor holds
 * share `{index, v1, v2}` of the CURRENT generation; they share
 * `λ_i · v_k` (the Lagrange weight of their index over the contributor set)
 * with a fresh polynomial of the NEW threshold, and publish commitments so
 * every delivery can be verified.
 */
export interface ResharePackage {
  fromIndex: number;
  /** New-threshold polynomial per half. */
  p1: bigint[];
  p2: bigint[];
  commitments: CouncilCommitments;
}

/**
 * Builds a contributor's resharing package. `contributorIndices` is the
 * announced contributor set — everyone must use the same set, since the
 * Lagrange weights depend on it.
 */
export function buildResharePackage(
  myShare: SeedShare,
  contributorIndices: number[],
  newThreshold: number,
): ResharePackage {
  const xs = contributorIndices.map((i) => BigInt(i));
  if (!xs.includes(BigInt(myShare.index))) {
    throw new Error("Contributor set does not include this member");
  }
  const lambda = lagrangeCoefficients(0n, xs)[xs.indexOf(BigInt(myShare.index))];
  const p1 = randomPoly(newThreshold, mod(scalarFromBytes(myShare.v1) * lambda, CURVE_N));
  const p2 = randomPoly(newThreshold, mod(scalarFromBytes(myShare.v2) * lambda, CURVE_N));
  return {
    fromIndex: myShare.index,
    p1,
    p2,
    commitments: { c1: commitPoly(p1), c2: commitPoly(p2) },
  };
}

/** A contributor's encrypted delivery to one new member: p_i(x_new). */
export interface ReshareDelivery {
  fromIndex: number;
  v1: Uint8Array;
  v2: Uint8Array;
}

export function deliveryFor(pkg: ResharePackage, newIndex: number): ReshareDelivery {
  const x = BigInt(newIndex);
  return {
    fromIndex: pkg.fromIndex,
    v1: scalarToBytes(polyEval(pkg.p1, x)),
    v2: scalarToBytes(polyEval(pkg.p2, x)),
  };
}

/** Sums EC points component-wise (hex in, hex out). */
export function sumCommitments(parts: CouncilCommitments[]): CouncilCommitments {
  if (!parts.length) throw new Error("No commitments to sum");
  const sumVec = (vectors: PolyCommitment[]): PolyCommitment => {
    const length = vectors[0].length;
    if (vectors.some((v) => v.length !== length)) {
      throw new Error("Commitment vectors have different degrees");
    }
    const out: PolyCommitment = [];
    for (let k = 0; k < length; k++) {
      let acc = secp256k1.ProjectivePoint.ZERO;
      for (const v of vectors) {
        acc = acc.add(secp256k1.ProjectivePoint.fromHex(hexToBytes(toHex(v[k]))));
      }
      out.push(acc.toRawBytes(true));
    }
    return out;
  };
  return {
    c1: sumVec(parts.map((p) => p.c1)),
    c2: sumVec(parts.map((p) => p.c2)),
  };
}

/** A new member's assembled share for the next generation. */
export function combineDeliveries(
  deliveries: ReshareDelivery[],
  newIndex: number,
  newThreshold: number,
  combinedCommitments: CouncilCommitments,
): SeedShare {
  if (deliveries.length < newThreshold) {
    throw new Error(`Need ${newThreshold} contributor deliveries, got ${deliveries.length}`);
  }
  if (new Set(deliveries.map((d) => d.fromIndex)).size !== deliveries.length) {
    throw new Error("Duplicate contributor deliveries");
  }
  const share: SeedShare = {
    index: newIndex,
    v1: scalarToBytes(deliveries.reduce((acc, d) => mod(acc + scalarFromBytes(d.v1), CURVE_N), 0n)),
    v2: scalarToBytes(deliveries.reduce((acc, d) => mod(acc + scalarFromBytes(d.v2), CURVE_N), 0n)),
  };
  if (!verifyShare(share, combinedCommitments)) {
    throw new Error("Assembled share fails verification against the new commitments");
  }
  return share;
}
