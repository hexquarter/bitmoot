import { secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2.js";
import { mod } from "@noble/curves/abstract/modular";
import { bytesToNumberBE } from "@noble/curves/utils";
import {
  CURVE_N,
  lagrangeCoefficients,
  scalarFromBytes,
  scalarToBytes,
} from "./shamir.ts";
import {
  paillierEncrypt,
  paillierDecrypt,
  paillierMask,
  paillierPkFromHex,
  paillierPkToHex,
  paillierKeyGen,
  type PaillierKeyPair,
  type PaillierPublicKey,
} from "./paillier.ts";

/**
 * THRESHOLD ECDSA for the council identity key — the piece of the Spark
 * protocol that could not be FROST'd, because Spark authenticates devices
 * with an ECDSA signature from the identity key (the handshake challenge).
 *
 * Design goal: a signing ceremony where partials are COMBINED and the key is
 * NEVER reconstructed on any device — the property a PSBT has for Bitcoin
 * partial signatures.
 *
 * Protocol (M-of-N; the identity key x is Shamir-shared by the DKG
 * ceremony's purpose-0 sharing; participants P = {i₁…i_M} are the members
 * taking part in this round, with FROST weights λ over that set):
 *
 *   1. NONCE: each participant picks random kᵢ, uᵢ, publishes Rᵢ = kᵢ·G and
 *      a fresh Paillier public key. The public nonce point is R = ΣRᵢ —
 *      the nonce k = Σkᵢ exists nowhere; r = R.x mod n.
 *   2. INVERSION MUL: each participant broadcasts Encᵢ(kᵢ) under their OWN
 *      Paillier key. Participant j homomorphically multiplies it by uⱼ and
 *      masks it with a fresh random ρ owned only by j, returning it to i.
 *      Each participant assembles an additive share wᵢ of w = k·u, and
 *      broadcasts it. Once all shares are in, w⁻¹ is public (w = k·u is
 *      masked by the jointly random u — a coalition short of M cannot
 *      unmask it), and each participant locally holds an additive share
 *      cᵢ = uᵢ·w⁻¹ of k⁻¹ — which itself never exists in one place.
 *   3. KEY PRODUCT: the same MtA pattern over (cᵢ, zⱼ), where
 *      zⱼ = λⱼ·xⱼ is j's Lagrange-weighted identity piece, derived
 *      LOCALLY — yields additive shares pᵢ of k⁻¹·x.
 *   4. COMBINE: σᵢ = cᵢ·h + r·pᵢ broadcast; Σσᵢ = k⁻¹(h + r·x) = s.
 *      Low-s normalized, the result is a plain verifiable ECDSA signature.
 *
 * Leak analysis: a participant only decrypts Paillier ciphertexts masked by
 * one-time randoms owned by the counterparty; the combiner sees per-round
 * uniform values (each fresh cᵢ is uniform, so each σᵢ is). A coalition of
 * M−1 members holding the full transcript still holds only M−1 identity
 * pieces — the Mth exists solely inside ciphertexts.
 *
 * Threat model (documented trade-off): semi-honest committee members. A
 * deviating member can invalidate a round (public verification fails; the
 * caller retries with fresh nonces) but learns nothing about anyone's
 * share. The ZK range proofs a fully malicious-secure GG20 deployment
 * would carry are intentionally omitted at this stage.
 */

// ─── wire types (phase messages; transport-agnostic) ───────────────────────

export type EcdsaRoundMessage =
  /** Nonce piece point + Paillier public key, broadcast. */
  | { roundId: string; from: number; kind: "announce"; R: string; pk: string }
  /** Enc(kᵢ), broadcast — every other j homomultiplies it by their own uⱼ. */
  | { roundId: string; from: number; kind: "mta1"; enc: string }
  /** Enc(kᵢ·uⱼ + ρ), targeted reply to the encrypting party. */
  | { roundId: string; from: number; to: number; kind: "mta2"; enc: string }
  /** Additive share of w = k·u, broadcast. */
  | { roundId: string; from: number; kind: "weights"; w: string }
  /** Enc(cᵢ), broadcast. */
  | { roundId: string; from: number; kind: "mta3"; enc: string }
  /** Enc(cᵢ·zⱼ + ρ), targeted reply. */
  | { roundId: string; from: number; to: number; kind: "mta4"; enc: string }
  /** Additive partial signature, broadcast. */
  | { roundId: string; from: number; kind: "partial"; sigma: string };

export interface ThresholdEcdsaResult {
  /** 64-byte compact (r ‖ s), low-s normalized — the SDK's format. */
  signature: Uint8Array;
  r: bigint;
  s: bigint;
}

const hexOf = (bytes: Uint8Array): string =>
  Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");

function bigFromHex(hex: string): bigint {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length > 4096) {
    throw new Error(`Invalid protocol value (${hex.slice(0, 24)}…)`);
  }
  return BigInt("0x" + hex);
}

function bigToHex(value: bigint): string {
  return value.toString(16);
}

function pointFromHex(hex: string): Uint8Array {
  if (hex.length !== 66) throw new Error("Invalid compressed point");
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function randomScalar(): bigint {
  return scalarFromBytes(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * The largest mask that cannot wrap the Paillier plaintext space: products
 * of two curve scalars stay far below 2^512, so masks below N − 2^512 keep
 * every decryption an exact integer.
 */
const PRODUCT_BOUND = CURVE_N * CURVE_N;

interface PartyRound {
  k: bigint;
  u: bigint;
  z: bigint; // λᵢ·xᵢ — this member's additive piece of the identity key
  points: Map<number, Uint8Array>; // announced R pieces
  keys: Map<number, PaillierPublicKey>; // announced Paillier pks
  R?: Uint8Array; // the summed public nonce point
  r?: bigint;
  mta2: Map<number, string>; // Enc(kᵢuⱼ + ρ) from each j
  weights: Map<number, bigint>; // wⱼ from other participants
  ownW?: bigint;
  c?: bigint; // this party's additive share of k⁻¹
  ownP?: bigint; // cᵢ·zᵢ
  mta4: Map<number, string>; // Enc(cᵢzⱼ + ρ) from each j
  /** Masks this party used when RESPONDING to others — they must be
   *  subtracted from its own share (the responder owns −ρ). */
  ownMasksW: Map<number, bigint>;
  ownMasksP: Map<number, bigint>;
  /** Senders already answered in each MtA phase — the wire replays
   *  messages (late-join history), and a SECOND answer would swap the mask
   *  under the counterparty's already-recorded sum. Respond ONCE. */
  respondedW: Set<number>;
  respondedP: Set<number>;
  weightsSent?: boolean;
  mta3Sent?: boolean;
  partialSent?: boolean;
  /** Announce-dependent messages (mta1/mta3) that arrived before the
   *  sender's announce — relays with concurrent ingestors deliver out of
   *  order. Drained when the announce lands. */
  pending: EcdsaRoundMessage[];
}

export class ThresholdEcdsaParty {
  readonly index: number;
  private readonly participants: number[];
  private readonly identityPiece: bigint;
  private readonly keyPair: PaillierKeyPair;
  private rounds = new Map<string, PartyRound>();

  constructor(
    index: number,
    identityShare: { index: number; v: Uint8Array },
    participants: number[],
    keyPair?: PaillierKeyPair,
  ) {
    this.index = index;
    this.participants = [...participants].sort((a, b) => a - b);
    if (!this.participants.includes(index)) {
      throw new Error(`ThresholdEcdsaParty: member ${index} is not in the participant set`);
    }
    if (new Set(this.participants).size !== this.participants.length) {
      throw new Error("ThresholdEcdsaParty: duplicate participant");
    }
    const lambdas = lagrangeCoefficients(0n, this.participants.map((i) => BigInt(i)));
    this.identityPiece = mod(
      lambdas[this.participants.indexOf(index)] * scalarFromBytes(identityShare.v),
      CURVE_N,
    );
    this.keyPair = keyPair ?? paillierKeyGen();
  }

  get paillierPublicKey(): PaillierPublicKey {
    return this.keyPair.publicKey;
  }

  private round(roundId: string): PartyRound {
    const round = this.rounds.get(roundId);
    if (!round) throw new Error(`Unknown threshold-ECDSA round ${roundId}`);
    return round;
  }

  /** Opens a round: fresh nonce + mask pieces, phase-1 messages. */
  startRound(roundId: string): EcdsaRoundMessage[] {
    if (this.rounds.has(roundId)) throw new Error(`Round ${roundId} already started`);
    const k = randomScalar();
    const u = randomScalar();
    const round: PartyRound = {
      k,
      u,
      z: this.identityPiece,
      points: new Map(),
      keys: new Map(),
      mta2: new Map(),
      weights: new Map(),
      mta4: new Map(),
      ownMasksW: new Map(),
      ownMasksP: new Map(),
      respondedW: new Set(),
      respondedP: new Set(),
      pending: [],
    };
    this.rounds.set(roundId, round);
    const ownR = secp256k1.getPublicKey(scalarToBytes(k), true);
    round.points.set(this.index, ownR);
    round.keys.set(this.index, this.keyPair.publicKey);
    return [
      { roundId, from: this.index, kind: "announce", R: hexOf(ownR), pk: paillierPkToHex(this.keyPair.publicKey) },
      { roundId, from: this.index, kind: "mta1", enc: bigToHex(paillierEncrypt(this.keyPair.publicKey, k)) },
    ];
  }

  /**
   * Feeds one protocol message; returns this party's responses (possibly
   * empty). Once the party has everything it needs for a later phase, the
   * response IS that phase's message — no separate polling needed.
   */
  handle(message: EcdsaRoundMessage): EcdsaRoundMessage[] {
    const round = this.round(message.roundId);
    switch (message.kind) {
      case "announce": {
        round.points.set(message.from, pointFromHex(message.R));
        round.keys.set(message.from, paillierPkFromHex(message.pk));
        if (round.points.size < this.participants.length) return [];
        // All pieces in: the public nonce point and r.
        let sum = secp256k1.ProjectivePoint.ZERO;
        for (const [, point] of round.points) {
          sum = sum.add(secp256k1.ProjectivePoint.fromHex(hexOf(point)));
        }
        round.R = sum.toRawBytes(true);
        round.r = mod(sum.x, CURVE_N);
        if (round.r === 0n) throw new Error("Threshold ECDSA: r = 0 — retry the round");
        // Drain the announce-dependent queue (in arrival order). A drained
        // message whose sender's announce is STILL missing re-queues and
        // waits for the next announce.
        const drained: EcdsaRoundMessage[] = [];
        if (round.pending.length > 0) {
          const queued = round.pending.splice(0);
          for (const queuedMessage of queued) {
            for (const response of this.handle(queuedMessage)) drained.push(response);
          }
        }
        // The mta4 set may have completed while r was still missing — try the
        // partial now (emitPartial no-ops unless everything is in hand).
        for (const response of this.emitPartial(message.roundId)) drained.push(response);
        return drained;
      }
      case "mta1": {
        if (message.from === this.index) return [];
        if (round.respondedW.has(message.from)) return []; // already answered this sender
        const senderPk = round.keys.get(message.from);
        if (!senderPk) {
          // The sender's announce hasn't landed yet — relays with concurrent
          // ingestors deliver out of order. QUEUE and drain on the announce
          // (dropping here would permanently lose this MtA cross-term).
          round.pending.push(message);
          return [];
        }
        // ρ below N − product-bound: the plaintext never wraps the modulus.
        const rho = randomBelowBound(senderPk.n - PRODUCT_BOUND);
        const masked = paillierMask(senderPk, bigFromHex(message.enc), round.u, rho);
        // The responder owns −ρ: it must leave its own share short by exactly ρ.
        round.ownMasksW.set(message.from, rho);
        round.respondedW.add(message.from);
        // This was possibly the LAST outstanding mta1 response — the w-stage
        // may now be complete on the sending side too.
        return [
          { roundId: message.roundId, from: this.index, to: message.from, kind: "mta2", enc: bigToHex(masked) },
          ...this.tryPublishWeights(message.roundId),
        ];
      }
      case "mta2": {
        if (process.env.ECDSA_DEBUG) {
          console.log(`[party ${this.index}] mta2 to=${message.to} from=${message.from} size=${round.mta2.size}/${this.participants.length - 1} round=${message.roundId.slice(-10)}`);
        }
        if (message.to !== this.index || message.from === this.index) return [];
        round.mta2.set(message.from, message.enc);
        if (process.env.ECDSA_DEBUG) {
          console.log(`[party ${this.index}] mta2 collected: ${round.mta2.size}/${this.participants.length - 1}`);
        }
        if (round.mta2.size < this.participants.length - 1) return [];
        // The w-share is only computable when BOTH directions of the MtA are
        // complete: every mta2 RECEIVED and every mta1 ANSWERED (the masks
        // live in ownMasksW). Receiving the last mta2 does not imply the
        // last answer was sent — publishing short of that poisons Σw, and
        // weights are broadcast exactly once.
        return this.tryPublishWeights(message.roundId);
      }
      case "weights": {
        if (message.from === this.index) return [];
        round.weights.set(message.from, bigFromHex(message.w));
        return this.tryAdvanceInversion(message.roundId);
      }
      case "mta3": {
        if (message.from === this.index) return [];
        if (round.respondedP.has(message.from)) return []; // already answered this sender
        const senderPk = round.keys.get(message.from);
        if (!senderPk) {
          round.pending.push(message);
          return [];
        }
        const rho = randomBelowBound(senderPk.n - PRODUCT_BOUND);
        const masked = paillierMask(senderPk, bigFromHex(message.enc), round.z, rho);
        round.ownMasksP.set(message.from, rho);
        round.respondedP.add(message.from);
        // This was possibly the LAST outstanding mta3 response — the partial
        // may now be complete on the sending side too.
        return [
          { roundId: message.roundId, from: this.index, to: message.from, kind: "mta4", enc: bigToHex(masked) },
          ...this.emitPartial(message.roundId),
        ];
      }
      case "mta4": {
        if (message.to !== this.index || message.from === this.index) return [];
        round.mta4.set(message.from, message.enc);
        if (round.mta4.size < this.participants.length - 1) return [];
        // Everything needed for the partial is in hand — emit immediately.
        return this.emitPartial(message.roundId);
      }
      case "partial": {
        return [];
      }
    }
  }

  /**
   * Publishes the party's w-share once BOTH MtA directions are complete:
   * every mta2 received AND every incoming mta1 answered. Out-of-order
   * delivery can complete these in either order, so BOTH the mta2 and the
   * mta1 handlers call this. Broadcast exactly once.
   */
  private tryPublishWeights(roundId: string): EcdsaRoundMessage[] {
    const round = this.round(roundId);
    if (round.weightsSent) return [];
    if (round.mta2.size < this.participants.length - 1) return [];
    if (round.respondedW.size < this.participants.length - 1) return [];
    // wᵢ = kᵢuᵢ + Σⱼ≠ᵢ (kᵢuⱼ + ρᵢⱼ) − Σ masks used while responding
    let w = mod(round.k * round.u, CURVE_N);
    for (const [, enc] of round.mta2) {
      w = mod(w + paillierDecrypt(this.keyPair, bigFromHex(enc)), CURVE_N);
    }
    for (const [, mask] of round.ownMasksW) {
      w = mod(w - mask, CURVE_N);
    }
    round.ownW = w;
    round.weightsSent = true;
    // Other parties' weights may have ALREADY arrived — advance the
    // inversion in the same breath.
    return [...this.tryAdvanceInversion(roundId), { roundId, from: this.index, kind: "weights", w: bigToHex(w) }];
  }

  /**
   * Advances the masked inversion when BOTH deps are in: the party's own
   * w-share (from the mta2 stage) and every other participant's broadcast
   * weight. Out-of-order delivery may satisfy these in either order, so
   * BOTH the mta2 and weights handlers call this.
   */
  private tryAdvanceInversion(roundId: string): EcdsaRoundMessage[] {
    const round = this.round(roundId);
    if (round.mta3Sent) return [];
    if (round.weights.size < this.participants.length - 1) return [];
    if (round.ownW === undefined) return []; // the mta2 stage hasn't completed
    let w = round.ownW;
    for (const [, value] of round.weights) w = mod(w + value, CURVE_N);
    if (w === 0n) throw new Error("Threshold ECDSA: degenerate nonce (w = 0) — retry");
    const wInv = powCurve(w, CURVE_N - 2n);
    round.c = mod(round.u * wInv, CURVE_N);
    round.ownP = mod(round.c * round.z, CURVE_N);
    round.mta3Sent = true;
    return [{ roundId, from: this.index, kind: "mta3", enc: bigToHex(paillierEncrypt(this.keyPair.publicKey, round.c)) }];
  }

  /** σᵢ = cᵢ·h + r·pᵢ  (pᵢ = cᵢzᵢ + Σⱼ≠ᵢ decrypted MtA halves). */
  private emitPartial(roundId: string): EcdsaRoundMessage[] {
    const round = this.round(roundId);
    if (round.partialSent || !round.c || !round.r || !round.ownP) return [];
    // The pᵢ sum is only complete when BOTH directions of this MtA are done:
    // every mta4 RECEIVED and every mta3 ANSWERED (the responder-side masks
    // live in ownMasksP). A partial emitted short of either drops mask-
    // cancellation terms and poisons the combined signature — and
    // partialSent locks the damage in.
    if (round.mta4.size < this.participants.length - 1) return [];
    if (round.respondedP.size < this.participants.length - 1) return [];
    let p = round.ownP;
    for (const [, enc] of round.mta4) {
      p = mod(p + paillierDecrypt(this.keyPair, bigFromHex(enc)), CURVE_N);
    }
    for (const [, mask] of round.ownMasksP) {
      p = mod(p - mask, CURVE_N);
    }
    const h = mod(bytesToNumberBE(this.digestOf(roundId)), CURVE_N);
    const sigma = mod(round.c * h + round.r * p, CURVE_N);
    round.partialSent = true;
    return [{ roundId, from: this.index, kind: "partial", sigma: bigToHex(sigma) }];
  }

  private digests = new Map<string, Uint8Array>();
  private digestOf(roundId: string): Uint8Array {
    const digest = this.digests.get(roundId);
    if (!digest) throw new Error(`Round ${roundId} has no digest`);
    return digest;
  }

  /** Registers the digest being signed (called by the round opener). */
  setDigest(roundId: string, digest: Uint8Array): void {
    this.digests.set(roundId, digest);
  }

  /** Test/debug access: exchange-set completeness for a round. */
  debugSets(roundId: string): string {
    const round = this.round(roundId);
    const n = this.participants.length - 1;
    return [
      `mta2=${round.mta2.size}/${n}`,
      `maskW=${round.ownMasksW.size}/${n}`,
      `respW=${round.respondedW.size}/${n}`,
      `weights=${round.weights.size}/${n}`,
      `mta4=${round.mta4.size}/${n}`,
      `maskP=${round.ownMasksP.size}/${n}`,
      `respP=${round.respondedP.size}/${n}`,
      `pending=${round.pending.length}`,
    ].join(" ");
  }

  /** Test/debug access: the party's private pieces for a round. */
  debugState(roundId: string): {
    k: bigint; u: bigint; z: bigint; c?: bigint; ownW?: bigint; ownP?: bigint;
    r?: bigint; points: Record<number, string>;
    /** Paillier-decrypted value of each received mta2, keyed by sender. */
    decW: Record<number, string>;
    /** Paillier-decrypted value of each received mta4, keyed by sender. */
    decP: Record<number, string>;
    /** The masks this party used when RESPONDING (mta2/mta4 it sent). */
    masksW: Record<number, string>;
    masksP: Record<number, string>;
  } {
    const round = this.round(roundId);
    const dec = (encs: Map<number, string>) =>
      Object.fromEntries([...encs.entries()].map(([f, e]) => [f, bigToHex(paillierDecrypt(this.keyPair, bigFromHex(e)))]));
    const masks = (m: Map<number, bigint>) => Object.fromEntries([...m.entries()].map(([f, v]) => [f, bigToHex(v)]));
    return {
      k: round.k, u: round.u, z: round.z, c: round.c, ownW: round.ownW, ownP: round.ownP,
      r: round.r, points: Object.fromEntries([...round.points.entries()].map(([f, p]) => [f, hexOf(p).slice(0, 20)])),
      decW: dec(round.mta2), decP: dec(round.mta4),
      masksW: masks(round.ownMasksW), masksP: masks(round.ownMasksP),
    };
  }
}

/** Random value in [0, bound). Bound must be > 0. */
function randomBelowBound(bound: bigint): bigint {
  if (bound <= 0n) throw new Error("Mask bound exhausted — enlarge the Paillier modulus");
  const bytes = new Uint8Array(Math.ceil(bound.toString(2).length / 8) + 8);
  for (;;) {
    crypto.getRandomValues(bytes);
    let value = 0n;
    for (const b of bytes) value = (value << 8n) | BigInt(b);
    const candidate = value % bound;
    if (candidate >= 0n) return candidate;
  }
}

function powCurve(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let b = ((base % CURVE_N) + CURVE_N) % CURVE_N;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % CURVE_N;
    b = (b * b) % CURVE_N;
    e >>= 1n;
  }
  return result;
}

/**
 * Drives a full round among in-process parties (tests and the in-process
 * council transport). Returns the combined 64-byte signature over `digest`
 * that verifies under the identity public key — computed by no one.
 */
export function runThresholdEcdsa(
  parties: ThresholdEcdsaParty[],
  digest: Uint8Array,
  roundId = `te-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`,
): ThresholdEcdsaResult {
  if (parties.length < 2) throw new Error("Threshold ECDSA needs at least two participants");
  const byIndex = new Map(parties.map((p) => [p.index, p]));
  const queue: EcdsaRoundMessage[] = [];
  for (const party of parties) {
    party.setDigest(roundId, digest);
    queue.push(...party.startRound(roundId));
  }

  const partials = new Map<number, string>();
  const announced = new Map<number, Uint8Array>();
  let guard = 0;
  for (;;) {
    if (guard++ > 100_000) throw new Error("Threshold ECDSA round did not converge");
    const message = queue.shift();
    if (!message) {
      throw new Error("Threshold ECDSA round stalled — a participant never completed its phase");
    }
    // The coordinator observes every broadcast (it is also a participant).
    if (message.kind === "announce") {
      announced.set(message.from, pointFromHex(message.R));
      if (announced.size === parties.length) {
        let sum = secp256k1.ProjectivePoint.ZERO;
        for (const [, point] of announced) {
          sum = sum.add(secp256k1.ProjectivePoint.fromHex(hexOf(point)));
        }
        void sum;
      }
    }
    if (message.kind === "partial") {
      partials.set(message.from, message.sigma);
      if (partials.size === parties.length) {
        let sigma = 0n;
        for (const [, value] of partials) sigma = mod(sigma + bigFromHex(value), CURVE_N);
        let sum = secp256k1.ProjectivePoint.ZERO;
        for (const [, point] of announced) {
          sum = sum.add(secp256k1.ProjectivePoint.fromHex(hexOf(point)));
        }
        const r = mod(sum.x, CURVE_N);
        if (r === 0n) throw new Error("Threshold ECDSA: r = 0 — retry the round");
        const s = sigma > CURVE_N / 2n ? CURVE_N - sigma : sigma;
        if (s === 0n) throw new Error("Threshold ECDSA: s = 0 — retry the round");
        const signature = new Uint8Array(64);
        signature.set(scalarToBytes(r), 0);
        signature.set(scalarToBytes(s), 32);
        return { signature, r, s };
      }
    }
    const recipient = "to" in message && message.to !== undefined ? byIndex.get(message.to) : undefined;
    if (recipient) {
      queue.push(...recipient.handle(message));
      continue;
    }
    for (const party of parties) {
      if (party.index === message.from) continue;
      queue.push(...party.handle(message));
    }
  }
}

/** sha256 of the challenge — the same pre-image the local signer uses. */
export function ecdsaDigest(message: Uint8Array): Uint8Array {
  return sha256(message);
}

/** Verifies a compact signature against a public point (noble semantics). */
export function verifyEcdsaCompact(
  signature: Uint8Array,
  digest: Uint8Array,
  identityPubkey: Uint8Array,
): boolean {
  return secp256k1.verify(signature, digest, identityPubkey, { prehash: false });
}
