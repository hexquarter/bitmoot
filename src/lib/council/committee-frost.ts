import { mod } from "@noble/curves/abstract/modular";
import { sha256 } from "@noble/hashes/sha2.js";
import { CURVE_N, lagrangeCoefficients, scalarFromBytes, scalarToBytes } from "./shamir.ts";
import { secp256k1 } from "@noble/curves/secp256k1";
import {
  computeSparkUserPartialPublic,
  type SparkFrostPublicParams,
} from "./spark-user-frost.ts";

/**
 * The committee's emulation of the Spark "user" FROST position — validated
 * BYTE-FOR-BYTE against the shipped spark-sdk implementation
 * (scripts/spark-frost-oracle.ts).
 *
 * Spark's user position: the user signs in a SINGLETON group (λ_u = 1) with
 * identifier = Identifier::derive("user"); their FROST share is the full
 * leaf key; the partial is
 *
 *   z_u = d_u + ρ_u·e_u + c·x_leaf        (nonces negated iff R has odd y)
 *
 * where ρ_u, c and the R parity are computed from PUBLIC data only (the
 * group verifying key, the operator nonce commitments, the message) — see
 * spark-user-frost.ts for the exact hashes, extracted from the shipped
 * implementation's source chain (frost-secp256k1-tr @ lightsparkdev/frost).
 *
 * The committee produces z_u WITHOUT anyone knowing x_leaf:
 *   - the nonces are THRESHOLD-GENERATED: each member contributes fresh
 *     random pieces (d_j, e_j); the user's nonce commitments are the SUM of
 *     the pieces' points — byte-identical in shape to a single user's
 *     commitment, and the nonce scalars never exist in one place;
 *   - each member returns a partial PIECE π_j = d'_j + ρ_u·e'_j + c·λ'_j·w_j
 *     (w_j = the member's share of the leaf key, λ'_j = the member's Lagrange
 *     weight over the contributing set); the coordinator sums the pieces:
 *     Σ π_j = d'_u + ρ_u·e'_u + c·x_leaf = z_u.
 *
 * Leak analysis: the coordinator learns z_u (public in the final signature)
 * but NOT d_u or e_u (threshold sums it never saw) and NOT x_leaf — one
 * equation, three unknowns. Pieces are masked by the member's own fresh
 * nonce pieces. Members answer a requestId once; replay is refused.
 *
 * EVEN-R RULE (BIP-340): the coordinator computes the public params (which
 * include the R parity); if odd, the round RESTARTS with fresh nonces (new
 * requestId) — the same rule the identity rounds enforce internally.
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

// ─── the user partial, piecewise (EXACT Spark formulas) ────────────────────

export type UserFrostContext = SparkFrostPublicParams;

/**
 * The PUBLIC side of the user position: the coordinator (or any member)
 * computes ρ_u, c and the R parity from public data — the group verifying
 * key, the operator nonce commitments, the aggregate user commitment, the
 * message. No secret material is involved.
 */
export function userFrostPublicParams(params: {
  verifyingKey: Uint8Array;
  message: Uint8Array;
  statechainCommitments: Record<string, { hiding: Uint8Array; binding: Uint8Array }>;
  selfCommitment: { hiding: Uint8Array; binding: Uint8Array };
  adaptorPubKey?: Uint8Array;
}): UserFrostContext {
  return computeSparkUserPartialPublic(params);
}

/**
 * One member's partial PIECE for the user position. `share` is the member's
 * share of the leaf key; `ownNoncePiece` is the member's fresh (d_j, e_j) —
 * masked into the piece, never revealed; `negateNonces` comes from the
 * public params (the BIP-340 even-R rule).
 */
export function userPartialPiece(params: {
  index: number;
  share: Uint8Array;
  ownNoncePiece: { d: Uint8Array; e: Uint8Array };
  context: UserFrostContext;
  memberIndices: number[];
}): Uint8Array {
  const { rhoU, c, rParityOdd } = params.context;
  const rho = rParityOdd ? mod(-rhoU, CURVE_N) : rhoU;
  const d = rParityOdd ? mod(-scalarFromBytes(params.ownNoncePiece.d), CURVE_N) : scalarFromBytes(params.ownNoncePiece.d);
  const e = rParityOdd ? mod(-scalarFromBytes(params.ownNoncePiece.e), CURVE_N) : scalarFromBytes(params.ownNoncePiece.e);
  const xs = params.memberIndices.map((i) => BigInt(i));
  const lambdaPrime = lagrangeCoefficients(0n, xs)[xs.indexOf(BigInt(params.index))];
  const z = mod(
    d + rho * e + c * (lambdaPrime * scalarFromBytes(params.share)),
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
  childShare: { index: number; v: Uint8Array },
  childPubkey: Uint8Array,
): { share: { index: number; v: Uint8Array }; pubkey: Uint8Array } {
  const xOnly = childPubkey.slice(1, 33);
  const tagged = schnorrTaggedHash("TapTweak", xOnly);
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

function schnorrTaggedHash(tag: string, ...parts: Uint8Array[]): Uint8Array {
  const tagHash = sha256(new TextEncoder().encode(tag));
  return sha256(concat(tagHash, tagHash, ...parts));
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
