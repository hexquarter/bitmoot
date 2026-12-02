import type { Event } from "nostr-tools";
import { Kind, publishTo, query, relays, tagValue } from "../nostr.ts";
import type { CouncilState, QuorumContext } from "./committee.ts";
import { pointToHex } from "./committee.ts";
import {
  combineDeliveries,
  sumCommitments,
  verifyShare,
  type ReshareDelivery,
  type SeedShare,
} from "./shamir.ts";
import type { CouncilChange, RotationPlan } from "./reshare.ts";
import { planCouncilChange } from "./reshare.ts";
import { nextCouncilState, type ReshareCommitment } from "./reshare.ts";

/**
 * Member rotation over Nostr.
 *
 * Every step is a signed relay event, so the ceremony is auditable and any
 * device can reconstruct what happened:
 *
 *  1. Coordinator publishes `CouncilRequest` (30083) with op "reshare" and
 *     the full rotation plan as its detail.
 *  2. Contributors answer by publishing `CouncilReshareCommitment` (30085,
 *     public) and one NIP-44 encrypted `CouncilReshareDelivery` (30086) per
 *     new member.
 *  3. New members assemble their share from the encrypted deliveries,
 *     verify it against the summed commitments, and confirm with
 *     `CouncilReshareAck` (30087).
 *  4. The coordinator publishes the next `CouncilConfig` (30082). Every
 *     device adopts the new generation; the old one's shares are dead.
 */

export interface CouncilNostrDevice {
  signer: {
    pubkey: string;
    signEvent(template: { kind: number; tags: string[][]; content: string; created_at?: number }): Promise<Event>;
    nip44EncryptTo(pubkey: string, plaintext: string): Promise<string>;
    nip44DecryptFrom(pubkey: string, payload: string): Promise<string>;
  };
  /** This device's share of the current generation. */
  share: SeedShare;
  state: CouncilState;
}

export interface RotationRequestContent {
  v: 1;
  ceremonyId: string;
  fromGeneration: number;
  contributors: { npub: string; index: number }[];
  nextMembers: { npub: string; index: number }[];
  newThreshold: number;
}

export function encodePlanDetail(plan: RotationPlan): string {
  const detail: RotationRequestContent = {
    v: 1,
    ceremonyId: plan.ceremonyId,
    fromGeneration: plan.fromGeneration,
    contributors: plan.contributors,
    nextMembers: plan.nextMembers,
    newThreshold: plan.newThreshold,
  };
  return JSON.stringify(detail);
}

export function parsePlanDetail(
  context: QuorumContext,
  state: CouncilState,
): RotationPlan | null {
  if (!context.detail) return null;
  try {
    const detail = JSON.parse(context.detail) as RotationRequestContent;
    if (detail.v !== 1 || detail.fromGeneration !== state.generation) return null;
    return {
      ceremonyId: detail.ceremonyId,
      fromGeneration: detail.fromGeneration,
      contributors: detail.contributors,
      leaving: [],
      nextMembers: detail.nextMembers,
      newThreshold: detail.newThreshold,
    };
  } catch {
    return null;
  }
}

/** Coordinator step 1: announce the rotation. */
export async function announceCouncilRotation(
  coordinator: { signer: CouncilNostrDevice["signer"] },
  state: CouncilState,
  change: CouncilChange,
  availableMembers: string[],
  relayUrls?: string[],
): Promise<RotationPlan> {
  const plan = planCouncilChange(state, change, availableMembers);
  await publishTo(relayUrls ?? relays(), 
    await coordinator.signer.signEvent({
      kind: Kind.CouncilRequest,
      tags: [
        ["d", plan.ceremonyId],
        ...plan.contributors.map((c) => ["p", c.npub]),
        ...plan.nextMembers.map((m) => ["p", m.npub]),
      ],
        content: JSON.stringify({
          v: 1,
          requestId: plan.ceremonyId,
          op: "reshare",
          detail: encodePlanDetail(plan),
          generation: state.generation,
          need: plan.newThreshold,
        }),
      }),
  );
  return plan;
}

/** Contributor step 2: publish commitments + encrypted deliveries. */
export async function runRotationContributor(
  contributor: CouncilNostrDevice,
  requestEvent: Event,
  relayUrls?: string[],
): Promise<void> {
  const context = JSON.parse(requestEvent.content) as {
    requestId: string;
    op: string;
    detail: string;
  };
  const plan = parsePlanDetail(
    { op: context.op, detail: context.detail },
    contributor.state,
  );
  if (!plan) return;
  if (!plan.contributors.some((c) => c.npub === contributor.signer.pubkey)) return;

  // The device's own builder (reshare.ts builds against its share).
  const { contributeToRotation } = await import("./reshare.ts");
  const member = {
    npub: contributor.signer.pubkey,
    shareOf: () => contributor.share,
  };
  const { commitment, deliveries } = contributeToRotation(member, plan, contributor.state);

  await publishTo(
    relayUrls ?? relays(),
    await contributor.signer.signEvent({
      kind: Kind.CouncilReshareCommitment,
      tags: [
        ["e", requestEvent.id],
        ["d", plan.ceremonyId],
        ...plan.nextMembers.map((m) => ["p", m.npub]),
      ],
      content: JSON.stringify({
        v: 1,
        ceremonyId: plan.ceremonyId,
        fromIndex: commitment.fromIndex,
        c1: commitment.commitments.c1.map(pointToHex),
        c2: commitment.commitments.c2.map(pointToHex),
      }),
    }),
  );

  for (const { toNpub, delivery } of deliveries) {
    const ciphertext = await contributor.signer.nip44EncryptTo(
      toNpub,
      JSON.stringify({
        v: 1,
        ceremonyId: plan.ceremonyId,
        fromIndex: delivery.fromIndex,
        v1: toHex(delivery.v1),
        v2: toHex(delivery.v2),
      }),
    );
    await publishTo(
      relayUrls ?? relays(),
      await contributor.signer.signEvent({
        kind: Kind.CouncilReshareDelivery,
        tags: [
          ["e", requestEvent.id],
          ["d", plan.ceremonyId],
          ["p", toNpub],
        ],
        content: ciphertext,
      }),
    );
  }
}

export interface AssembledRotation {
  share: SeedShare;
  nextState: CouncilState;
}

/**
 * New-member step 3: collect commitments and deliveries for the ceremony,
 * assemble the next-generation share, and confirm with an ack event.
 */
export async function runRotationJoiner(
  joiner: CouncilNostrDevice,
  requestEvent: Event,
  options?: { timeoutMs?: number; relayUrls?: string[] },
): Promise<AssembledRotation> {
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const context = JSON.parse(requestEvent.content) as {
    requestId: string;
    op: string;
    detail: string;
  };
  const plan = parsePlanDetail({ op: context.op, detail: context.detail }, joiner.state);
  if (!plan) throw new Error("Not a rotation this device understands");
  const myIndex = plan.nextMembers.find((m) => m.npub === joiner.signer.pubkey)?.index;
  if (!myIndex) throw new Error("This device is not in the next council");

  const deadline = Date.now() + timeoutMs;
  const commitments = new Map<number, ReshareCommitment>();
  const deliveries = new Map<number, ReshareDelivery>();

  while (
    Date.now() < deadline &&
    (commitments.size < plan.newThreshold ||
      [...commitments.keys()].some((from) => !deliveries.has(from)))
  ) {
    const [commitmentEvents, deliveryEvents] = await Promise.all([
      query({ kinds: [Kind.CouncilReshareCommitment], "#d": [plan.ceremonyId] }, 3_000, options?.relayUrls),
      query(
        {
          kinds: [Kind.CouncilReshareDelivery],
          "#d": [plan.ceremonyId],
          "#p": [joiner.signer.pubkey],
        },
        3_000,
        options?.relayUrls,
      ),
    ]);
    for (const event of commitmentEvents) {
      const parsed = JSON.parse(event.content) as {
        ceremonyId: string;
        fromIndex: number;
        c1: string[];
        c2: string[];
      };
      if (parsed.ceremonyId !== plan.ceremonyId) continue;
      if (!plan.contributors.some((c) => c.index === parsed.fromIndex)) continue;
      if (commitments.has(parsed.fromIndex)) continue;
      commitments.set(parsed.fromIndex, {
        ceremonyId: parsed.ceremonyId,
        fromIndex: parsed.fromIndex,
        fromNpub: event.pubkey,
        commitments: { c1: parsed.c1.map(hexToBytes), c2: parsed.c2.map(hexToBytes) },
      });
    }
    if (process.env.COUNCIL_DEBUG) {
      console.log(
        `[joiner ${joiner.signer.pubkey.slice(0, 8)}] poll: ${commitmentEvents.length} commitments, ${deliveryEvents.length} deliveries`,
      );
    }
    for (const event of deliveryEvents) {
      // NOTE: a continuing member's SELF-delivery (contributor X -> member X)
      // is authored by this device's own key and is required — decryption
      // (below) is what proves authenticity.
      try {
        const parsed = JSON.parse(
          await joiner.signer.nip44DecryptFrom(event.pubkey, event.content),
        ) as { ceremonyId: string; fromIndex: number; v1: string; v2: string };
        if (parsed.ceremonyId !== plan.ceremonyId) continue;
        if (process.env.COUNCIL_DEBUG) {
          console.log(
            `[joiner ${joiner.signer.pubkey.slice(0, 8)}] delivery event ${event.id.slice(0, 8)} from ${event.pubkey.slice(0, 8)} parsed.fromIndex=${parsed.fromIndex}`,
          );
        }
        if (deliveries.has(parsed.fromIndex)) continue;
        deliveries.set(parsed.fromIndex, {
          fromIndex: parsed.fromIndex,
          v1: hexToBytes(parsed.v1),
          v2: hexToBytes(parsed.v2),
        });
      } catch (error) {
        if (process.env.COUNCIL_DEBUG) {
          console.log(
            `[joiner ${joiner.signer.pubkey.slice(0, 8)}] delivery decrypt failed (from ${event.pubkey.slice(0, 8)}):`,
            String(error).slice(0, 90),
          );
        }
      }
    }
    const enough = [...commitments.values()]
      .slice(0, plan.newThreshold)
      .every((c) => deliveries.has(c.fromIndex)) && commitments.size >= plan.newThreshold;
    if (enough) break;
    await new Promise((r) => setTimeout(r, 800));
  }

  const received = [...commitments.values()].slice(0, plan.newThreshold);
  for (const c of received) {
    if (!deliveries.has(c.fromIndex)) {
      throw new Error(`No encrypted delivery from contributor ${c.fromIndex}`);
    }
  }
  const assembled = assembleFrom(
    plan,
    received,
    received.map((c) => deliveries.get(c.fromIndex)!),
    myIndex,
  );

  await publishTo(
    options?.relayUrls ?? relays(),
    await joiner.signer.signEvent({
      kind: Kind.CouncilReshareAck,
      tags: [["d", plan.ceremonyId]],
      content: JSON.stringify({ v: 1, ceremonyId: plan.ceremonyId, npub: joiner.signer.pubkey }),
    }),
  );
  return assembled;
}

function assembleFrom(
  plan: RotationPlan,
  received: ReshareCommitment[],
  deliveries: ReshareDelivery[],
  myIndex: number,
): AssembledRotation {
  const nextCommitments = sumCommitments(received.map((r) => r.commitments));
  const share = combineDeliveries(deliveries, myIndex, plan.newThreshold, nextCommitments);
  if (!verifyShare(share, nextCommitments)) {
    throw new Error("Assembled share fails verification against the new commitments");
  }
  const nextState: CouncilState = {
    version: 1,
    generation: plan.fromGeneration + 1,
    threshold: plan.newThreshold,
    members: plan.nextMembers,
    commitments: {
      c1: nextCommitments.c1.map(pointToHex),
      c2: nextCommitments.c2.map(pointToHex),
    },
    createdAt: Date.now(),
  };
  return { share, nextState };
}

/** Coordinator step 4: wait for acks, then publish the next council config. */
export async function finalizeCouncilRotation(
  coordinator: { signer: CouncilNostrDevice["signer"] },
  state: CouncilState,
  plan: RotationPlan,
  options?: { timeoutMs?: number; relayUrls?: string[] },
): Promise<CouncilState> {
  const timeoutMs = options?.timeoutMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;
  const acked = new Set<string>();
  while (Date.now() < deadline && acked.size < plan.nextMembers.length) {
    const acks = await query(
      { kinds: [Kind.CouncilReshareAck], "#d": [plan.ceremonyId] },
      3_000,
      options?.relayUrls,
    );
    for (const ack of acks) {
      const npub = tagValue(ack, "p") ?? ackNpub(ack);
      if (npub) acked.add(npub);
    }
    if (acked.size < plan.nextMembers.length) {
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  const missing = plan.nextMembers.filter((m) => !acked.has(m.npub));
  if (missing.length) {
    throw new Error(`Rotation incomplete: ${missing.length} member(s) never confirmed`);
  }

  // Re-read the published commitments so the finalize is independent of the
  // coordinator's own device state.
  const commitmentEvents = await query(
    { kinds: [Kind.CouncilReshareCommitment], "#d": [plan.ceremonyId] },
    5_000,
    options?.relayUrls,
  );
  const parsed = commitmentEvents
    .map((event) => JSON.parse(event.content) as {
      ceremonyId: string;
      fromIndex: number;
      c1: string[];
      c2: string[];
    })
    .filter((c) => c.ceremonyId === plan.ceremonyId)
    .slice(0, plan.newThreshold);
  const nextState = nextCouncilState(
    state,
    plan,
    parsed.map((c) => ({
      ceremonyId: c.ceremonyId,
      fromIndex: c.fromIndex,
      fromNpub: "",
      commitments: { c1: c.c1.map(hexToBytes), c2: c.c2.map(hexToBytes) },
    })),
  );
  await publishTo(
    options?.relayUrls ?? relays(),
    await coordinator.signer.signEvent({
      kind: Kind.CouncilConfig,
      tags: [["d", "council"]],
      content: JSON.stringify(nextState),
    }),
  );
  return nextState;
}

function ackNpub(ack: Event): string | null {
  try {
    const parsed = JSON.parse(ack.content) as { npub?: string };
    return parsed.npub ?? null;
  } catch {
    return null;
  }
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export type { ReshareCommitment, ReshareDelivery, SeedShare, CouncilChange };
