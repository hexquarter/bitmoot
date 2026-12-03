import { schnorr, secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  CURVE_N,
  lagrangeCoefficients,
  scalarFromBytes,
  scalarToBytes,
} from "./shamir.ts";
import type { ScalarShare } from "./threshold-derive.ts";
import { mod } from "@noble/curves/abstract/modular";

/**
 * The committee's emulation of the Spark "user" FROST position — Phase 1b.
 *
 * In Spark's leaf-key FROST, the user is participant index 0 whose share of
 * the leaf key is the FULL secret (the polynomial constant f(0) = x), and the
 * operators hold Feldman shares f(1..n). A signing set of {user} ∪ operators
 * reconstructs x by Lagrange. The user's partial is LINEAR in their share:
 *
 *   z_u = d_u + ρ_u·e_u + λ_u·c·x
 *
 * so the committee can produce it WITHOUT anyone knowing x:
 *
 *   - Nonces are THRESHOLD-GENERATED: each member contributes fresh random
 *     pieces (d_j, e_j); the user's nonce commitments are the SUM of the
 *     pieces' points (D_u = Σ d_j·G, E_u = Σ e_j·G) — byte-identical in shape
 *     to a single user's commitment, and the nonce scalars never exist in one
 *     place.
 *   - Each member returns a PARTIAL PIECE π_j = d_j + ρ_u·e_j +
 *     λ_u·c·λ'_j·w_j (w_j = the member's share of the leaf key, λ'_j = the
 *     member's Lagrange weight over the contributing set). The coordinator
 *     sums the pieces: Σ π_j = d_u + ρ_u·e_u + λ_u·c·x = z_u.
 *
 * Leak analysis: the coordinator learns z_u (public in the final signature)
 * but NOT d_u or e_u (threshold sums it never saw) and NOT x — one equation,
 * three unknowns. Pieces are masked by the member's own fresh d_j, e_j.
 * Members answer a requestId once with fresh nonces; replay is refused.
 *
 * EVEN-R RULE (BIP-340): the aggregate nonce R = Σ (D_i + ρ_i·E_i) must have
 * even y. The coordinator checks R's parity after commitments are in and, if
 * odd, RESTARTS the round with fresh nonces (new requestId — members refuse
 * replays). This is the same rule the identity rounds enforce internally.
 *
 * OPEN BYTE-COMPAT ITEM: Spark's own binding/challenge tagged hashes are
 * mirrored only for transfer packages (proto.ts TaggedHasher). The final
 * aggregation into Spark's wire format runs through the same WASM the
 * operators run (sparkfrost.ts) — the formulas here are validated
 * mathematically (BIP-340) end to end; byte-level operator interop is
 * validated on the regtest stack before the signer.ts rewire ships.
 */

// ─── threshold-generated user nonces ────────────────────────────────────────

/** One member's fresh nonce PIECE for the user position (per round). */
export function userNoncePiece(): {
  d: Uint8Array;
  e: Uint8Array;
  hiding: Uint8Array;
  binding: Uint8Array;
} {
  const d = scalarToBytes(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32))));
  const e = scalarToBytes(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32))));
  return {
    d,
    e,
    hiding: secp256k1.getPublicKey(d, true),
    binding: secp256k1.getPublicKey(e, true),
  };
}

/** The user position's aggregate nonce commitment: the SUM of member pieces. */
export function aggregateUserNonceCommitment(
  pieces: { hiding: Uint8Array; binding: Uint8Array }[],
): { hiding: Uint8Array; binding: Uint8Array } {
  if (!pieces.length) throw new Error("No nonce pieces");
  const sum = (vectors: Uint8Array[]): Uint8Array =>
    vectors
      .map((bytes) => secp256k1.ProjectivePoint.fromHex(bytesToHex(bytes)))
      .reduce((acc, point) => acc.add(point))
      .toRawBytes(true);
  return { hiding: sum(pieces.map((p) => p.hiding)), binding: sum(pieces.map((p) => p.binding)) };
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ─── the user partial, piecewise ────────────────────────────────────────────

export interface UserPartialContext {
  /** The signing set's member indices (user index 0 + operator indices). */
  signingIndices: number[];
  /** The full participant commitments, by participant index: {D, E}. */
  participantCommitments: Map<number, { hiding: Uint8Array; binding: Uint8Array }>;
  /** The BIP-340-style message being signed. */
  message: Uint8Array;
  /** The leaf key's group pubkey (33-byte compressed). */
  groupKey: Uint8Array;
}

/**
 * The binding factor of one participant: ρ_i = H(i, m, B) over the sorted
 * participant set — the same structure the identity rounds use, generalized
 * to an arbitrary participant set that includes the user (index 0).
 */
export function frostBindingFactor(index: number, context: UserPartialContext): bigint {
  const parts: Uint8Array[] = [new TextEncoder().encode("council/frost/rho")];
  const push = (bytes: Uint8Array) => parts.push(bytes);
  push(scalarToBytes(mod(BigInt(index), CURVE_N)));
  push(context.message);
  for (const participant of [...context.participantCommitments.keys()].sort((a, b) => a - b)) {
    const commitment = context.participantCommitments.get(participant)!;
    push(scalarToBytes(mod(BigInt(participant), CURVE_N)));
    push(commitment.hiding);
    push(commitment.binding);
  }
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return scalarFromBytes(sha256(out));
}

/** The aggregate nonce R over the signing set: Σ (D_i + ρ_i·E_i). */
export function frostAggregateNonce(context: UserPartialContext): Uint8Array {
  let acc = secp256k1.ProjectivePoint.ZERO;
  for (const index of context.signingIndices) {
    const commitment = context.participantCommitments.get(index)!;
    const rho = frostBindingFactor(index, context);
    acc = acc
      .add(secp256k1.ProjectivePoint.fromHex(bytesToHex(commitment.hiding)))
      .add(secp256k1.ProjectivePoint.fromHex(bytesToHex(commitment.binding)).multiply(rho));
  }
  return acc.toRawBytes(true);
}

/** The BIP-340 challenge over the aggregate nonce, group key, and message. */
export function frostChallenge(context: UserPartialContext): bigint {
  const R = frostAggregateNonce(context);
  return scalarFromBytes(
    schnorr.utils.taggedHash("BIP0340/challenge", R.slice(1, 33), context.groupKey.slice(1, 33), context.message),
  );
}

/** The USER's Lagrange weight (index 0) over the signing set. */
export function userLagrangeWeight(context: UserPartialContext): bigint {
  return lagrangeCoefficients(0n, context.signingIndices.map((i) => BigInt(i)))[
    context.signingIndices.indexOf(0)
  ];
}

/**
 * One member's partial PIECE for the user position. `share` must be the
 * member's even-Y-adjusted share of the leaf key; `memberIndices` is the
 * contributing member set (their Lagrange weights reconstruct the leaf
 * secret); `ownNoncePiece` is the member's fresh (d_j, e_j) — masked into
 * the piece, never revealed.
 */
export function userPartialPiece(params: {
  index: number;
  share: Uint8Array;
  ownNoncePiece: { d: Uint8Array; e: Uint8Array };
  context: UserPartialContext;
  memberIndices: number[];
}): Uint8Array {
  const rho = frostBindingFactor(0, params.context);
  const c = frostChallenge(params.context);
  const lambdaU = userLagrangeWeight(params.context);
  const xs = params.memberIndices.map((i) => BigInt(i));
  const lambdaPrime = lagrangeCoefficients(0n, xs)[xs.indexOf(BigInt(params.index))];
  const z = mod(
    scalarFromBytes(params.ownNoncePiece.d) +
      rho * scalarFromBytes(params.ownNoncePiece.e) +
      lambdaU * c * lambdaPrime % CURVE_N * scalarFromBytes(params.share),
    CURVE_N,
  );
  return scalarToBytes(z);
}

/** The coordinator aggregates the member pieces into the user partial z_u. */
export function aggregateUserPartial(pieces: Uint8Array[]): Uint8Array {
  let z = 0n;
  for (const piece of pieces) z = mod(z + scalarFromBytes(piece), CURVE_N);
  return scalarToBytes(z);
}

// ─── taproot key-path spend under a shared leaf key ────────────────────────

/**
 * BIP-341 taproot tweak applied to a SHARED key: the tweak
 * `t = taggedHash("TapTweak", xOnly(P))` is public, so every member adds it
 * to their own child share — the tweaked key is shared again, no assembly.
 * Parity is handled publicly: if `P + t·G` has odd y, the effective tweak is
 * negated, giving the even-Y group key BIP-340 signing requires.
 */
export function taprootTweakedShare(
  childShare: ScalarShare,
  childPubkey: Uint8Array,
): { share: ScalarShare; pubkey: Uint8Array } {
  const xOnly = childPubkey.slice(1, 33);
  const tagged = schnorr.utils.taggedHash("TapTweak", xOnly);
  let tweak = scalarFromBytes(tagged);
  let q = secp256k1.ProjectivePoint.fromHex(bytesToHex(childPubkey)).add(
    secp256k1.ProjectivePoint.BASE.multiply(tweak),
  );
  let raw = q.toRawBytes(true);
  if (raw[0] === 3) {
    tweak = mod(-tweak, CURVE_N);
    q = secp256k1.ProjectivePoint.fromHex(bytesToHex(childPubkey)).add(
      secp256k1.ProjectivePoint.BASE.multiply(tweak),
    );
    raw = q.toRawBytes(true);
  }
  return {
    share: { index: childShare.index, v: scalarToBytes(mod(scalarFromBytes(childShare.v) + tweak, CURVE_N)) },
    pubkey: raw,
  };
}
