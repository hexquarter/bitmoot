import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { secp256k1 } from "@noble/curves/secp256k1";
import { mod } from "@noble/curves/abstract/modular";
import { HDKey } from "@scure/bip32";
import {
  CURVE_N,
  lagrangeCoefficients,
  pointFromScalar,
  polyEval,
  scalarFromBytes,
  scalarToBytes,
} from "./shamir.ts";
import type { CouncilNetworkConfig } from "./keys.ts";

/**
 * Threshold-native BIP-32 derivation on Feldman-shared keys — the v2 council
 * wallet core.
 *
 * The v1 wallet derives every runtime key from the SEED with all-hardened
 * BIP-32 segments (Spark's `m/8797555'/{account}'/…'` tree), which forces the
 * seed to be reconstructed in every quorum round. v2 removes that:
 *
 *  1. At genesis (the only place a seed exists), the FIVE Spark purpose keys
 *     `m/8797555'/{account}'/{p}'` for p = 0..4 (identity, leaf signing,
 *     deposit, static deposit, HTLC preimage — exactly the paths the Spark
 *     SDK derives in `signer.ts`) are extracted and each is Shamir-shared
 *     M-of-N to the members with Feldman commitments. The seed is then
 *     never needed again.
 *  2. At runtime, any child of a purpose key is derived ADDITIVELY on the
 *     shares: BIP-32 non-hardened CKD is `child = parent + tweak`, where the
 *     tweak `IL = HMAC-SHA512(chainCode, parentPub ‖ index)[0..32]` is
 *     computable by ANYONE from public data (the parent pubkey is `C₀`, the
 *     first Feldman commitment). Each member computes their child share
 *     `vᵢ + tweak` locally — one HMAC and one scalar add, no round, no
 *     coordinator, no secret ever assembled.
 *
 * Because the Lagrange weights over exactly M contributors sum to 1, adding
 * the same public tweak to every share preserves the sharing: any M members
 * combine to the same child secret, and the child's commitment vector is
 * `[C₀ + tweak·G, C₁, …, C_{M-1}]` — verifiable, deterministic, and derived
 * locally by every member.
 *
 * DELIBERATE DEVIATION from Spark's default wallet: Spark derives leaf and
 * static-deposit keys as HARDENED children of the purpose keys
 * (`deriveChild(HARDENED_OFFSET + x)`), which cannot be done on shares
 * (the hardened tweak embeds the parent secret in the HMAC input). v2 derives
 * them as NON-hardened children. The Spark operators never re-derive keys —
 * they verify FROST signatures under announced keys — so this is
 * wire-compatible. The cost: leaf keys are no longer reproducible from the
 * raw seed, so exit is transfer-based (a governance act: sweep to a fresh
 * wallet or the L1 vault), never seed-restore. For a wallet that has no seed
 * phrase and whose recovery IS the M-of-N shares, that is the honest trade.
 */

// ─── single-scalar Feldman sharing ─────────────────────────────────────────

/** One member's share of a 32-byte key scalar. */
export interface ScalarShare {
  /** Non-zero share index (x coordinate). */
  index: number;
  /** The scalar share, 32 bytes. */
  v: Uint8Array;
}

/** Feldman commitment vector for one scalar-sharing polynomial. */
export interface ScalarCommitments {
  /** Compressed points: [0] = pubkey(secret), [1..] = polynomial coefficients. */
  c: Uint8Array[];
}

/** A shared key's public description, as published in the CouncilConfig. */
export interface SharedKey {
  commitments: ScalarCommitments;
  /** The key's public key (33-byte compressed) — equals commitments.c[0]. */
  pubkey: Uint8Array;
  /** The key's BIP-32 chain code (32 bytes). */
  chainCode: Uint8Array;
}

/** Splits one 32-byte scalar M-of-N with Feldman commitments. */
export function splitScalarWithCommitments(
  secret: Uint8Array,
  threshold: number,
  indices: number[],
): { shares: ScalarShare[]; commitments: ScalarCommitments } {
  if (secret.length !== 32) throw new Error("A shared key must be a 32-byte scalar");
  if (threshold < 1 || threshold > indices.length) {
    throw new Error("Threshold must be between 1 and the member count");
  }
  const a0 = scalarFromBytes(secret);
  const coeffs = [a0];
  for (let i = 1; i < threshold; i++) {
    coeffs.push(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32))));
  }
  const commitments: ScalarCommitments = {
    c: coeffs.map((c) => pointFromScalar(scalarToBytes(c))),
  };
  const shares = indices.map((index) => {
    if (!Number.isInteger(index) || index < 1 || index > 0x7fffffff) {
      throw new Error(`Bad share index ${index}`);
    }
    return { index, v: scalarToBytes(polyEval(coeffs, BigInt(index))) };
  });
  return { shares, commitments };
}

/** Verifies a scalar share against its commitment vector (Feldman). */
export function verifyScalarShare(share: ScalarShare, commitments: ScalarCommitments): boolean {
  let acc = secp256k1.ProjectivePoint.ZERO;
  for (let k = 0; k < commitments.c.length; k++) {
    const point = secp256k1.ProjectivePoint.fromHex(bytesToHex(commitments.c[k]));
    acc = acc.add(point.multiply(mod(BigInt(share.index) ** BigInt(k), CURVE_N)));
  }
  return equalBytes(acc.toRawBytes(true), pointFromScalar(share.v));
}

/** A participant's public SHARE key: Pᵢ = Π Cₖ^{iᵏ} (computable by anyone). */
export function scalarParticipantPubkey(commitments: ScalarCommitments, index: number): Uint8Array {
  let acc = secp256k1.ProjectivePoint.ZERO;
  for (let k = 0; k < commitments.c.length; k++) {
    const point = secp256k1.ProjectivePoint.fromHex(bytesToHex(commitments.c[k]));
    acc = acc.add(point.multiply(mod(BigInt(index) ** BigInt(k), CURVE_N)));
  }
  return acc.toRawBytes(true);
}

/** Reconstructs a 32-byte secret from M shares (Lagrange at 0). */
export function combineScalarShares(shares: ScalarShare[]): Uint8Array {
  if (!shares.length) throw new Error("No shares to combine");
  const xs = shares.map((s) => BigInt(s.index));
  if (new Set(xs).size !== xs.length) throw new Error("Duplicate share indices");
  const lambdas = lagrangeCoefficients(0n, xs);
  let acc = 0n;
  for (let i = 0; i < shares.length; i++) {
    acc = mod(acc + mod(scalarFromBytes(shares[i].v) * lambdas[i], CURVE_N), CURVE_N);
  }
  if (acc === 0n) throw new Error("Combined key is zero — refusing");
  return scalarToBytes(acc);
}

// ─── additive (non-hardened) child derivation on shares ────────────────────

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function ser32(index: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, index, false);
  return out;
}

/**
 * The BIP-32 non-hardened tweak of a parent key whose public data is known:
 * `I = HMAC-SHA512(chainCode, parentPub ‖ ser32(index))`, tweak = I[0..32],
 * child chain code = I[32..64]. When the tweak parses to ≥ n (@scure/bip32
 * retries), the effective index advances — deterministically, on every
 * member's device, because the tweak is public. Returns the tweak and the
 * child chain code.
 */
export function publicChildTweak(
  parentPubkey: Uint8Array,
  parentChainCode: Uint8Array,
  index: number,
): { tweak: Uint8Array; chainCode: Uint8Array; effectiveIndex: number } {
  if (!Number.isSafeInteger(index) || index < 0 || index >= 0x80000000) {
    throw new Error(`Non-hardened child index out of range: ${index}`);
  }
  let effectiveIndex = index;
  for (;;) {
    const I = hmac(sha512, parentChainCode, concat(parentPubkey, ser32(effectiveIndex)));
    const tweakValue = scalarFromBytes(I.slice(0, 32));
    if (tweakValue < CURVE_N) {
      return { tweak: I.slice(0, 32), chainCode: I.slice(32), effectiveIndex };
    }
    if (effectiveIndex >= 0x7fffffff) {
      throw new Error("Non-hardened derivation exhausted the index space");
    }
    effectiveIndex += 1;
  }
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** The child's commitment vector: `[C₀ + tweak·G, C₁, …]` — degree unchanged. */
export function tweakCommitments(parent: ScalarCommitments, tweak: Uint8Array): ScalarCommitments {
  const tweakPoint = secp256k1.ProjectivePoint.fromHex(bytesToHex(pointFromScalar(tweak)));
  const c = parent.c.map((commitment, k) => {
    const point = secp256k1.ProjectivePoint.fromHex(bytesToHex(commitment));
    return k === 0 ? point.add(tweakPoint).toRawBytes(true) : point.toRawBytes(true);
  });
  return { c };
}

/**
 * The child's public key — pure public math, no share needed: the parent
 * pubkey is the first Feldman commitment, and the tweak is publicly
 * computable. This is what lets a v2 signer answer public-key queries with
 * ZERO rounds.
 */
export function sharedChildPubkey(
  parent: SharedKey,
  index: number,
): { pubkey: Uint8Array; chainCode: Uint8Array; effectiveIndex: number } {
  const { tweak, chainCode, effectiveIndex } = publicChildTweak(parent.pubkey, parent.chainCode, index);
  const base = secp256k1.ProjectivePoint.fromHex(bytesToHex(parent.pubkey));
  const offset = secp256k1.ProjectivePoint.fromHex(bytesToHex(pointFromScalar(tweak)));
  return { pubkey: base.add(offset).toRawBytes(true), chainCode, effectiveIndex };
}

/**
 * Derives one member's share of a non-hardened child key, locally:
 * no transport, no round, no coordinator, no secret assembled anywhere.
 * The member's own parent share must already verify against the parent
 * commitments (checked defensively here).
 */
export function deriveSharedChild(
  ownShare: ScalarShare,
  parent: SharedKey,
  index: number,
): { share: ScalarShare; key: SharedKey; effectiveIndex: number } {
  if (!verifyScalarShare(ownShare, parent.commitments)) {
    throw new Error("Parent share fails verification against the parent commitments");
  }
  const { tweak, chainCode, effectiveIndex } = publicChildTweak(parent.pubkey, parent.chainCode, index);
  const childV = mod(scalarFromBytes(ownShare.v) + scalarFromBytes(tweak), CURVE_N);
  return {
    share: { index: ownShare.index, v: scalarToBytes(childV) },
    key: {
      commitments: tweakCommitments(parent.commitments, tweak),
      pubkey: pointAdd(parent.pubkey, tweak),
      chainCode,
    },
    effectiveIndex,
  };
}

function pointAdd(pubkey: Uint8Array, tweak: Uint8Array): Uint8Array {
  const base = secp256k1.ProjectivePoint.fromHex(bytesToHex(pubkey));
  const offset = secp256k1.ProjectivePoint.fromHex(bytesToHex(pointFromScalar(tweak)));
  return base.add(offset).toRawBytes(true);
}

// ─── genesis: extracting the Spark purpose keys (the last seed use) ────────

/** One Spark purpose key, extracted at genesis from the seed. */
export interface PurposeKeyMaterial {
  purpose: number;
  secret: Uint8Array;
  chainCode: Uint8Array;
  pubkey: Uint8Array;
}

/** Every purpose key the Spark SDK derives (see spark-sdk signer.ts). */
export const PURPOSE_KEYS = [0, 1, 2, 3, 4] as const;

/**
 * Derives the Spark purpose keys `m/8797555'/{account}'/{p}'` (p = 0..4,
 * all hardened — exactly the SDK's `deriveKeysFromSeed` paths). Runs ONCE
 * at genesis, on the seed, and never again.
 */
export function derivePurposeKeysFromSeed(
  seed: Uint8Array,
  config: CouncilNetworkConfig,
): Map<number, PurposeKeyMaterial> {
  const hd = HDKey.fromMasterSeed(seed);
  const out = new Map<number, PurposeKeyMaterial>();
  for (const purpose of PURPOSE_KEYS) {
    const child = hd.derive(`m/8797555'/${config.accountNumber}'/${purpose}'`);
    if (!child.privateKey || !child.chainCode) {
      throw new Error(`Purpose ${purpose} derivation failed`);
    }
    out.set(purpose, {
      purpose,
      secret: child.privateKey,
      chainCode: child.chainCode,
      pubkey: pubkeyOf(child.privateKey),
    });
  }
  return out;
}

function pubkeyOf(secret: Uint8Array): Uint8Array {
  return secp256k1.getPublicKey(secret, true);
}

export interface DealtPurpose {
  shares: ScalarShare[];
  commitments: ScalarCommitments;
  pubkey: Uint8Array;
  chainCode: Uint8Array;
}

/**
 * Genesis dealing: extracts the purpose keys from the seed (transiently)
 * and Shamir-shares each one M-of-N to the members. The returned material
 * goes into the CouncilConfig (`purposes`); the secrets are dropped —
 * from here on, the wallet exists only as M members' shares.
 */
export function dealPurposeKeys(
  seed: Uint8Array,
  config: CouncilNetworkConfig,
  threshold: number,
  indices: number[],
): Map<number, DealtPurpose> {
  const materials = derivePurposeKeysFromSeed(seed, config);
  const out = new Map<number, DealtPurpose>();
  for (const [purpose, material] of materials) {
    const { shares, commitments } = splitScalarWithCommitments(material.secret, threshold, indices);
    out.set(purpose, {
      shares,
      commitments,
      pubkey: material.pubkey,
      chainCode: material.chainCode,
    });
  }
  return out;
}

// ─── rotation: resharing a single-scalar key ────────────────────────────────

/** One contributor's resharing package for one shared scalar key. */
export interface ScalarResharePackage {
  fromIndex: number;
  /** New-threshold polynomial. */
  poly: bigint[];
  commitments: ScalarCommitments;
}

/**
 * A contributor shares `λᵢ · v` (their Lagrange weight over the contributor
 * set) with a fresh polynomial of the new threshold — the seed/key is never
 * reconstructed during the ceremony.
 */
export function buildScalarResharePackage(
  myShare: ScalarShare,
  contributorIndices: number[],
  newThreshold: number,
): ScalarResharePackage {
  const xs = contributorIndices.map((i) => BigInt(i));
  if (!xs.includes(BigInt(myShare.index))) {
    throw new Error("Contributor set does not include this member");
  }
  const lambda = lagrangeCoefficients(0n, xs)[xs.indexOf(BigInt(myShare.index))];
  const poly = [mod(scalarFromBytes(myShare.v) * lambda, CURVE_N)];
  for (let i = 1; i < newThreshold; i++) {
    poly.push(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32))));
  }
  return {
    fromIndex: myShare.index,
    poly,
    commitments: { c: poly.map((c) => pointFromScalar(scalarToBytes(c))) },
  };
}

/** A contributor's encrypted delivery to one new member: p_i(x_new). */
export interface ScalarDelivery {
  fromIndex: number;
  v: Uint8Array;
}

export function scalarDeliveryFor(pkg: ScalarResharePackage, newIndex: number): ScalarDelivery {
  return {
    fromIndex: pkg.fromIndex,
    v: scalarToBytes(polyEval(pkg.poly, BigInt(newIndex))),
  };
}

/** Sums EC points component-wise — the next generation's commitments. */
export function sumScalarCommitments(parts: ScalarCommitments[]): ScalarCommitments {
  if (!parts.length) throw new Error("No commitments to sum");
  const length = parts[0].c.length;
  if (parts.some((p) => p.c.length !== length)) {
    throw new Error("Commitment vectors have different degrees");
  }
  const c = Array.from({ length }, (_, k) => {
    let acc = secp256k1.ProjectivePoint.ZERO;
    for (const part of parts) {
      acc = acc.add(secp256k1.ProjectivePoint.fromHex(bytesToHex(part.c[k])));
    }
    return acc.toRawBytes(true);
  });
  return { c };
}

/** A new member's assembled share for the next generation. */
export function combineScalarDeliveries(
  deliveries: ScalarDelivery[],
  newIndex: number,
  newThreshold: number,
  combined: ScalarCommitments,
): ScalarShare {
  if (deliveries.length < newThreshold) {
    throw new Error(`Need ${newThreshold} contributor deliveries, got ${deliveries.length}`);
  }
  if (new Set(deliveries.map((d) => d.fromIndex)).size !== deliveries.length) {
    throw new Error("Duplicate contributor deliveries");
  }
  const share: ScalarShare = {
    index: newIndex,
    v: scalarToBytes(
      mod(
        deliveries.reduce((acc, d) => mod(acc + scalarFromBytes(d.v), CURVE_N), 0n),
        CURVE_N,
      ),
    ),
  };
  if (!verifyScalarShare(share, combined)) {
    throw new Error("Assembled share fails verification against the new commitments");
  }
  return share;
}
