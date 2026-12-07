import type { Event } from "nostr-tools";
import { Kind, publishTo, query, relays } from "../nostr.ts";
import { pointToHex, type CouncilState } from "./committee.ts";
import {
  assembleDkgMemberShare,
  createDkgContribution,
  dkgPurposeMaterial,
  DKG_PURPOSES,
  type DkgContribution,
} from "./dkg.ts";
import {
  buildScalarResharePackage,
  combineScalarDeliveries,
  scalarDeliveryFor,
  sumScalarCommitments,
  verifyScalarShare,
  type ScalarCommitments,
  type ScalarShare,
} from "./threshold-derive.ts";

/**
 * The DKG ceremony over Nostr — wallet creation WITHOUT a dealer, plus
 * purpose-key rotation for v2 wallets.
 *
 * Creation (all council members' devices participate — a one-time founding
 * ceremony):
 *   1. The initiator publishes a CouncilRequest (30083) with op "dkg_create"
 *      and the founding member list as its detail.
 *   2. Every member publishes ONE addressable DkgContribution (30089):
 *      per purpose key, public Feldman commitments + every recipient's piece
 *      NIP-44 encrypted to them.
 *   3. Every member assembles their purpose shares from the events (verify
 *      each piece, then sum) — no one ever holds any full key.
 *   4. The initiator derives the purpose material PUBLICLY (summed
 *      commitments, ceremony-bound chain codes) and publishes the
 *      CouncilConfig (30082): purposes only, NO seed commitments.
 *
 * Rotation for v2 wallets reuses the reshare ceremony's event kinds with a
 * per-purpose `d` tag: contributors share λᵢ·share with fresh polynomials,
 * recipients assemble, the coordinator publishes the next generation. The
 * key (and its commitments) never change — only who holds shares.
 */

export interface DkgNostrDevice {
  signer: {
    pubkey: string;
    signEvent(template: { kind: number; tags: string[][]; content: string; created_at?: number }): Promise<Event>;
    nip44EncryptTo(pubkey: string, plaintext: string): Promise<string>;
    nip44DecryptFrom(pubkey: string, payload: string): Promise<string>;
  };
}

export interface DkgPlan {
  ceremonyId: string;
  npubs: string[];
  threshold: number;
  network: string;
}

/** Progress updates while a device works through the founding ceremony — the UI renders them as a wizard. */
export type DkgProgress =
  | { step: "prepare"; members: number }
  | { step: "generate"; purposes: number; members: number }
  | { step: "encrypt"; purpose: number; purposes: number; recipient: number; members: number }
  | { step: "sign" }
  | { step: "publish" }
  | { step: "collect"; received: number; total: number }
  | { step: "assemble"; purpose: number; purposes: number }
  | { step: "finalize" };

export type DkgProgressCallback = (progress: DkgProgress) => void;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hexStr: string): Uint8Array {
  const out = new Uint8Array(hexStr.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hexStr.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// ─── creation ───────────────────────────────────────────────────────────────

/** Step 1: the initiator announces the founding ceremony. */
export async function announceDkgCreation(
  initiator: DkgNostrDevice,
  plan: { npubs: string[]; threshold: number; network: string },
): Promise<{ plan: DkgPlan; requestEvent: Event }> {
  const ceremonyId = `dkg-${Date.now().toString(36)}-${initiator.signer.pubkey.slice(0, 8)}`;
  const full: DkgPlan = { ceremonyId, ...plan };
  const requestEvent = await initiator.signer.signEvent({
    kind: Kind.CouncilRequest,
    tags: [
      ["d", ceremonyId],
      ...full.npubs.map((npub) => ["p", npub]),
    ],
    content: JSON.stringify({
      v: 1,
      requestId: ceremonyId,
      op: "dkg_create",
      detail: JSON.stringify(full),
      generation: 0,
      need: full.threshold,
    }),
  });
  await publishTo(relays(), requestEvent);
  return { plan: full, requestEvent };
}

/** Step 2: a member publishes their randomness, split to every member. */
export async function runDkgContributor(
  device: DkgNostrDevice,
  requestEvent: Event,
  npubs: string[],
  threshold: number,
  relayUrls?: string[],
  onProgress?: DkgProgressCallback,
): Promise<void> {
  const parsed = JSON.parse(requestEvent.content) as { op: string; detail: string };
  if (parsed.op !== "dkg_create") return;
  const plan = JSON.parse(parsed.detail) as DkgPlan;
  if (!plan.npubs.includes(device.signer.pubkey)) return;

  onProgress?.({ step: "generate", purposes: DKG_PURPOSES.length, members: plan.npubs.length });
  const indices = plan.npubs.map((_, i) => i + 1);
  const contribution = createDkgContribution(
    indices[plan.npubs.indexOf(device.signer.pubkey)],
    indices,
    threshold,
  );
  const purposes: Record<number, { commitments: string[]; deliveries: Record<string, string> }> = {};
  for (const purpose of DKG_PURPOSES) {
    const purposeIdx = DKG_PURPOSES.indexOf(purpose);
    const pkg = contribution.purposes[purpose];
    const deliveries: Record<string, string> = {};
    for (const [recipientIndex, piece] of pkg.deliveries) {
      onProgress?.({
        step: "encrypt",
        purpose: purposeIdx,
        purposes: DKG_PURPOSES.length,
        recipient: recipientIndex,
        members: plan.npubs.length,
      });
      const recipient = plan.npubs[recipientIndex - 1];
      deliveries[recipient] = await device.signer.nip44EncryptTo(
        recipient,
        JSON.stringify({ v: 1, ceremonyId: plan.ceremonyId, piece: bytesToHex(piece) }),
      );
    }
    purposes[purpose] = { commitments: pkg.commitments.c.map(bytesToHex), deliveries };
  }

  onProgress?.({ step: "sign" });
  const event = await device.signer.signEvent({
    kind: Kind.CouncilDkgContribution,
    tags: [["e", requestEvent.id], ["d", plan.ceremonyId]],
    content: JSON.stringify({ v: 1, ceremonyId: plan.ceremonyId, purposes }),
  });
  onProgress?.({ step: "publish" });
  await publishTo(relayUrls ?? relays(), event);
}

/** Fetches the ceremony's contribution events (one per member, deduplicated). */
async function fetchDkgContributions(
  ceremonyId: string,
  npubs: string[],
  options?: { timeoutMs?: number; relayUrls?: string[]; onProgress?: DkgProgressCallback },
): Promise<Map<string, { event: Event; purposes: Record<number, { commitments: string[]; deliveries: Record<string, string> }> }>> {
  const deadline = Date.now() + (options?.timeoutMs ?? 30_000);
  const byNpub = new Map<string, { event: Event; purposes: Record<number, { commitments: string[]; deliveries: Record<string, string> }> }>();
  while (Date.now() < deadline && byNpub.size < npubs.length) {
    const events = await query(
      { kinds: [Kind.CouncilDkgContribution], "#d": [ceremonyId] },
      3_000,
      options?.relayUrls,
    );
    for (const event of events) {
      if (byNpub.has(event.pubkey)) continue;
      try {
        const parsed = JSON.parse(event.content) as {
          v: number;
          ceremonyId: string;
          purposes: Record<number, { commitments: string[]; deliveries: Record<string, string> }>;
        };
        if (parsed.v !== 1 || parsed.ceremonyId !== ceremonyId) continue;
        byNpub.set(event.pubkey, { event, purposes: parsed.purposes });
      } catch {
        /* not a valid contribution */
      }
    }
    options?.onProgress?.({ step: "collect", received: byNpub.size, total: npubs.length });
    if (byNpub.size < npubs.length) await new Promise((r) => setTimeout(r, 500));
  }
  return byNpub;
}

/**
 * Step 3: a member assembles their purpose shares from the relay — verify
 * every piece against its contributor's commitments, then sum. The member
 * never holds (and cannot hold) any full key.
 */
export async function assembleDkgMemberFromRelay(
  device: DkgNostrDevice,
  plan: DkgPlan,
  options?: { timeoutMs?: number; relayUrls?: string[]; onProgress?: DkgProgressCallback },
): Promise<{ purposeShares: Map<number, ScalarShare>; purposes: CouncilState["purposes"] }> {
  const byNpub = await fetchDkgContributions(plan.ceremonyId, plan.npubs, options);
  if (byNpub.size < plan.npubs.length) {
    throw new Error(`DKG ceremony incomplete: ${byNpub.size}/${plan.npubs.length} contributions`);
  }
  const myIndex = plan.npubs.indexOf(device.signer.pubkey) + 1;
  const purposeShares = new Map<number, ScalarShare>();
  const purposes: NonNullable<CouncilState["purposes"]> = {};
  for (const purpose of DKG_PURPOSES) {
    options?.onProgress?.({ step: "assemble", purpose: DKG_PURPOSES.indexOf(purpose), purposes: DKG_PURPOSES.length });
    const contributions: DkgContribution[] = [];
    for (const npub of plan.npubs) {
      const entry = byNpub.get(npub)!;
      const pkg = entry.purposes[purpose];
      const contributorIndex = plan.npubs.indexOf(npub) + 1;
      const ciphertext = pkg.deliveries[device.signer.pubkey];
      if (!ciphertext) throw new Error(`No delivery from contributor ${contributorIndex}`);
      const decrypted = JSON.parse(
        await device.signer.nip44DecryptFrom(npub, ciphertext),
      ) as { piece: string };
      contributions.push({
        fromIndex: contributorIndex,
        purposes: {
          [purpose]: {
            commitments: { c: pkg.commitments.map(hexToBytes) },
            deliveries: new Map([[myIndex, hexToBytes(decrypted.piece)]]),
          },
        },
      });
    }
    const assembled = assembleDkgMemberShare(purpose, myIndex, contributions);
    purposeShares.set(purpose, assembled.share);
    const material = dkgPurposeMaterial(purpose, contributions);
    purposes[purpose] = {
      commitments: material.commitments.c.map(bytesToHex),
      pubkey: bytesToHex(material.pubkey),
      chainCode: bytesToHex(material.chainCode),
    };
  }
  return { purposeShares, purposes };
}

/**
 * Step 4: the initiator publishes the CouncilConfig — purpose keys only, no
 * seed. Every member's assembled material must agree; the config is derived
 * from the relay events so any device can verify it.
 */
export async function finalizeDkgCreation(
  initiator: DkgNostrDevice,
  plan: DkgPlan,
  purposes: NonNullable<CouncilState["purposes"]>,
  orgPubkey: string,
  options?: { relayUrls?: string[]; onProgress?: DkgProgressCallback },
): Promise<CouncilState> {
  options?.onProgress?.({ step: "finalize" });
  const state: CouncilState = {
    version: 1,
    generation: 1,
    threshold: plan.threshold,
    members: plan.npubs.map((npub, i) => ({ npub, index: i + 1 })),
    purposes,
    identityPubkey: purposes[0].pubkey,
    identityChainCode: purposes[0].chainCode,
    createdAt: Math.floor(Date.now() / 1000),
  };
  const configEvent = await initiator.signer.signEvent({
    kind: Kind.CouncilConfig,
    created_at: state.createdAt,
    tags: [["d", "council"], ["a", `30078:${orgPubkey}:bitmoot`]],
    content: JSON.stringify(state),
  });
  await publishTo(options?.relayUrls ?? relays(), configEvent);
  return state;
}

// ─── rotation for v2 wallets (purpose resharing) ───────────────────────────

export interface PurposeRotationDevice extends DkgNostrDevice {
  /** This member's purpose shares of the current generation. */
  purposeShares: Map<number, ScalarShare>;
  state: CouncilState;
}

export interface PurposeRotationPlan {
  ceremonyId: string;
  contributorIndices: number[];
  nextMembers: { npub: string; index: number }[];
  newThreshold: number;
}

/**
 * A contributor publishes, per purpose: public commitments (fresh polynomial
 * over their Lagrange-weighted share) + one encrypted delivery per new member.
 * Reuses the reshare ceremony's kinds with a per-purpose `d` tag.
 */
export async function runPurposeRotationContributor(
  contributor: PurposeRotationDevice,
  plan: PurposeRotationPlan,
  requestEventId: string,
  relayUrls?: string[],
): Promise<void> {
  if (!plan.contributorIndices.includes(contributor.state.members.find((m) => m.npub === contributor.signer.pubkey)?.index ?? 0)) {
    return;
  }
  for (const purpose of DKG_PURPOSES) {
    const myShare = contributor.purposeShares.get(purpose);
    if (!myShare) throw new Error(`No purpose-${purpose} share on this device`);
    const pkg = buildScalarResharePackage(myShare, plan.contributorIndices, plan.newThreshold);    await publishTo(
      relayUrls ?? relays(),
      await contributor.signer.signEvent({
        kind: Kind.CouncilReshareCommitment,
        tags: [["e", requestEventId], ["d", `${plan.ceremonyId}:${purpose}`]],
        content: JSON.stringify({
          v: 1,
          ceremonyId: plan.ceremonyId,
          purpose,
          fromIndex: pkg.fromIndex,
          commitments: pkg.commitments.c.map(bytesToHex),
        }),
      }),
    );
    for (const member of plan.nextMembers) {
      const delivery = scalarDeliveryFor(pkg, member.index);
      const ciphertext = await contributor.signer.nip44EncryptTo(
        member.npub,
        JSON.stringify({
          v: 1,
          ceremonyId: plan.ceremonyId,
          purpose,
          fromIndex: delivery.fromIndex,
          piece: bytesToHex(delivery.v),
        }),
      );
      await publishTo(
        relayUrls ?? relays(),
        await contributor.signer.signEvent({
          kind: Kind.CouncilReshareDelivery,
          tags: [["e", requestEventId], ["d", `${plan.ceremonyId}:${purpose}`], ["p", member.npub]],
          content: ciphertext,
        }),
      );
    }
  }
}

/**
 * A member (continuing or joining) assembles their new purpose shares for
 * the next generation. The KEY never changes: the summed commitments equal
 * the current ones, verified per purpose.
 */
export async function assemblePurposeRotation(
  member: PurposeRotationDevice,
  plan: PurposeRotationPlan,
  requestEventId: string,
  options?: { timeoutMs?: number; relayUrls?: string[] },
): Promise<{ shares: Map<number, ScalarShare>; commitments: Map<number, ScalarCommitments> }> {
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  const myIndex = plan.nextMembers.find((m) => m.npub === member.signer.pubkey)?.index;
  if (!myIndex) throw new Error("This device is not in the next council");
  const assembled = new Map<number, ScalarShare>();
  const combinedCommitments = new Map<number, ScalarCommitments>();
  for (const purpose of DKG_PURPOSES) {
    const d = `${plan.ceremonyId}:${purpose}`;
    const commitments = new Map<number, { fromIndex: number; c: ScalarCommitments }>();
    const deliveries = new Map<number, Uint8Array>();
    while (Date.now() < deadline &&
      (commitments.size < plan.contributorIndices.length ||
        [...commitments.keys()].some((from) => !deliveries.has(from)))) {
      const [commitmentEvents, deliveryEvents] = await Promise.all([
        query({ kinds: [Kind.CouncilReshareCommitment], "#d": [d] }, 3_000, options?.relayUrls),
        query({ kinds: [Kind.CouncilReshareDelivery], "#d": [d], "#p": [member.signer.pubkey] }, 3_000, options?.relayUrls),
      ]);
      for (const event of commitmentEvents) {
        const parsed = JSON.parse(event.content) as {
          ceremonyId: string; purpose: number; fromIndex: number; commitments: string[];
        };
        if (parsed.ceremonyId !== plan.ceremonyId || parsed.purpose !== purpose) continue;
        if (commitments.has(parsed.fromIndex)) continue;
        commitments.set(parsed.fromIndex, { fromIndex: parsed.fromIndex, c: { c: parsed.commitments.map(hexToBytes) } });
      }
      for (const event of deliveryEvents) {
        try {
          const parsed = JSON.parse(
            await member.signer.nip44DecryptFrom(event.pubkey, event.content),
          ) as { ceremonyId: string; purpose: number; fromIndex: number; piece: string };
          if (parsed.ceremonyId !== plan.ceremonyId || parsed.purpose !== purpose) continue;
          if (deliveries.has(parsed.fromIndex)) continue;
          deliveries.set(parsed.fromIndex, hexToBytes(parsed.piece));
        } catch {
          /* not ours */
        }
      }
      if (commitments.size >= plan.contributorIndices.length &&
        [...commitments.keys()].every((from) => deliveries.has(from))) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const received = [...commitments.values()];
    if (received.length < plan.contributorIndices.length) {
      throw new Error(`Purpose-${purpose} rotation incomplete`);
    }
    const combined = sumScalarCommitments(received.map((r) => r.c));
    // Continuity: the summed commitments equal the CURRENT generation's.
    const current = member.state.purposes?.[purpose];
    if (!current) throw new Error(`No purpose-${purpose} key on this wallet`);
    if (bytesToHex(combined.c[0]) !== current.pubkey) {
      throw new Error(`Purpose-${purpose} resharing broke the key`);
    }
    const deliveriesForMe = received.map((r) => ({
      fromIndex: r.fromIndex,
      v: (() => {
        const piece = [...deliveries.entries()].find(([from]) => from === r.fromIndex)?.[1];
        if (!piece) throw new Error(`No encrypted delivery from contributor ${r.fromIndex}`);
        return piece;
      })(),
    }));
    const share = combineScalarDeliveries(deliveriesForMe, myIndex, plan.newThreshold, combined);
    assembled.set(purpose, share);
    // The NEW generation's FULL commitment vectors: C₀ (the key's pubkey) is
    // unchanged, but the higher coefficients are fresh — which is exactly
    // what makes a departed member's old share fail verification.
    combinedCommitments.set(purpose, combined);
  }
  return { shares: assembled, commitments: combinedCommitments };
}

/** Sanity export: verify one purpose share against the published config. */
export function verifyPurposeShare(share: ScalarShare, purposes: NonNullable<CouncilState["purposes"]>, purpose: number): boolean {
  const published = purposes[purpose];
  if (!published) return false;
  return verifyScalarShare(share, { c: published.commitments.map(hexToBytes) });
}

export { buildScalarResharePackage, pointToHex };
