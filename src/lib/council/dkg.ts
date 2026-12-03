import { sha256 } from "@noble/hashes/sha2.js";
import {
  splitScalarWithCommitments,
  sumScalarCommitments,
  verifyScalarShare,
  type ScalarCommitments,
  type ScalarShare,
} from "./threshold-derive.ts";

/**
 * Distributed key generation for the council wallet — Phase 2.
 *
 * Genesis without a dealer: every member contributes randomness, each
 * splitting their own random scalar M-of-N with Feldman commitments. A
 * member's key share is the SUM of the pieces they receive; the key is the
 * sum of everyone's contributions, and its public commitments are the sum
 * of the contributors' commitment vectors. **No device — including the one
 * creating the wallet — ever holds the full key.**
 *
 * This works per purpose key (see threshold-derive.ts): the DKG is run five
 * times (purposes 0..4), once per Spark purpose key. The result is a wallet
 * that has NO seed at all: it exists only as M members' shares, rotated by
 * the dealerless resharing ceremony.
 *
 * Committee level here: deliveries are plaintext maps. In production the
 * contributor NIP-44-encrypts each delivery to its recipient (the rotation
 * ceremony's delivery path) — the wire format is unchanged.
 */

import { CURVE_N, scalarFromBytes, scalarToBytes } from "./shamir.ts";

export const DKG_PURPOSES = [0, 1, 2, 3, 4] as const;

/** One member's DKG contribution: a random scalar per purpose, shared out. */
export interface DkgContribution {
  /** The contributor's member index (x coordinate). */
  fromIndex: number;
  purposes: Record<
    number,
    {
      /** Public Feldman commitments of the contributor's polynomial. */
      commitments: ScalarCommitments;
      /**
       * Recipient member index → their piece of this contributor's scalar.
       * Plaintext at committee level; NIP-44-encrypted per recipient on the
       * wire (the rotation ceremony's delivery format).
       */
      deliveries: Map<number, Uint8Array>;
    }
  >;
}

/**
 * A contributor's package: fresh randomness per purpose, split M-of-N to
 * every member (continuing and joining alike — a joiner's first share comes
 * from the ceremony itself).
 */
export function createDkgContribution(
  fromIndex: number,
  indices: number[],
  threshold: number,
): DkgContribution {
  const purposes: DkgContribution["purposes"] = {};
  for (const purpose of DKG_PURPOSES) {
    // Canonical random scalar — the contributor's secret piece.
    const piece = scalarToBytes(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32))));
    const { shares, commitments } = splitScalarWithCommitments(piece, threshold, indices);
    const deliveries = new Map<number, Uint8Array>();
    shares.forEach((share, i) => deliveries.set(indices[i], share.v));
    purposes[purpose] = { commitments, deliveries };
  }
  return { fromIndex, purposes };
}

/**
 * One member's assembled share of one purpose key: verifies every received
 * piece against its contributor's commitments (forged or stale contributions
 * are rejected before they count), then sums.
 */
export function assembleDkgMemberShare(
  purpose: number,
  myIndex: number,
  contributions: DkgContribution[],
): { share: ScalarShare; commitments: ScalarCommitments } {
  if (!contributions.length) throw new Error("No DKG contributions to assemble");
  const parts: ScalarCommitments[] = [];
  let v = 0n;
  for (const contribution of contributions) {
    const pkg = contribution.purposes[purpose];
    if (!pkg) throw new Error(`Contribution ${contribution.fromIndex} lacks purpose ${purpose}`);
    const piece = pkg.deliveries.get(myIndex);
    if (!piece) throw new Error(`No delivery from contributor ${contribution.fromIndex} to member ${myIndex}`);
    const share: ScalarShare = { index: myIndex, v: piece };
    if (!verifyScalarShare(share, pkg.commitments)) {
      throw new Error(`Delivery from contributor ${contribution.fromIndex} fails Feldman verification`);
    }
    v = (v + scalarFromBytes(piece)) % CURVE_N;
    parts.push(pkg.commitments);
  }
  const commitments = sumScalarCommitments(parts);
  const share: ScalarShare = { index: myIndex, v: scalarToBytes(((v % CURVE_N) + CURVE_N) % CURVE_N) };
  if (!verifyScalarShare(share, commitments)) {
    throw new Error("Assembled share fails verification against the summed commitments");
  }
  return { share, commitments };
}

/**
 * The purpose key's BIP-32 chain code, derived publicly from the ceremony:
 * deterministic given the contributions, so every member computes the same
 * one, and no one chooses it. A DKG'd key has no BIP-32 parent — its chain
 * code is ceremony-bound instead.
 */
export function dkgChainCode(purpose: number, contributions: DkgContribution[]): Uint8Array {
  const parts: Uint8Array[] = [new TextEncoder().encode("council/dkg/chaincode")];
  const purposeBytes = new Uint8Array(4);
  new DataView(purposeBytes.buffer).setUint32(0, purpose, false);
  parts.push(purposeBytes);
  const sorted = [...contributions].sort((a, b) => a.fromIndex - b.fromIndex);
  for (const contribution of sorted) {
    for (const commitment of contribution.purposes[purpose].commitments.c) {
      parts.push(commitment);
    }
  }
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return sha256(out);
}

/** The published material for one purpose key, from the ceremony. */
export function dkgPurposeMaterial(
  purpose: number,
  contributions: DkgContribution[],
): { commitments: ScalarCommitments; pubkey: Uint8Array; chainCode: Uint8Array } {
  const commitments = sumScalarCommitments(
    [...contributions]
      .sort((a, b) => a.fromIndex - b.fromIndex)
      .map((c) => c.purposes[purpose].commitments),
  );
  return {
    commitments,
    pubkey: commitments.c[0],
    chainCode: dkgChainCode(purpose, contributions),
  };
}
