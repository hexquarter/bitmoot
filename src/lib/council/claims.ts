import { secp256k1 } from "@noble/curves/secp256k1";
import {
  lagrangeCoefficients,
  scalarFromBytes,
  scalarToBytes,
} from "./shamir.ts";
import {
  splitScalarWithCommitments,
  verifyScalarShare,
  type ScalarCommitments,
  type ScalarShare,
} from "./threshold-derive.ts";

/**
 * Threshold decryption of an INCOMING leaf key — Phase 3.
 *
 * In Spark, an inbound transfer's leaf key arrives ECIES-encrypted to the
 * wallet's identity key. The identity secret is Shamir-shared, so no member
 * can decrypt alone — and the coordinator must not learn the plaintext
 * either.
 *
 * The decrypt-and-reshare CHAIN solves both:
 *
 *   1. Each member computes their partial ECDH point p_i = λ_i·d_i·K_eph
 *      (λ_i = their Lagrange weight over the participant set, d_i = their
 *      identity share, K_eph = the ciphertext's embedded ephemeral pubkey)
 *      — from their OWN share and public data only.
 *   2. The partial accumulator is passed member-to-member encrypted, in a
 *      RANDOMIZED order; each member adds their piece and forwards. No
 *      member ever sees more than an intermediate sum still masked by the
 *      pieces not yet added.
 *   3. The FINAL member of the chain — random, rotating, never a fixed
 *      keeper — holds S = d·K_eph, runs the ECIES KDF to recover the
 *      incoming leaf secret, acts as its ONE-TIME dealer (fresh Feldman
 *      split to all participants, published commitments + per-recipient
 *      encrypted deliveries — an auditable relay event), and wipes the
 *      plaintext immediately.
 *   4. Every member assembles and verifies their share of the incoming leaf
 *      key; the claim's FROST signing then runs through the committee
 *      (committee-frost.ts). Shares are wiped when the claim lands.
 *
 * Trust shape: one RANDOM member transiently holds ONE incoming leaf secret
 * for ONE round, visible as a signed relay event. Collapses to a pure MPC
 * round when Spark ships `MpcTransferPackage`.
 *
 * BYTE-COMPAT ITEM: the final member's KDF must match Spark's ECIES
 * construction exactly — injected here (`finalizeDecrypt`) and validated
 * against the operator stack together with the FROST hashes. The chain math
 * (partial points, accumulator, dealer split) is fully validated.
 */

export interface ChainMember {
  index: number;
  /** This member's identity share (raw — ECDH uses the plain scalar). */
  identityShare: Uint8Array;
  npub: string;
}

/** The ECIES plaintext recovery for the final member (Spark's KDF + AES). */
export type FinalDecrypt = (sharedSecretPoint: Uint8Array, ciphertext: Uint8Array) => Uint8Array;

/**
 * One member's partial ECDH piece: λ_i·d_i·K_eph — computable from the
 * member's own share and PUBLIC data only.
 */
export function claimPartialPiece(
  identityShare: Uint8Array,
  ephemeralPubkey: Uint8Array,
  participantIndices: number[],
  ownIndex: number,
): Uint8Array {
  const lambda = lagrangeCoefficients(0n, participantIndices.map((i) => BigInt(i)))[
    participantIndices.indexOf(ownIndex)
  ];
  const point = secp256k1.ProjectivePoint.fromHex(bytesToHex(ephemeralPubkey))
    .multiply(scalarFromBytes(identityShare))
    .multiply(lambda);
  return point.toRawBytes(true);
}

/** Accumulates one piece into the chain's running point. */
export function accumulatePiece(accumulator: Uint8Array | null, piece: Uint8Array): Uint8Array {
  const piecePoint = secp256k1.ProjectivePoint.fromHex(bytesToHex(piece));
  if (!accumulator) return piecePoint.toRawBytes(true);
  return secp256k1.ProjectivePoint.fromHex(bytesToHex(accumulator)).add(piecePoint).toRawBytes(true);
}

export interface ClaimChainTransport {
  /** The encrypted hop to the next member of the chain. */
  sendPiece(toNpub: string, payload: string): Promise<void>;
  /** The final member's dealer split, published for everyone. */
  publishDealerSplit(purpose: number, commitments: ScalarCommitments, deliveries: Map<string, Uint8Array>): Promise<void>;
}

export interface ClaimChainResult {
  /** Every participant's verified share of the incoming leaf key. */
  shares: Map<string, ScalarShare>;
  commitments: ScalarCommitments;
  /** The member who transiently held the plaintext (auditable). */
  finalHolder: string;
}

/**
 * Runs the chain. `order` is the randomized visit order (npubs, every
 * participant exactly once); the last one finalizes. The driver is
 * sequential — each member's device would run its own step in production,
 * triggered by the encrypted hop addressed to it.
 */
export async function runClaimDecryptChain(params: {
  participants: ChainMember[];
  ephemeralPubkey: Uint8Array;
  ciphertext: Uint8Array;
  threshold: number;
  order: string[];
  finalizeDecrypt: FinalDecrypt;
  transport: ClaimChainTransport;
}): Promise<ClaimChainResult> {
  const { participants, ephemeralPubkey, ciphertext, threshold, order, finalizeDecrypt, transport } = params;
  if (order.length !== participants.length) {
    throw new Error("The chain order must visit every participant exactly once");
  }
  const byNpub = new Map(participants.map((p) => [p.npub, p]));
  for (const npub of order) {
    if (!byNpub.has(npub)) throw new Error(`Chain order references unknown member ${npub}`);
  }
  const indices = participants.map((p) => p.index);
  const finalNpub = order[order.length - 1];

  let accumulator: Uint8Array | null = null;
  let commitments: ScalarCommitments | null = null;
  const deliveries = new Map<string, Uint8Array>();

  for (let position = 0; position < order.length; position++) {
    const npub = order[position];
    const member = byNpub.get(npub)!;
    const mine = claimPartialPiece(member.identityShare, ephemeralPubkey, indices, member.index);
    accumulator = accumulatePiece(accumulator, mine);
    if (npub === finalNpub) {
      // S = d·K_eph → ECIES KDF → plaintext → one-time dealer → wipe.
      const plaintext = finalizeDecrypt(accumulator, ciphertext);
      try {
        const secret = scalarFromBytes(plaintext);
        const split = splitScalarWithCommitments(scalarToBytes(secret), threshold, indices);
        commitments = split.commitments;
        split.shares.forEach((share, i) => deliveries.set(participants[i].npub, share.v));
        await transport.publishDealerSplit(0, commitments, deliveries);
      } finally {
        plaintext.fill(0); // wiped in every path, immediately after the split
      }
    } else {
      await transport.sendPiece(order[position + 1], JSON.stringify({ v: 1, acc: bytesToHex(accumulator) }));
    }
  }

  if (!commitments) throw new Error("Chain did not produce a dealer split");
  const shares = new Map<string, ScalarShare>();
  for (const member of participants) {
    const piece = deliveries.get(member.npub);
    if (!piece) throw new Error(`No dealer delivery for ${member.npub}`);
    const share: ScalarShare = { index: member.index, v: piece };
    if (!verifyScalarShare(share, commitments)) {
      throw new Error(`Dealer delivery fails verification for ${member.npub}`);
    }
    shares.set(member.npub, share);
  }
  return { shares, commitments, finalHolder: finalNpub };
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}
