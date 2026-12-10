import { schnorr, secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/curves/utils";
import {
  CURVE_N,
  lagrangeCoefficients,
  pointFromScalar,
  scalarFromBytes,
  scalarToBytes,
} from "./shamir.ts";

/**
 * Threshold Schnorr over the wallet identity key's Shamir shares.
 *
 * This is what makes USDB (token) movements M-of-N: token transactions are
 * BIP-340 Schnorr signatures of the identity key, and the identity secret is
 * Shamir-shared across the council exactly like the seed. A signature needs
 * M members' partial signatures — each computed on the member's device under
 * its own governance policy — and no member ever reconstructs the identity
 * secret to sign.
 *
 * Round structure (mirrors Spark's own operator-commits-first FROST):
 *  1. Each member commits to two nonce scalars (D_i = d_i·G, E_i = e_i·G).
 *  2. The coordinator announces the participant set S + message; every
 *     participant can compute every binding factor ρ_j = H(j, m, B) and
 *     every nonce contribution R_j = D_j + ρ_j·E_j from that set, so the
 *     aggregate R = Σ R_j and the BIP-340 challenge c = H(r(R) ‖ x(Y) ‖ m)
 *     are computable by all sides before any partial exists.
 *  3. Each member returns z_i = d_i + ρ_i·e_i + λ_i·s_i·c (λ_i = the
 *     Lagrange coefficient of their index over S). The coordinator verifies
 *     each partial (z_i·G = R_i + ρ_i·c·P_i), aggregates z = Σ z_i, and
 *     requires the aggregate R to have even y (BIP-340) — otherwise the
 *     round restarts with fresh nonces.
 */

export interface SchnorrCommitment {
  /** Participant's share index (x coordinate). */
  index: number;
  /** d_i·G, 33-byte compressed. */
  hiding: Uint8Array;
  /** e_i·G, 33-byte compressed. */
  binding: Uint8Array;
}

export interface SchnorrPartial {
  index: number;
  /** z_i, 32-byte scalar. */
  partial: Uint8Array;
}

function mod(v: bigint): bigint {
  return ((v % CURVE_N) + CURVE_N) % CURVE_N;
}

function point(bytes: Uint8Array) {  return secp256k1.ProjectivePoint.fromHex(bytesToHex(bytes));
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** A member's round-1 nonce pair and public commitments. */
export function identityNonces(): {
  d: Uint8Array;
  e: Uint8Array;
  commitment: { hiding: Uint8Array; binding: Uint8Array };
} {
  const d = crypto.getRandomValues(new Uint8Array(32));
  const e = crypto.getRandomValues(new Uint8Array(32));
  return {
    d,
    e,
    commitment: { hiding: pointFromScalar(d), binding: pointFromScalar(e) },
  };
}

/** The binding factor ρ_i over the full commitment set B and the message. */
export function bindingFactor(
  index: number,
  message: Uint8Array,
  commitments: SchnorrCommitment[],
): bigint {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [encoder.encode("council/threshold-schnorr/rho")];
  const sorted = [...commitments].sort((a, b) => a.index - b.index);
  parts.push(scalarToBytes(BigInt(index)), message);
  for (const c of sorted) {
    parts.push(scalarToBytes(BigInt(c.index)), c.hiding, c.binding);
  }
  return scalarFromBytes(sha256(concatBytes(...parts)));
}

/** R_j = D_j + ρ_j·E_j for one participant. */
export function nonceContribution(
  commitment: SchnorrCommitment,
  message: Uint8Array,
  allCommitments: SchnorrCommitment[],
): Uint8Array {
  const rho = bindingFactor(commitment.index, message, allCommitments);
  return point(commitment.hiding).add(point(commitment.binding).multiply(rho)).toRawBytes();
}

/** The aggregate nonce R = Σ R_j over the participant set. */
export function aggregateNonce(
  commitments: SchnorrCommitment[],
  message: Uint8Array,
): Uint8Array {
  return point(
    commitments
      .map((c) => nonceContribution(c, message, commitments))
      .reduce((acc, p) => point(acc).add(point(p)).toRawBytes()),
  ).toRawBytes();
}

/** BIP-340 challenge c = H(rBytes(R) ‖ xOnly(Y) ‖ m). */
export function schnorrChallenge(R: Uint8Array, groupKey: Uint8Array, message: Uint8Array): bigint {
  return scalarFromBytes(
    schnorr.utils.taggedHash("BIP0340/challenge", R.slice(1, 33), groupKey.slice(1, 33), message),
  );
}

/**
 * A member's partial signature. `identityShare` must be the even-Y-adjusted
 * share (see `adjustShareForEvenY`); `nonces` are the member's round-1 scalars.
 */
export function identityPartial(
  identityShare: Uint8Array,
  index: number,
  nonces: { d: Uint8Array; e: Uint8Array },
  commitments: SchnorrCommitment[],
  groupKey: Uint8Array,
  message: Uint8Array,
): SchnorrPartial {
  const rho = bindingFactor(index, message, commitments);
  const R = aggregateNonce(commitments, message);
  const c = schnorrChallenge(R, groupKey, message);
  const lambda = lagrangeCoefficients(0n, commitments.map((c2) => BigInt(c2.index)))[
    commitments.findIndex((c2) => c2.index === index)
  ];
  const z = mod(
    scalarFromBytes(nonces.d) +
      rho * scalarFromBytes(nonces.e) +
      lambda * scalarFromBytes(identityShare) * c,
  );
  return { index, partial: scalarToBytes(z) };
}

/**
 * Verifies one partial before aggregating:
 * z_i·G = R_i + ρ_i·c·(λ_i·P_i) — the Lagrange coefficient binds the
 * participant's share pubkey to THIS round's participant set.
 */
export function verifyPartial(
  partial: SchnorrPartial,
  commitments: SchnorrCommitment[],
  participantPubkey: Uint8Array,
  groupKey: Uint8Array,
  message: Uint8Array,
): boolean {
  const mine = commitments.find((c2) => c2.index === partial.index);
  if (!mine) return false;
  const R = aggregateNonce(commitments, message);
  const c = schnorrChallenge(R, groupKey, message);
  const lambda = lagrangeCoefficients(0n, commitments.map((c2) => BigInt(c2.index)))[
    commitments.findIndex((c2) => c2.index === partial.index)
  ];
  const zG = point(pointFromScalar(partial.partial));
  const Ri = point(nonceContribution(mine, message, commitments));
  const cP = point(participantPubkey).multiply(lambda).multiply(c);
  return zG.equals(Ri.add(cP));
}

/**
 * Aggregates verified partials into the final 64-byte BIP-340 signature.
 * The aggregate R must already have even y (restart the round with fresh
 * nonces otherwise — see `identitySchnorrRound`).
 */
export function aggregateSchnorr(
  commitments: SchnorrCommitment[],
  partials: SchnorrPartial[],
  message: Uint8Array,
): Uint8Array {
  const R = aggregateNonce(commitments, message);
  let z = 0n;
  for (const p of partials) {
    z = mod(z + scalarFromBytes(p.partial));
  }
  const signature = new Uint8Array(64);
  signature.set(R.slice(1, 33), 0);
  signature.set(scalarToBytes(z), 32);
  return signature;
}

/** Public keys with even y (BIP-340 signing domain): negate odd-y points. */
export function evenYPoint(pubkey: Uint8Array): Uint8Array {
  return pubkey[0] === 3 ? point(pubkey).negate().toRawBytes() : pubkey;
}

/** Point negation — the share-parity flip that follows an odd group key. */
export function negatePoint(pubkey: Uint8Array): Uint8Array {
  return point(pubkey).negate().toRawBytes();
}

/**
 * Members negate their identity shares when the wallet's identity pubkey has
 * odd y, so all signing runs against the even-Y group key (BIP-340).
 */
export function adjustShareForEvenY(identityShare: Uint8Array, identityPubkey: Uint8Array): Uint8Array {
  return identityPubkey[0] === 3
    ? scalarToBytes(mod(-scalarFromBytes(identityShare)))
    : identityShare;
}

/**
 * One full threshold-Schnorr round driven over a participant-answering
 * transport. `transport` abstracts the two request phases so both the Nostr
 * transport and the in-process test bus can drive it.
 */
export interface IdentityRoundTransport {
  /** Phase 1: M nonce commitments, plus the round's stable request id. */
  collectIdentityCommitments(
    context: { op: string; detail?: string },
    need: number,
  ): Promise<{ commitments: SchnorrCommitment[]; commitRequestId: string }>;
  /** Phase 2: M partial signatures over `message`. */
  collectIdentityPartials(
    context: { op: string; detail?: string; governance?: string; commitRequestId?: string },
    commitments: SchnorrCommitment[],
    commitRequestId: string,
    message: Uint8Array,
    need: number,
  ): Promise<SchnorrPartial[]>;
}

/** Participant verification keys, by share index, for partial verification. */
export type ParticipantKeys = Map<number, Uint8Array>;

/**
 * A participant's verification key: their SHARE pubkey, computed from the
 * PUBLIC Feldman commitments of the identity sharing (P_i = Π C_k^{x_i^k}).
 * `identityPubkey` applies the even-Y correction: when the group key has odd
 * y the member signs with the negated share, so the verification key is
 * negated too.
 */
export function participantKeyFromCommitments(
  commitments: { c1: string[]; c2: string[] },
  index: number,
  identityPubkey?: Uint8Array,
): Uint8Array | null {
  const vectors = commitments.c1.map((h) => secp256k1.ProjectivePoint.fromHex(h));
  if (!vectors.length) return null;
  const x = BigInt(index);
  let acc = secp256k1.ProjectivePoint.ZERO;
  for (let k = 0; k < vectors.length; k++) {
    acc = acc.add(vectors[k].multiply(mod(x ** BigInt(k))));
  }
  const raw = acc.toRawBytes();
  if (identityPubkey && identityPubkey[0] === 3) {
    return point(raw).negate().toRawBytes();
  }
  return raw;
}

export async function identitySchnorrRound(
  transport: IdentityRoundTransport,
  context: { op: string; detail?: string },
  identityPubkey: Uint8Array,
  participantKeys: ParticipantKeys,
  message: Uint8Array,
  threshold: number,
): Promise<Uint8Array> {
  for (let attempt = 0; attempt < 8; attempt++) {
    // Phase 1 rides the dedicated wire op; the governance op ("token_transfer")
    // is carried in the detail so member policies can bind the round.
    const { commitments: allCommitments, commitRequestId } = await transport.collectIdentityCommitments(
      { op: "identity_commit", detail: context.detail },
      threshold,
    );
    const commitments = allCommitments
      .filter((c) => participantKeys.has(c.index))
      .slice(0, threshold);
    if (commitments.length < threshold) {
      throw new Error(
        `Identity round: only ${commitments.length}/${threshold} known participants committed`,
      );
    }
    const partials = await transport.collectIdentityPartials(
      { op: context.op, detail: context.detail, governance: context.detail ?? null, commitRequestId },
      commitments,
      commitRequestId,
      message,
      threshold,
    );
    const verified = partials.filter(
      (p) =>
        participantKeys.has(p.index) &&
        verifyPartial(p, commitments, participantKeys.get(p.index)!, identityPubkey, message),
    );
    if (process.env.COUNCIL_DEBUG) {
      for (const p of partials) {
        const ok = participantKeys.has(p.index) &&
          verifyPartial(p, commitments, participantKeys.get(p.index)!, identityPubkey, message);
        console.log(`[round] partial index=${p.index} valid=${ok}`);
      }
      console.log(`[round] announced set: ${commitments.map((c) => c.index).join(",")}`);
    }
    if (verified.length < threshold) {
      throw new Error(
        `Identity round: only ${verified.length}/${threshold} valid partials`,
      );
    }
    const R = aggregateNonce(commitments, message);
    if (R[0] === 3) continue; // odd y: restart with fresh nonces
    return aggregateSchnorr(commitments, verified, message);
  }
  throw new Error("Identity round could not produce an even-R signature");
}
