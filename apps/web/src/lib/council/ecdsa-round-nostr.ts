import type { Event } from "nostr-tools";
import { Kind, publishTo, query, relays } from "../nostr.ts";
import { CURVE_N, lagrangeCoefficients, scalarFromBytes, scalarToBytes } from "./shamir.ts";
import { mod } from "@noble/curves/abstract/modular";
import {
  ThresholdEcdsaParty,
  runThresholdEcdsa,
  type EcdsaRoundMessage,
} from "./threshold-ecdsa.ts";
import type { PaillierKeyPair } from "./paillier.ts";
export type { EcdsaRoundMessage, PaillierKeyPair };

/**
 * The Nostr wire layer for threshold rounds — the bridge between the pure
 * protocol state machines (threshold-ecdsa.ts) and the council's event
 * kinds. The same shapes carry the COORDINATOR's rounds and a device's
 * self-coordinated rounds, so a round opened by either is answerable by
 * every member device.
 *
 * Wire shapes (all events carry the round id in both `e` and `d` tags):
 *   - kind 30083 (CouncilRequest), op "ecdsa_round": opens a round. detail =
 *     JSON {roundId, digestHex, participants: number[], identityPubkeyHex}.
 *     `p` tags point at the council member set; `expiresAt` bounds the window.
 *   - kind 30084 (CouncilResponse), broadcast round messages: content = JSON
 *     EcdsaRoundMessage (the announce's Paillier key, MtA ciphertexts —
 *     already encrypted under their recipient's Paillier key — and the
 *     additive partials). Nothing here is key material.
 *   - kind 30088 (CouncilRoundResult): the combined signature, published by
 *     whoever combined (a member device or the coordinator service).
 *
 * The coordinator is a dumb combiner: it relays and sums what members
 * broadcast, and can never decrypt the MtA traffic or learn the key.
 */

export const ECDSA_ROUND_OP = "ecdsa_round";

export interface EcdsaRoundRequestDetail {
  roundId: string;
  /** The 32-byte ECDSA digest, hex. */
  digestHex: string;
  /** The participant share indices (Lagrange set). */
  participants: number[];
  /** The identity public key, hex — the round's verification anchor. */
  identityPubkeyHex: string;
}

/** Identifies an ECDSA round request event. */
export function parseEcdsaRoundRequest(event: Event): EcdsaRoundRequestDetail | null {
  try {
    const content = JSON.parse(event.content) as { op: string; detail?: string };
    if (!content.detail) return null;
    const detail = JSON.parse(content.detail) as EcdsaRoundDetail & EcdsaRoundRequestDetail;
    // The op is the POLICY op (sign_ecdsa_auth / payment ops) — membership in
    // a round is decided by the detail's shape, the policy decides the rest.
    if (!detail.roundId || !detail.digestHex || !detail.participants?.length) return null;
    return detail;
  } catch {
    return null;
  }
}

interface EcdsaRoundDetail {
  requestId: string;
}

/** Wire codec: protocol message ↔ Nostr event content. */
export function roundMessageToEvent(
  signer: {
    signEvent(template: { kind: number; tags: string[][]; content: string; created_at?: number }): Promise<Event>;
  },
  message: EcdsaRoundMessage,
): Promise<Event> {
  return signer.signEvent({
    kind: Kind.CouncilResponse,
    created_at: Math.floor(Date.now() / 1000),
    // NOTE: no `e` tag — strfry validates `e` values as 64-hex event ids and
    // rejects round ids ("unexpected size for fixed-size tag"). Kind 30084 is
    // PARAMETERIZED-REPLACEABLE (NIP-33): all round messages once shared one
    // `d` tag, so every new message REPLACED the previous one on strict
    // relays (the DO/late-joiners lost announces and MtA traffic). Each
    // message now gets a UNIQUE d tag and a `round` tag for round-scoped
    // addressing (queries use `#round`).
    tags: [
      ["d", `${message.roundId}:${message.from}:${message.kind}:${Date.now()}`],
      ["round", message.roundId],
    ],
    content: JSON.stringify({ v: 1, ...message }),
  });
}

export function eventToRoundMessage(event: Event): EcdsaRoundMessage | null {
  try {
    const parsed = JSON.parse(event.content) as { v: number } & EcdsaRoundMessage;
    // The d tag is `${roundId}:${from}:${kind}:${ts}` (NIP-33 replacement
    // protection) — the message's roundId is its first segment.
    const dTag = event.tags.find((t) => t[0] === "d")?.[1] ?? "";
    if (parsed.v !== 1 || !parsed.kind || !dTag.startsWith(`${parsed.roundId}:`)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Member-side participation: feeds a round message to this device's party
 * and publishes its responses. `partyFor` owns the per-device party cache
 * (the caller keeps one party per round; parties are built when the round
 * request names this member).
 */
export async function participateInEcdsaRound(params: {
  signer: {
    pubkey: string;
    signEvent(template: { kind: number; tags: string[][]; content: string; created_at?: number }): Promise<Event>;
  };
  /** This member's purpose-0 share (raw scalar) and share index. */
  identityShare: { index: number; v: Uint8Array };
  detail: EcdsaRoundRequestDetail;
  /** An existing party for this round, if the device already joined. */
  party?: ThresholdEcdsaParty;
  /** Pre-warmed Paillier key (avoids blocking keygen mid-round). */
  keyPair?: import("./paillier.ts").PaillierKeyPair;
  /** Publishes the given protocol messages to the relays. */
  publish: (messages: EcdsaRoundMessage[]) => Promise<void>;
}): Promise<ThresholdEcdsaParty | null> {
  const { detail } = params;
  if (!detail.participants.includes(params.identityShare.index)) return null;
  const party =
    params.party ??
    new ThresholdEcdsaParty(params.identityShare.index, params.identityShare, detail.participants, params.keyPair);
  party.setDigest(detail.roundId, hexToBytesLocal(detail.digestHex));
  const pending = party.startRound(detail.roundId);
  await params.publish(pending);
  return party;
}

function hexToBytesLocal(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Device side, self-coordinated: publishes the round request, drives its own
 * party, collects the M partials from the relays, combines, and verifies.
 * Runs only when the device's member policy approves the context.
 */
export async function runEcdsaRoundSelfCoordinated(params: {
  signer: {
    pubkey: string;
    signEvent(template: { kind: number; tags: string[][]; content: string; created_at?: number }): Promise<Event>;
  };
  identityShare: { index: number; v: Uint8Array } | null;
  identityPubkey: Uint8Array;
  councilPubkeys: string[];
  need: number;
  digest: Uint8Array;
  contextOp: string;
  contextDetail?: string;
  relayUrls?: string[];
  timeoutMs?: number;
}): Promise<Uint8Array> {
  const relayUrls = params.relayUrls ?? relays();
  const roundId = `ec-${Date.now().toString(36)}-${params.signer.pubkey.slice(0, 8)}`;
  const expiresAt = Date.now() + (params.timeoutMs ?? 60_000);

  // Deterministic participant selection: rotate through the size-M subsets
  // of the council in index order until one completes.
  const allIndices = params.councilPubkeys.map((_, i) => i + 1);
  const subsets = combinationsOfSize(allIndices, params.need);
  if (params.identityShare && !params.identityShare.index) {
    // An identity share without a valid index cannot join any set.
    params.identityShare = null;
  }

  for (const participants of subsets) {
    const detail: EcdsaRoundRequestDetail = {
      roundId: `${roundId}-${participants.join("")}`,
      digestHex: Array.from(params.digest).map((b) => b.toString(16).padStart(2, "0")).join(""),
      participants,
      identityPubkeyHex: hexOf(params.identityPubkey),
    };
    try {
      return await runOneRound(params, detail, expiresAt, relayUrls);
    } catch (error) {
      if (Date.now() > expiresAt) throw error;
      // Try the next subset (a member of this set was offline/unwilling).
      continue;
    }
  }
  throw new Error(`Quorum refused: no ${params.need}-member subset completed the round for "${params.contextOp}"`);
}

async function runOneRound(
  params: Parameters<typeof runEcdsaRoundSelfCoordinated>[0],
  detail: EcdsaRoundRequestDetail,
  expiresAt: number,
  relayUrls: string[],
): Promise<Uint8Array> {
  const roundTag = detail.roundId;
  // 1. Announce the round to the council.
  const request = await params.signer.signEvent({
    kind: Kind.CouncilRequest,
    tags: [
      ["d", roundTag],
      ...params.councilPubkeys.map((p) => ["p", p]),
    ],
    content: JSON.stringify({
      v: 1,
      requestId: roundTag,
      op: ECDSA_ROUND_OP,
      detail: JSON.stringify(detail),
      expiresAt,
    }),
  });
  await publishTo(relayUrls, request);

  // 2. Drive our own party (when this device is in the participant set) and
  //    collect round messages from the relays until M partials are in.
  const myParty = params.identityShare && detail.participants.includes(params.identityShare.index)
    ? await participateInEcdsaRound({
        signer: params.signer,
        identityShare: params.identityShare,
        detail,
        publish: async (messages) => {
          for (const message of messages) {
            await publishTo(relayUrls, await roundMessageToEvent(params.signer, message));
          }
        },
      })
    : null;

  const partials = new Map<number, string>();
  const announces = new Map<number, { R: string; pk: string }>();
  const seen = new Set<string>();
  const deadline = Math.min(expiresAt, Date.now() + 45_000);
  // strfry does not index custom tag names ("#round" queries return nothing)
  // — collect by authors (the council's pubkeys) and filter by roundId in
  // code (the parser handles it).
  while (Date.now() < deadline) {
    const events = await query(
      { kinds: [Kind.CouncilResponse], authors: params.councilPubkeys },
      3_000,
      relayUrls,
    );
    // Ascending + announces-first: a party's mta1/mta3 handlers reference the
    // sender's announce, so replays must be fed in protocol order.
    const kindRank = (e: Event): number => (eventToRoundMessage(e)?.kind === "announce" ? 0 : 1);
    events.sort((a, b) => a.created_at - b.created_at || kindRank(a) - kindRank(b));
    for (const event of events) {
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      const message = eventToRoundMessage(event);
      if (!message || message.roundId !== roundTag) continue;
      if (message.kind === "announce") announces.set(message.from, { R: message.R, pk: message.pk });
      if (message.kind === "partial") partials.set(message.from, message.sigma);
      // Feed every message to our party; publish whatever it answers.
      if (myParty && message.from !== params.identityShare!.index) {
        const responses = myParty.handle(message);
        for (const response of responses) {
          await publishTo(relayUrls, await roundMessageToEvent(params.signer, response));
          if (response.kind === "announce") announces.set(response.from, { R: response.R, pk: response.pk });
          if (response.kind === "partial") partials.set(response.from, response.sigma);
        }
      }
    }
    if (partials.size >= detail.participants.length) break;
    await sleep(500);
  }
  if (partials.size < detail.participants.length) {
    throw new Error(
      `Quorum refused: ${partials.size}/${detail.participants.length} partials for "${params.contextOp}"`,
    );
  }

  // 4. Combine + verify.
  let sigma = 0n;
  for (const [, value] of partials) sigma = mod(sigma + BigInt("0x" + value), CURVE_N);
  let Rsum = secp256k1.ProjectivePoint.ZERO;
  for (const [, announce] of announces) {
    Rsum = Rsum.add(secp256k1.ProjectivePoint.fromHex(announce.R));
  }
  const r = mod(Rsum.x, CURVE_N);
  const s = sigma > CURVE_N / 2n ? CURVE_N - sigma : sigma;
  const signature = new Uint8Array(64);
  signature.set(scalarToBytes(r), 0);
  signature.set(scalarToBytes(s), 32);
  const valid = secp256k1.verify(signature, hexToBytesLocal(detail.digestHex), params.identityPubkey, {
    prehash: false,
  });
  if (!valid) throw new Error("Threshold ECDSA round produced an invalid signature");
  return signature;
}

function roundReady(party: ThresholdEcdsaParty, roundId: string): boolean {
  void party;
  void roundId;
  return true;
}

import { secp256k1 } from "@noble/curves/secp256k1";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function hexOf(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** All size-k combinations of the set, in index order (deterministic). */
function combinationsOfSize(set: number[], k: number): number[][] {
  const out: number[][] = [];
  const current: number[] = [];
  const walk = (start: number): void => {
    if (current.length === k) {
      out.push([...current]);
      return;
    }
    for (let i = start; i < set.length; i++) {
      current.push(set[i]);
      walk(i + 1);
      current.pop();
    }
  };
  walk(0);
  return out;
}

export { runThresholdEcdsa };
