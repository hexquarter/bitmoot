import type { Event } from "nostr-tools";
import { Kind, HOSTED_RELAY, publishTo, query, relays, tagValue } from "../nostr.ts";
import type { NostrSigner } from "../auth.ts";
import {
  getActiveOrgPubkey,
  approvedPaymentProposals,
  paymentMatchesProposal,
  proposalPaymentMethod,
} from "../org.ts";
import type { PaymentMethod } from "../org.ts";
import {
  commitmentsFromState,
  pointToHex,
  type CouncilState,
  type QuorumContext,
} from "./committee.ts";
import {
  canonicalSeed,
  scalarFromBytes,
  scalarToBytes,
  splitWithCommitments,
  verifyShare,
  type SeedShare,
} from "./shamir.ts";
import { deriveAccountSecret, pubkeyOf } from "./keys.ts";
import { verifyScalarShare } from "./threshold-derive.ts";
import {
  NostrCouncilTransport,
  startCouncilMemberListener,
  type CouncilCoordinatorBinding,
} from "./nostr-transport.ts";
import {
  adjustShareForEvenY,
  negatePoint,
  participantKeyFromCommitments,
} from "./threshold-schnorr.ts";
import { scalarParticipantPubkey } from "./threshold-derive.ts";

/**
 * The app-level council wallet: creation, member unlock, spending sessions,
 * and the governance policy that binds every quorum round to a passed
 * proposal.
 *
 * Layout of trust:
 *  - The seed is Shamir-shared M-of-N across the council (kind 30082 config,
 *    kind 30088 encrypted share envelopes). Any key derivation or FROST
 *    signature needs M live member devices.
 *  - The identity secret is Shamir-shared separately (same M). A spending
 *    session reconstructs it in memory only — never persisted — because the
 *    Breez SDK's ECDSA handshake and transfer-package signatures cannot be
 *    thresholded. Token (USDB) movements are Schnorr signatures, and those
 *    ARE thresholded: they run as M-of-N rounds over the identity shares
 *    (`threshold-schnorr.ts`), so no session — and no member — can move USDB
 *    alone.
 */

const SHARE_KIND = 30088;
const CONFIG_D = "council";

// ─── org session state ─────────────────────────────────────────────────────

interface StoredShare {
  generation: number;
  index: number;
  v1: string;
  v2: string;
  identityShare: string;
  /**
   * v2 (DKG wallets): this member's purpose shares, by purpose number, in
   * hex. Present instead of the seed/identity shares — there is no seed.
   */
  purposeShares?: Record<number, string>;
}

const STORAGE_PREFIX = "bitmoot.council.v1";

function storageKey(orgPubkey: string): string {
  return `${STORAGE_PREFIX}:${orgPubkey}`;
}

function loadStoredShare(orgPubkey: string): StoredShare | null {
  try {
    const raw = localStorage.getItem(storageKey(orgPubkey));
    return raw ? (JSON.parse(raw) as StoredShare) : null;
  } catch {
    return null;
  }
}

function saveStoredShare(orgPubkey: string, share: StoredShare): void {
  try {
    localStorage.setItem(storageKey(orgPubkey), JSON.stringify(share));
  } catch {
    // Non-browser runtimes (node test harnesses): shares stay in memory only.
  }
}

// ─── creation ──────────────────────────────────────────────────────────────

export interface CouncilTreasuryInfo {
  state: CouncilState;
}

/**
 * Creates the org's council wallet: a fresh mnemonic, Shamir-split M-of-N
 * across the org council, published as a CouncilConfig plus one encrypted
 * share envelope per member. The mnemonic is destroyed here — the wallet is
 * recoverable only by M members' live devices.
 */
export async function createCouncilTreasury(
  signer: NostrSigner,
  orgPubkey: string,
  councilPubkeys: string[],
  threshold: number,
): Promise<CouncilTreasuryInfo> {
  if (councilPubkeys.length < 2) throw new Error("A council wallet needs at least two members");
  if (threshold < 2 || threshold > councilPubkeys.length) {
    throw new Error("The council threshold must be between 2 and the member count");
  }
  const { generateMnemonic } = await import("@scure/bip39");
  const { wordlist } = await import("@scure/bip39/wordlists/english.js");
  const mnemonic = generateMnemonic(wordlist, 256);
  const seed = canonicalSeed(await (await import("@scure/bip39")).mnemonicToSeed(mnemonic));

  const network = "MAINNET";
  const accountNumber = 1;
  const indices = councilPubkeys.map((_, i) => i + 1);
  const { shares, commitments } = splitWithCommitments(seed, threshold, indices);

  // The identity secret is Shamir-shared independently (same M-of-N), for
  // threshold-Schnorr token movements and session reconstruction.
  const identitySecret = deriveAccountSecret(seed, { network, accountNumber }, 0);
  const identityPubkey = pubkeyOf(identitySecret);
  const identitySplit = splitWithCommitments(
    // A 64-byte input for the splitter: the secret twice; only the first
    // half is the shared secret.
    new Uint8Array([...identitySecret, ...identitySecret]),
    threshold,
    indices,
  );

  const state: CouncilState = {
    version: 1,
    generation: 1,
    threshold,
    members: councilPubkeys.map((npub, i) => ({ npub, index: indices[i] })),
    commitments: {
      c1: commitments.c1.map(pointToHex),
      c2: commitments.c2.map(pointToHex),
    },
    identityCommitments: {
      c1: identitySplit.commitments.c1.map(pointToHex),
      c2: identitySplit.commitments.c2.map(pointToHex),
    },
    identityPubkey: pointToHex(identityPubkey),
    identityChainCode: pointToHex(crypto.getRandomValues(new Uint8Array(32))),
    createdAt: Math.floor(Date.now() / 1000),
  };

  const configEvent = await signer.signEvent({
    kind: Kind.CouncilConfig,
    created_at: state.createdAt,
    tags: [["d", CONFIG_D], ["a", `30078:${orgPubkey}:bitmoot`]],
    content: JSON.stringify(state),
  });
  await publishTo(relays(), configEvent);

  // One encrypted envelope per member: seed share + identity share.
  for (let i = 0; i < councilPubkeys.length; i++) {
    const recipient = councilPubkeys[i];
    const share = shares[i];
    const identityShare = identitySplit.shares[i].v1;
    const payload = JSON.stringify({
      v: 1,
      generation: state.generation,
      index: share.index,
      v1: hex(share.v1),
      v2: hex(share.v2),
      identityShare: hex(identityShare),
    } satisfies SharePayload);
    const encrypted = await signer.nip44EncryptTo(recipient, payload);
    const event = await signer.signEvent({
      kind: SHARE_KIND,
      created_at: state.createdAt,
      tags: [["d", `${CONFIG_D}:${recipient}`], ["p", recipient]],
      content: encrypted,
    });
    await publishTo(relays(), event);
  }

  // The creator keeps their own share immediately (they are a council member).
  const myIndex = councilPubkeys.indexOf(signer.pubkey);
  if (myIndex >= 0) {
    saveStoredShare(orgPubkey, {
      generation: state.generation,
      index: shares[myIndex].index,
      v1: hex(shares[myIndex].v1),
      v2: hex(shares[myIndex].v2),
      identityShare: hex(identitySplit.shares[myIndex].v1),
    });
  }
  // The mnemonic is deliberately dropped: M members' shares are the wallet.
  return { state };
}

// ─── v2 creation: DKG, no seed exists ──────────────────────────────────────

/**
 * Creates the org's council wallet by DISTRIBUTED KEY GENERATION — no
 * dealer, no seed, ever. Every council member's device must participate:
 * each contributes fresh randomness per purpose key (kind 30089), everyone
 * verifies everyone's deliveries, and the wallet comes into existence as M
 * members' shares. The initiator publishes the CouncilConfig once all
 * contributions are in.
 *
 * Members who unlock before the ceremony completes contribute on the spot
 * (`maybeContributePendingDkg`); a member who unlocks after it completes
 * assembles their shares from the relay events.
 */
/**
 * STARTS the DKG ceremony for a new org wallet: announces the founding
 * ceremony (30083 op=dkg_create) and contributes this device's randomness
 * immediately. Returns the plan for the ceremony UI to poll — it does NOT
 * wait for the other members. Other founding members contribute on their
 * next unlock (maybeContributePendingDkg) or via the ceremony screen; when
 * all N contributions are on the relays, finalizeCouncilDkg (or any
 * member's contribution path) completes the wallet.
 */
export async function startCouncilTreasuryDkg(
  signer: NostrSigner,
  orgPubkey: string,
  councilPubkeys: string[],
  threshold: number,
): Promise<DkgPlanShape> {
  if (councilPubkeys.length < 2) throw new Error("A council wallet needs at least two members");
  if (threshold < 2 || threshold > councilPubkeys.length) {
    throw new Error("The council threshold must be between 2 and the member count");
  }
  const dkgNostr = await import("./dkg-nostr.ts");
  const device = dkgDevice(signer);
  const { plan, requestEvent } = await dkgNostr.announceDkgCreation(device, {
    npubs: councilPubkeys,
    threshold,
    network: "MAINNET",
  });
  await dkgNostr.runDkgContributor(device, requestEvent, plan.npubs, plan.threshold);
  return plan;
}

/**
 * Live ceremony status for the founding screen: counts the 30089
 * contribution events for the pending ceremony against the founding council.
 */
export async function fetchDkgCeremonyStatus(
  signer: NostrSigner,
  orgPubkey: string,
): Promise<{
  pending: boolean;
  ceremonyId: string;
  contributed: number;
  total: number;
  complete: boolean;
  members: string[];
} | { pending: false }> {
  void orgPubkey; // reserved: scoping the ceremony per-org relay set
  const { query, Kind } = await import("../nostr.ts");
  const requests = await query({ kinds: [Kind.CouncilRequest] }, 6_000);
  const pending = requests
    .map((event) => {
      try {
        const content = JSON.parse(event.content) as { op: string; detail: string };
        if (content.op !== "dkg_create") return null;
        return { event, plan: JSON.parse(content.detail) as DkgPlanShape };
      } catch {
        return null;
      }
    })
    .filter((p): p is { event: import("nostr-tools").Event; plan: DkgPlanShape } =>
      Boolean(p?.plan.npubs?.includes(signer.pubkey)))
    .sort((a, b) => b.event.created_at - a.event.created_at)[0];
  if (!pending) return { pending: false };

  const contributions = await query(
    { kinds: [Kind.CouncilDkgContribution], "#d": [pending.plan.ceremonyId] },
    6_000,
  );
  const contributedAuthors = new Set<string>();
  for (const event of contributions) {
    try {
      const parsed = JSON.parse(event.content) as { ceremonyId: string };
      if (parsed.ceremonyId === pending.plan.ceremonyId) contributedAuthors.add(event.pubkey);
    } catch {
      /* malformed contribution */
    }
  }
  const contributed = pending.plan.npubs.filter((npub) => contributedAuthors.has(npub)).length;
  const total = pending.plan.npubs.length;
  return {
    pending: true,
    ceremonyId: pending.plan.ceremonyId,
    contributed,
    total,
    complete: contributed >= total,
    members: pending.plan.npubs,
  };
}

/**
 * Contributes this device's randomness to the pending ceremony (if this
 * device is a founding member and hasn't contributed), then finalizes when
 * all contributions are in. Safe to call repeatedly.
 */
export async function contributeToPendingDkgCeremony(
  signer: NostrSigner,
  orgPubkeyOverride?: string,
  onProgress?: import("./dkg-nostr").DkgProgressCallback,
): Promise<void> {
  await maybeContributePendingDkg(signer, orgPubkeyOverride, onProgress);
}

/**
 * FINALIZES the pending ceremony: assembles this device's purpose shares
 * from the relay (waits up to the deadline for any stragglers), publishes
 * the CouncilConfig, and stores this member's shares. Callable by any
 * founding member once all contributions are in.
 */
export async function finalizeCouncilDkg(
  signer: NostrSigner,
  orgPubkeyOverride?: string,
  onProgress?: import("./dkg-nostr").DkgProgressCallback,
): Promise<CouncilTreasuryInfo> {
  const orgPubkey = getActiveOrgPubkey() ?? orgPubkeyOverride;
  if (!orgPubkey) throw new Error("No active org");
  const dkgNostr = await import("./dkg-nostr.ts");
  const { query } = await import("../nostr.ts");
  const { Kind } = await import("../nostr.ts");
  const requests = await query({ kinds: [Kind.CouncilRequest] }, 6_000);
  const pending = requests
    .map((event) => {
      try {
        const content = JSON.parse(event.content) as { op: string; detail: string };
        if (content.op !== "dkg_create") return null;
        return { event, plan: JSON.parse(content.detail) as DkgPlanShape };
      } catch {
        return null;
      }
    })
    .filter((p): p is { event: import("nostr-tools").Event; plan: DkgPlanShape } =>
      Boolean(p?.plan.npubs?.includes(signer.pubkey)))
    .sort((a, b) => b.event.created_at - a.event.created_at)[0];
  if (!pending) throw new Error("No pending founding ceremony for this member");
  onProgress?.({ step: "prepare", members: pending.plan.npubs.length });

  const device = dkgDevice(signer);
  const assembled = await dkgNostr.assembleDkgMemberFromRelay(device, pending.plan, { timeoutMs: 90_000, onProgress });
  if (!assembled.purposes) throw new Error("DKG assembly produced no purpose keys");

  // Config already published (another member finalized first)? Don't publish
  // a duplicate — just store this member's shares.
  const existing = await fetchCouncilState(signer.pubkey, orgPubkey);
  if (existing?.purposes) {
    saveStoredShare(orgPubkey, {
      generation: existing.generation,
      index: existing.members.find((m) => m.npub === signer.pubkey)?.index ?? 0,
      v1: "",
      v2: "",
      identityShare: hex(assembled.purposeShares.get(0)?.v ?? new Uint8Array(32)),
      purposeShares: Object.fromEntries(
        [...assembled.purposeShares].map(([purpose, share]) => [purpose, hex(share.v)]),
      ),
    });
    return { state: existing };
  }

  const state = await dkgNostr.finalizeDkgCreation(device, pending.plan, assembled.purposes, orgPubkey, { onProgress });

  saveStoredShare(orgPubkey, {
    generation: state.generation,
    index: state.members.find((m) => m.npub === signer.pubkey)?.index ?? 0,
    v1: "",
    v2: "",
    identityShare: hex(assembled.purposeShares.get(0)?.v ?? new Uint8Array(32)),
    purposeShares: Object.fromEntries(
      [...assembled.purposeShares].map(([purpose, share]) => [purpose, hex(share.v)]),
    ),
  });
  return { state };
}

/**
 * A device signEvent that defaults `created_at`. nostr-tools' finalizeEvent —
 * what local (passkey/nsec) signers use — does not fill the timestamp in, and
 * its serializer rejects events without one ("can't serialize event with wrong
 * or missing properties"), so ceremony templates that omit it must get it here.
 */
export function deviceSignEvent(signer: NostrSigner) {
  return (template: { kind: number; tags: string[][]; content: string; created_at?: number }) =>
    signer.signEvent({
      ...template,
      created_at: template.created_at ?? Math.floor(Date.now() / 1000),
    });
}

function dkgDevice(signer: NostrSigner) {
  return {
    signer: {
      pubkey: signer.pubkey,
      signEvent: deviceSignEvent(signer),
      nip44EncryptTo: signer.nip44EncryptTo.bind(signer),
      nip44DecryptFrom: signer.nip44DecryptFrom.bind(signer),
    },
  };
}

/**
 * A member unlocking into an org whose DKG ceremony is still open
 * contributes their randomness on the spot — and, if all contributions are
 * in and no config exists yet, finalizes (any member can; the config is
 * derived from the public relay events). No-op when there is no pending
 * ceremony or this device is not in the founding council.
 */
export async function maybeContributePendingDkg(
  signer: NostrSigner,
  orgPubkeyOverride?: string,
  onProgress?: import("./dkg-nostr").DkgProgressCallback,
): Promise<void> {
  const orgPubkey = getActiveOrgPubkey() ?? orgPubkeyOverride;
  if (!orgPubkey) return;
  const dkgNostr = await import("./dkg-nostr.ts");
  const { query } = await import("../nostr.ts");
  const requests = await query({ kinds: [Kind.CouncilRequest] }, 6_000);
  const pending = requests
    .map((event) => {
      try {
        const content = JSON.parse(event.content) as { op: string; detail: string };
        if (content.op !== "dkg_create") return null;
        return { event, plan: JSON.parse(content.detail) as DkgPlanShape };
      } catch {
        return null;
      }
    })
    .filter((p): p is { event: import("nostr-tools").Event; plan: DkgPlanShape } =>
      Boolean(p?.plan.npubs?.includes(signer.pubkey)))
    .sort((a, b) => b.event.created_at - a.event.created_at)[0];
  if (!pending) return;
  onProgress?.({ step: "prepare", members: pending.plan.npubs.length });

  // Has this device already contributed?
  const mine = await query(
    { kinds: [Kind.CouncilDkgContribution], authors: [signer.pubkey] },
    3_000,
  );
  const already = mine.some((event) => {
    try {
      return (JSON.parse(event.content) as { ceremonyId: string }).ceremonyId === pending.plan.ceremonyId;
    } catch {
      return false;
    }
  });
  const device = dkgDevice(signer);
  if (!already) {
    await dkgNostr.runDkgContributor(device, pending.event, pending.plan.npubs, pending.plan.threshold, undefined, onProgress);
  }

  // Config already published? Done.
  const existing = await fetchCouncilState(signer.pubkey, orgPubkey);
  if (existing?.purposes) {
    if (!loadStoredShare(orgPubkey)) {
      // A member unlocking after finalize: assemble their shares from the
      // relay events (the contributions remain queryable).
      const assembled = await dkgNostr.assembleDkgMemberFromRelay(device, pending.plan, { timeoutMs: 30_000, onProgress });
      saveStoredShare(orgPubkey, {
        generation: 1,
        index: pending.plan.npubs.indexOf(signer.pubkey) + 1,
        v1: "",
        v2: "",
        identityShare: hex(assembled.purposeShares.get(0)?.v ?? new Uint8Array(32)),
        purposeShares: Object.fromEntries(
          [...assembled.purposeShares].map(([purpose, share]) => [purpose, hex(share.v)]),
        ),
      });
    }
    return;
  }

  // All contributions in? Any member can finalize; the config is derived
  // from the public events, so the result is identical whoever publishes it.
  // If the ceremony is still waiting for members, contribute and return —
  // the ceremony screen tracks progress.
  const contributions = await query(
    { kinds: [Kind.CouncilDkgContribution], "#d": [pending.plan.ceremonyId] },
    3_000,
  );
  const contributedAuthors = new Set<string>();
  for (const event of contributions) {
    try {
      const parsed = JSON.parse(event.content) as { ceremonyId: string };
      if (parsed.ceremonyId === pending.plan.ceremonyId) contributedAuthors.add(event.pubkey);
    } catch {
      /* malformed contribution */
    }
  }
  const contributed = pending.plan.npubs.filter((npub) => contributedAuthors.has(npub)).length;
  if (contributed < pending.plan.npubs.length) return;

  const assembled = await dkgNostr.assembleDkgMemberFromRelay(device, pending.plan, { timeoutMs: 60_000, onProgress });
  await dkgNostr.finalizeDkgCreation(device, pending.plan, assembled.purposes, orgPubkey, { onProgress });
  saveStoredShare(orgPubkey, {
    generation: 1,
    index: pending.plan.npubs.indexOf(signer.pubkey) + 1,
    v1: "",
    v2: "",
    identityShare: hex(assembled.purposeShares.get(0)?.v ?? new Uint8Array(32)),
    purposeShares: Object.fromEntries(
      [...assembled.purposeShares].map(([purpose, share]) => [purpose, hex(share.v)]),
    ),
  });
}

interface DkgPlanShape {
  ceremonyId: string;
  npubs: string[];
  threshold: number;
  network: string;
}

interface SharePayload {
  v: 1;
  generation: number;
  index: number;
  v1: string;
  v2: string;
  identityShare: string;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function unhex(value: string): Uint8Array {
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// ─── state tracking ────────────────────────────────────────────────────────

/**
 * Org-scoped council-wallet existence check. Founding config events carry an
 * `a` tag referencing the org (30078:<orgPubkey>:bitmoot) — unlike
 * fetchCouncilState, which matches ANY org's config on the relays and would
 * hide the "no wallet" UI for one org because another org has a wallet.
 */
export async function hasCouncilWallet(orgPubkey: string): Promise<boolean> {
  const events = await query(
    {
      kinds: [Kind.CouncilConfig],
      "#d": [CONFIG_D],
      "#a": [`30078:${orgPubkey}:bitmoot`],
    },
    6_000,
  );
  return events.some((e) => {
    try {
      const state = JSON.parse(e.content) as CouncilState;
      return Boolean(state?.threshold && state.members?.length);
    } catch {
      return false;
    }
  });
}

/** Fetches the org's latest CouncilConfig, or null when this is a legacy org. */
export async function fetchCouncilState(
  signerPubkey: string,
  orgPubkey: string,
): Promise<CouncilState | null> {
  // Org-scoped: configs of OTHER councils share the same `d` tag on the
  // public relays — without the `#a` filter the newest org's config would
  // win by createdAt and this org would unlock against the wrong council.
  const events = await query(
    { kinds: [Kind.CouncilConfig], "#d": [CONFIG_D], "#a": [`30078:${orgPubkey}:bitmoot`] },
    6_000,
  );
  const parsed = events
    .map((event) => {
      // Belt and braces: relays that don't index `a` still return foreign
      // configs — drop them here.
      if (event.tags.find((t) => t[0] === "a")?.[1] !== `30078:${orgPubkey}:bitmoot`) return null;
      try {
        const state = JSON.parse(event.content) as CouncilState;
        return state?.threshold && state.members?.length ? { state, event } : null;
      } catch {
        return null;
      }
    })
    .filter((p): p is { state: CouncilState; event: Event } => p !== null)
    .sort((a, b) => b.state.generation - a.state.generation || b.state.createdAt - a.state.createdAt);
  // Backfill: orgs created before the hosted relay keep their council
  // config on public relays only — every load pays their latency. When
  // THIS device authored the winning config (the founding ceremony
  // creator), re-publish a fresh copy to the hosted relay once: same
  // author, same kind + d-tag, so the newer version wins there and
  // future loads resolve at the hosted relay's EOSE.
  const winner = parsed[0];
  if (winner && winner.event.pubkey === signerPubkey) {
    void backfillToHostedRelay(winner.event, signerPubkey);
  }
  void orgPubkey;
  return winner?.state ?? null;
}

/**
 * Best-effort migration of a council event this device authored onto the
 * hosted relay. Re-signed fresh (same kind, tags and payload, new
 * created_at) — the author is unchanged, and the replaceable d-tag makes
 * the copy there authoritative. Failures are silent: backfill is an
 * optimization, never a dependency.
 */
async function backfillToHostedRelay(event: Event, signerPubkey: string): Promise<void> {
  if (event.pubkey !== signerPubkey) return; // only our own authorship
  try {
    const { getSigner } = await import("../auth.ts");
    const signer = getSigner();
    if (!signer || signer.pubkey !== signerPubkey) return;
    await publishTo(
      [HOSTED_RELAY],
      await signer.signEvent({
        kind: event.kind,
        created_at: Math.floor(Date.now() / 1000),
        tags: event.tags.filter((t) => t[0] !== "-"),
        content: event.content,
      }),
    );
    console.info(`[council] backfilled ${event.kind}:${(event.tags.find((t) => t[0] === "d")?.[1] ?? "").slice(0, 24)} to ${HOSTED_RELAY}`);
  } catch (e) {
    console.info(`[council] backfill skipped: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function isCouncilOrg(): boolean {
  const orgPubkey = getActiveOrgPubkey();
  if (!orgPubkey) return false;
  const stored = loadStoredShare(orgPubkey);
  return stored !== null;
}

/**
 * True when the active org's wallet should be opened through the COUNCIL
 * path: this device holds a council share, OR the founding DKG ceremony is
 * still open — a founding member who hasn't contributed yet holds no share
 * (so isCouncilOrg() is false), but their unlock contributes and finalizes.
 */
export async function isCouncilWalletOrg(): Promise<boolean> {
  if (isCouncilOrg()) return true;
  const { getSigner } = await import("../auth.ts");
  const signer = getSigner();
  if (!signer) return false;
  try {
    return await hasPendingDkgCeremony(signer.pubkey);
  } catch {
    return false;
  }
}

/**
 * True when this org has a pending founding ceremony the signer is part of.
 * Cheap check for the unlock error path: the member UI shows the ceremony
 * contribute card instead of "no wallet".
 */
export async function hasPendingDkgCeremony(signerPubkey: string): Promise<boolean> {
  const { query, Kind } = await import("../nostr.ts");
  const requests = await query({ kinds: [Kind.CouncilRequest] }, 6_000);
  for (const event of requests) {
    try {
      const content = JSON.parse(event.content) as { op: string; detail: string };
      if (content.op !== "dkg_create") continue;
      const plan = JSON.parse(content.detail) as { npubs: string[] };
      if (plan.npubs?.includes(signerPubkey)) return true;
    } catch {
      /* malformed request */
    }
  }
  return false;
}

// ─── member unlock ─────────────────────────────────────────────────────────

export interface CouncilSession {
  state: CouncilState;
  /** v1 wallets: the seed share. Absent on DKG wallets (no seed exists). */
  seedShare: SeedShare | null;
  /** v1 wallets: the identity share. */
  identityShare: Uint8Array | null;
  /** v2 wallets: this member's purpose shares. */
  purposeShares: Map<number, import("./threshold-derive.ts").ScalarShare> | null;
  /** The identity secret, in memory only, once a session is open. */
  identitySecret: Uint8Array | null;
  stopListener: (() => void) | null;
}

let session: CouncilSession | null = null;
/** The org the open session belongs to (sessions survive org switches). */
let sessionOrgPubkey: string | null = null;

/** True when this device holds a council share for the active org. */
export function councilShareHeld(): boolean {
  const orgPubkey = getActiveOrgPubkey();
  return Boolean(orgPubkey && loadStoredShare(orgPubkey));
}

/** True when this device has an open spending session. */
export function councilSessionActive(): boolean {
  return session !== null && session.identitySecret !== null;
}

/**
 * Unlocks the council wallet for this member: fetches the latest config,
 * fetches + stores this member's encrypted share, and starts the device's
 * member listener (share rounds under the governance policy).
 */
export async function unlockCouncilTreasury(
  signer: NostrSigner,
  onProgress?: (label: string) => void,
): Promise<void> {
  const orgPubkey = getActiveOrgPubkey();
  if (!orgPubkey) throw new Error("No active org");
  // Already open in THIS tab (e.g. the user unlocked, switched orgs, and
  // switched back)? Re-locking would fail against our own held lock and
  // report "another tab". Idempotent no-op instead.
  if (session && sessionOrgPubkey === orgPubkey) return;
  // Dedupe concurrent attempts: a second call while the first is still
  // working would (a) fail against the first's held lock and (b) corrupt
  // its release wiring, stranding the lock until the tab closed.
  if (unlockInFlight) return unlockInFlight;
  unlockInFlight = doUnlockWithLock(signer, orgPubkey, onProgress).finally(() => {
    unlockInFlight = null;
  });
  return unlockInFlight;
}

let unlockInFlight: Promise<void> | null = null;

async function doUnlockWithLock(
  signer: NostrSigner,
  orgPubkey: string,
  onProgress?: (label: string) => void,
): Promise<void> {
  // Multi-tab lock: one open council session per org per device. A second
  // tab would double-answer quorum requests with the same share index,
  // corrupting rounds (two responses for one member index).
  const lockName = `bitmoot-council-session:${orgPubkey}`;
  if (typeof navigator !== "undefined" && "locks" in navigator) {
    // Hold the lock for the SESSION's lifetime: the release promise resolves
    // when lockCouncilSession() runs, and the lock auto-releases on tab close
    // (which also tears the session down).
    let releaseLock: (() => void) | null = null;
    const released = new Promise<void>((resolve) => { releaseLock = resolve; });
    const lock = await (navigator as LocksNavigator).locks.request(
      lockName,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) return null;
        try {
          await doUnlock(signer, orgPubkey, onProgress);
        } catch (e) {
          // Surface the REAL unlock error, not "another tab" — and don't
          // strand the release promise (the lock must free up).
          releaseLock!();
          throw e;
        }
        // Session open, lock held — wire release only now, so a failed or
        // concurrent attempt can never null out a live session's wiring.
        sessionReleaseLock = releaseLock;
        await released; // hold until the session closes or the tab dies
        return lock;
      },
    );
    if (lock === null) {
      // Include who actually holds the lock — without this the message is
      // indistinguishable from a stale same-tab holder.
      let held = "unknown";
      try {
        const snap = await (navigator as unknown as { locks: { query(): Promise<{ held: { name: string }[] }> } }).locks.query();
        held = snap.held.map((l) => l.name).join(", ") || "none visible";
      } catch {
        /* query unsupported */
      }
      throw new Error(
        `This org's council wallet is already open in another tab of this device (held lock: ${held}) — close that tab or use it.`,
      );
    }
    return;
  }
  await doUnlock(signer, orgPubkey);
}

/** Resolves the Web-Locks release promise for the open session, if any.
 *  Wired only AFTER the lock is held and the session is open. */
let sessionReleaseLock: (() => void) | null = null;

/** Minimal Web Locks shape (available in all modern browsers). */
interface LocksNavigator {
  locks: {
    request(name: string, opts: { ifAvailable: boolean }, cb: (lock: unknown) => Promise<unknown>): Promise<unknown>;
  };
}

async function doUnlock(
  signer: NostrSigner,
  orgPubkey: string,
  onProgress?: (label: string) => void,
): Promise<void> {
  onProgress?.("Reading the council config from the relays");
  let state = await fetchCouncilState(signer.pubkey, orgPubkey);
  if (!state) {
    // No wallet yet — a pending DKG ceremony? Contribute (and finalize when
    // complete); the config may exist after this call.
    onProgress?.("Contributing to the founding ceremony");
    await maybeContributePendingDkg(signer);
    state = await fetchCouncilState(signer.pubkey, orgPubkey);
    if (!state) {
      const pending = await hasPendingDkgCeremony(signer.pubkey);
      if (pending) {
        throw new Error(
          "Founding ceremony in progress — this org's wallet completes when every founding member has contributed (they contribute on their first unlock). Open the treasury to track it.",
        );
      }
      throw new Error("This org has no council wallet");
    }
  }

  let stored = loadStoredShare(orgPubkey);
  if (state.purposes && !state.commitments) {
    await unlockDkgWallet(signer, orgPubkey, state, stored, onProgress);
    return;
  }

  if (!stored || stored.generation < state.generation) {
    // Fetch our (possibly re-shared) envelope for the current generation.
    onProgress?.("Decrypting your key share from the relays");
    const events = await query(
      { kinds: [SHARE_KIND], "#d": [`${CONFIG_D}:${signer.pubkey}`] },
      6_000,
    );
    events.sort((a, b) => b.created_at - a.created_at);
    let decrypted: SharePayload | null = null;
    let decryptedEvent: Event | null = null;
    for (const event of events) {
      try {
        const payload = JSON.parse(
          await signer.nip44DecryptFrom(event.pubkey, event.content),
        ) as SharePayload;
        if (payload.v !== 1) continue;
        decrypted = payload;
        decryptedEvent = event;
        break;
      } catch {
        /* not ours for this generation */
      }
    }
    if (!decrypted) throw new Error("No council share found for your key on this org");
    // Same backfill as the config: if this device authored the winning
    // envelope (the founding creator), host a copy so future unlocks
    // resolve at the hosted relay.
    if (decryptedEvent && decryptedEvent.pubkey === signer.pubkey) {
      void backfillToHostedRelay(decryptedEvent, signer.pubkey);
    }
    stored = {
      generation: decrypted.generation,
      index: decrypted.index,
      v1: decrypted.v1,
      v2: decrypted.v2,
      identityShare: decrypted.identityShare,
    };
    saveStoredShare(orgPubkey, stored);
  }
  if (stored.generation !== state.generation) {
    throw new Error(
      `Your share is from generation ${stored.generation}; the council is at ${state.generation}. Ask the council to re-run rotation.`,
    );
  }
  onProgress?.("Verifying your share against the council config");
  const seedShare: SeedShare = {
    index: stored.index,
    v1: unhex(stored.v1),
    v2: unhex(stored.v2),
  };
  if (!verifyShare(seedShare, commitmentsFromState(state))) {
    throw new Error("Your council share fails verification against the current config");
  }
  session = {
    state,
    seedShare,
    identityShare: unhex(stored.identityShare),
    purposeShares: null,
    identitySecret: null,
    stopListener: startMemberListener(signer),
  };
  sessionOrgPubkey = orgPubkey;
}

/** DKG wallet unlock: purpose shares from storage, verified against the config. */
async function unlockDkgWallet(
  signer: NostrSigner,
  orgPubkey: string,
  state: CouncilState,
  stored: StoredShare | null,
  onProgress?: (label: string) => void,
): Promise<void> {
  if (!stored?.purposeShares || stored.generation !== state.generation) {
    throw new Error(
      "No DKG purpose shares for this generation. Assemble them from the ceremony events (re-run creation) or get re-shared by the council.",
    );
  }
  onProgress?.("Verifying your purpose shares against the council config");
  const purposeShares = new Map<number, import("./threshold-derive.ts").ScalarShare>();
  for (const [purposeRaw, vHex] of Object.entries(stored.purposeShares)) {
    const purpose = Number(purposeRaw);
    const published = state.purposes?.[purpose];
    if (!published) continue;
    const share = { index: stored.index, v: unhex(vHex) };
    let verified: boolean;
    try {
      verified = verifyScalarShare(share, {
        c: published.commitments.map(unhex),
      });
    } catch (e) {
      // noble-curves throws bare "invalid scalar: out of range" when a zero
      // scalar reaches a point multiply — i.e. the stored share is empty or
      // stale. Say so instead of leaking the library error.
      const cause = e instanceof Error ? e.message : String(e);
      const wrapped = new Error(
        `Purpose-${purpose} share check failed (${cause}) — the stored share looks stale or empty. Re-run the ceremony assembly (or get re-shared by the council) and unlock again.`,
      );
      (wrapped as { cause?: unknown }).cause = e;
      throw wrapped;
    }
    if (!verified) {
      throw new Error(`Purpose-${purpose} share fails verification against the current config`);
    }
    purposeShares.set(purpose, share);
  }
  const identityShare = purposeShares.get(0)?.v ?? null;
  if (!identityShare) throw new Error("No identity (purpose-0) share held");
  session = {
    state,
    seedShare: null,
    identityShare,
    purposeShares,
    identitySecret: null,
    stopListener: startMemberListener(signer),
  };
  sessionOrgPubkey = orgPubkey;
}

/** Stops the member listener and clears any in-memory session material. */
export function lockCouncilSession(): void {
  session?.stopListener?.();
  session = null;
  sessionOrgPubkey = null;
  if (sessionReleaseLock) {
    const release = sessionReleaseLock;
    sessionReleaseLock = null;
    release();
  }
}

/** True when this device participates as a council member right now. */
export function councilSession(): CouncilSession | null {
  return session;
}

/**
 * Removes this device's council wallet material for an org: the session
 * (in-memory key material), the stored share, and the listener. The org's
 * Nostr record and the other members are untouched.
 */
export function forgetCouncilShare(orgPubkey: string): void {
  // Tear the session down fully — including the multi-tab Web Lock, which
  // would otherwise stay held for the life of this tab.
  lockCouncilSession();
  try {
    localStorage.removeItem(`${STORAGE_PREFIX}:${orgPubkey}`);
  } catch {
    /* storage unavailable */
  }
}

/**
 * The org wallet's readiness gate for the UI: council orgs need a share
 * held (a session opens on demand); legacy orgs need the seed unlocked.
 */
export async function ensureOrgWalletReady(): Promise<void> {
  if (isCouncilOrg()) {
    if (!session) {
      const { requireSigner } = await import("../auth.ts");
      await unlockCouncilTreasury(requireSigner());
    }
    return;
  }
  const { orgWalletSeed, unlockTreasury } = await import("../org.ts");
  if (!orgWalletSeed()) await unlockTreasury();
}

// ─── governance policy ─────────────────────────────────────────────────────

interface PaymentContext {
  proposalId?: string;
  method?: string;
  recipient?: string;
  amount?: number;
}

function parsePaymentContext(detail?: string): PaymentContext | null {
  if (!detail) return null;
  try {
    const parsed = JSON.parse(detail) as PaymentContext;
    return parsed.proposalId ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The member device's governance check: a round that moves funds counts only
 * when a PASSED, UNEXECUTED payment proposal covers exactly this payment.
 * Members re-verify from their own org state — the coordinator cannot steer.
 */
export function verifyPaymentContext(detail: string | undefined): boolean {
  const payment = parsePaymentContext(detail);
  if (!payment) return false;
  const proposals = approvedPaymentProposals();
  const proposal = proposals.find((p) => p.id === payment.proposalId);
  if (!proposal) return false;
  if (!paymentMatchesProposal(proposal, {
    recipient: payment.recipient,
    amount: payment.amount,
  })) {
    return false;
  }
  if (payment.method && payment.method !== proposalPaymentMethod(proposal)) return false;
  return true;
}

/** The ops a member device approves without a proposal (session + derivation). */
const DERIVATION_OPS = new Set([
  "open_session",
  "derive_leaf_key",
  "derive_static_deposit_key",
  "sign_frost",
  // No-keeper identity rounds: the auth handshake and incoming-leaf
  // decryption are committee rounds (nothing money-moving signs here —
  // outbound payments carry the payment context and the vote check).
  "sign_ecdsa_auth",
  "claim_decrypt",
]);

function memberPolicy(context: QuorumContext, state: CouncilState): boolean {
  if (context.op === "open_session") return true;
  // Threshold-Schnorr phases for token movements: the commit phase carries
  // the payment context directly; the signing phase carries it in
  // `governance` (the nonce commitments are protocol, not governance). The
  // signing request's detail is the phase JSON, so unwrap it either way.
  if (
    context.op === "token_transfer" ||
    context.op === "identity_commit" ||
    context.op === "identity_sign"
  ) {
    try {
      const phase = JSON.parse(context.detail ?? "{}") as { phase?: string; governance?: string };
      if (phase.phase === "sign") return verifyPaymentContext(phase.governance);
      return verifyPaymentContext(context.detail);
    } catch {
      return verifyPaymentContext(context.detail);
    }
  }
  if (DERIVATION_OPS.has(context.op)) return true;
  if (context.op === "prepare_transfer") return verifyPaymentContext(context.detail);
  void state;
  return false;
}

// ─── member listener wiring ────────────────────────────────────────────────

function startMemberListener(signer: NostrSigner): () => void {
  const orgPubkey = getActiveOrgPubkey();
  const stored = orgPubkey ? loadStoredShare(orgPubkey) : null;
  if (!session || !stored) return () => {};

  const identityPubkey = unhex(session.state.identityPubkey ?? "");

  return startCouncilMemberListener({
    signer: {
      pubkey: signer.pubkey,
      signEvent: deviceSignEvent(signer),
      nip44EncryptTo: signer.nip44EncryptTo.bind(signer),
      nip44DecryptFrom: signer.nip44DecryptFrom.bind(signer),
    },
    state: () => session?.state ?? {
      version: 1,
      generation: 0,
      threshold: 0,
      members: [],
      commitments: { c1: [], c2: [] },
      createdAt: 0,
    },
    share: () => session?.seedShare ?? null,
    policy: memberPolicy,
    identity: session?.identityShare && identityPubkey ? {
      pubkeyY: identityPubkey,
      shareRaw: session.identityShare,
      shareEvenY: adjustShareForEvenY(session.identityShare, identityPubkey),
    } : undefined,
  });
}

// ─── spending session ──────────────────────────────────────────────────────

/**
 * Opens this device's spending session: an M-of-N "open_session" round
 * reconstructs the identity secret in memory (never persisted). The device
 * can then coordinate payments (any council member can) while fund-moving
 * leaf operations stay per-op quorum gated.
 */
export async function openCouncilSession(
  signer: NostrSigner,
  onProgress?: (label: string) => void,
): Promise<void> {
  if (!session) throw new Error("Unlock the council wallet first");
  if (session.identitySecret) return;
  // v2 (DKG): there IS no identity secret — every identity operation is a
  // committee round (threshold ECDSA for the handshake, FROST for Schnorr),
  // so the session opens with nothing to reconstruct. The wallet's crown
  // jewels exist only as M-of-N shares, live and on demand.
  if (session.state.purposes && !session.state.commitments) return;
  const orgPubkey = getActiveOrgPubkey();
  if (!orgPubkey) throw new Error("No active org");
  const state = await fetchCouncilState(signer.pubkey, orgPubkey);
  if (state && state.generation !== session.state.generation) {
    throw new Error("The council rotated; unlock the wallet again");
  }

  const transport = councilTransportFor(signer, session.state);
  onProgress?.("Opening the spending session — collecting identity shares from the council");
  const shares = await transport.collectIdentityShares(
    {
      op: "open_session",
      detail: session.state.members.find((m) => m.npub === signer.pubkey)?.npub,
      need: session.state.threshold,
    },
    session.state,
  );
  const secret = reconstructIdentitySecret(shares, session.state);
  if (!secret) throw new Error("Identity reconstruction failed");
  // Sanity: the reconstructed secret matches the wallet's identity pubkey.
  if (hex(pubkeyOf(secret)) !== session.state.identityPubkey) {
    throw new Error("Reconstructed identity does not match the council config");
  }
  session.identitySecret = secret;
}

/**
 * The identity secret for this open session, or null. ECDSA (the Breez
 * handshake, transfer-package signatures) signs with it directly; token
 * movements go through the threshold round instead.
 */
export function sessionIdentitySecret(): Uint8Array | null {
  return session?.identitySecret ?? null;
}

function reconstructIdentitySecret(
  shares: { index: number; share: Uint8Array }[],
  state: CouncilState,
): Uint8Array | null {
  if (shares.length < state.threshold) return null;
  const xs = shares.map((s) => BigInt(s.index));
  const lambdas = lagrangeAtZero(xs);
  let acc = 0n;
  for (let i = 0; i < shares.length; i++) {
    acc = mod(acc + scalarFromBytes(shares[i].share) * lambdas[i]);
  }
  return scalarToBytes(acc);
}

function mod(v: bigint): bigint {
  return ((v % CURVE_N) + CURVE_N) % CURVE_N;
}

import { CURVE_N, lagrangeCoefficients } from "./shamir.ts";
function lagrangeAtZero(xs: bigint[]): bigint[] {
  return lagrangeCoefficients(0n, xs);
}

// ─── transport ─────────────────────────────────────────────────────────────

/** The coordinator-side transport bound to this device + the org's relays. */
export function councilTransportFor(signer: NostrSigner, state: CouncilState): NostrCouncilTransport {
  const binding: CouncilCoordinatorBinding = {
    signer: {
      pubkey: signer.pubkey,
      signEvent: deviceSignEvent(signer),
      nip44DecryptFrom: signer.nip44DecryptFrom.bind(signer),
    },
    state,
    // The device participates in threshold-ECDSA rounds with its own
    // purpose-0 share (no-keeper wallets).
    identityShare: (() => {
      const share = session?.purposeShares?.get(0);
      const index = state.members.find((m) => m.npub === signer.pubkey)?.index;
      return share && index ? { index, v: share.v } : null;
    })(),
  };
  return new NostrCouncilTransport(binding, { relayUrls: relays() });
}

// ─── wallet connection (council path) ──────────────────────────────────────

/**
 * Connects the ACTIVE org's wallet through the right path: council orgs go
 * through the M-of-N signer (this device's open session + quorum rounds);
 * legacy orgs keep the seed path.
 */
export async function connectActiveOrgWallet(
  onProgress?: (label: string) => void,
): Promise<import("@breeztech/breez-sdk-spark/web").BreezSdk> {
  const orgPubkey = getActiveOrgPubkey();
  if (!orgPubkey) throw new Error("No active org");
  const { requireSigner } = await import("../auth.ts");
  const signer = requireSigner();
  if (!isCouncilOrg()) {
    const { connectOrgWallet } = await import("../spark.ts");
    const { orgWalletSeed } = await import("../org.ts");
    const seed = orgWalletSeed();
    if (!seed) throw new Error("Unlock the treasury first");
    return connectOrgWallet(orgPubkey, seed);
  }
  // Auto-unlock: a member holding a share never needs a manual unlock — the
  // share verifies locally, the session round opens on demand, and settlement
  // then runs without further interaction.
  if (!session && councilShareHeld()) {
    await unlockCouncilTreasury(signer, onProgress);
  }
  const current = session;
  if (!current) throw new Error("Unlock the council wallet first");
  if (!current.identitySecret) await openCouncilSession(signer, onProgress);
  const state = current.state;
  const transport = councilTransportFor(signer, state);
  const { CommitteeSparkSigner } = await import("./signer.ts");
  const { createCouncilBreezSigner } = await import("./breez-signer.ts");
  onProgress?.(
    `Connecting the wallet — the Spark handshake opens a council round: ${state.threshold} of ${state.members.length} members must have the app open`,
  );

  const identityPubkey = unhex(state.identityPubkey ?? "");
  const participants = new Map<number, Uint8Array>();
  if (state.identityCommitments) {
    // v1 wallets: member verification keys from the identity commitments.
    for (const member of state.members) {
      const key = participantKeyFromCommitments(state.identityCommitments, member.index, identityPubkey);
      if (key) participants.set(member.index, key);
    }
  } else if (state.purposes?.[0]) {
    // v2 (DKG) wallets: member verification keys derive from the purpose-0
    // commitments — public math, no quorum, same as the published keys.
    // The parity flip follows the GROUP key (the shares were flipped with
    // it), matching participantKeyFromCommitments' rule for v1 wallets.
    const purposeZero = { c: state.purposes[0].commitments.map((h) => unhex(h)) };
    const groupOdd = identityPubkey[0] === 3;
    for (const member of state.members) {
      const raw = scalarParticipantPubkey(purposeZero, member.index);
      participants.set(member.index, groupOdd ? negatePoint(raw) : raw);
    }
  }
  const sparkSigner = new CommitteeSparkSigner({
    config: { network: "MAINNET", accountNumber: 1 },
    transport,
    identitySecret: current.identitySecret,
    threshold: state.threshold,
    // ASYNC rounds: instead of two live collection phases, the round is
    // published persistently and members contribute partials whenever
    // they next come online. No simultaneity required.
    identityRound: (message, context) =>
      transport.runAsyncIdentityRound({
        context,
        message,
        identityPubkey,
        participantKeys: participants,
        need: state.threshold,
        onProgress,
      }),
    identityContext: () => councilIdentityContext("token_transfer"),
    // v2 (DKG) wallets: leaf/static-deposit PUBLIC keys derive locally —
    // no quorum round at all. Secret-key ops await committee-FROST byte-compat.
    purposes: state.purposes,
  });
  const breezSigner = createCouncilBreezSigner({
    identitySecret: current.identitySecret,
    identityChainCode: unhex(state.identityChainCode ?? ""),
  });
  const { connectCouncilOrgWallet } = await import("../spark.ts");
  return connectCouncilOrgWallet(orgPubkey, {
    sparkSigner,
    breezSigner,
    storageDir: `bitmoot-council-${orgPubkey.slice(0, 16)}`,
  });
}

// ─── payment context (set by the coordinator before executing a payment) ──

let activePaymentContext: string | null = null;

/**
 * Binds the in-flight payment to its proposal: quorum rounds opened while
 * this is set carry the proposal id, so every member device independently
 * verifies the payment against passed governance.
 */
export function setCouncilPaymentContext(context: {
  proposalId: string;
  method: PaymentMethod | "onchain";
  recipient?: string;
  amountSats?: number | null;
  amountUsd?: number | null;
}): void {
  activePaymentContext = JSON.stringify({
    proposalId: context.proposalId,
    method: context.method,
    recipient: context.recipient,
    amount: context.amountUsd ?? context.amountSats ?? undefined,
  });
}

export function councilPaymentContext(): QuorumContext {
  return {
    op: "prepare_transfer",
    detail: activePaymentContext ?? undefined,
  };
}

export function councilIdentityContext(op: "token_transfer"): QuorumContext {
  return { op, detail: activePaymentContext ?? undefined };
}

export function clearCouncilPaymentContext(): void {
  activePaymentContext = null;
}

// ─── rotation trigger ──────────────────────────────────────────────────────

/**
 * Runs the rotation ceremony for a council membership change. Called after a
 * passed config change altered the org's council or threshold. Requires the
 * current threshold of member devices to be online; the ceremony is
 * idempotent per generation.
 */
export async function rotateCouncilForConfigChange(
  signer: NostrSigner,
  change: { council: string[]; threshold: number },
): Promise<CouncilState | null> {
  const orgPubkey = getActiveOrgPubkey();
  if (!orgPubkey) throw new Error("No active org");
  const current = await fetchCouncilState(signer.pubkey, orgPubkey);
  if (!current) return null;
  const leaving = current.members
    .map((m) => m.npub)
    .filter((n) => !change.council.includes(n));
  const joining = change.council.filter((n) => !current.members.some((m) => m.npub === n));
  if (!leaving.length && !joining.length && change.threshold === current.threshold) {
    return current;
  }
  // v2 wallets rotate by PURPOSE RESHARING: the keys never change, only who
  // holds shares. The committee-FROST module's primitives do the math; the
  // ceremony reuses the reshare event kinds with a per-purpose d tag.
  if (current.purposes && !current.commitments) {
    const dkgNostr = await import("./dkg-nostr.ts");
    const device = {
      ...dkgDevice(signer),
      purposeShares: session?.purposeShares ?? new Map(),
      state: current,
    } as import("./dkg-nostr.ts").PurposeRotationDevice;
    const ceremonyId = `rot-${Date.now().toString(36)}`;
    const contributorIndices = current.members
      .map((m) => m.index)
      .filter((index) => change.council.includes(current.members[index - 1].npub));
    const nextMembers = change.council.map((npub, i) => {
      const existing = current.members.find((m) => m.npub === npub);
      return existing ? { npub, index: existing.index } : { npub, index: current.members.length + i + 1 };
    });
    const plan: import("./dkg-nostr.ts").PurposeRotationPlan = {
      ceremonyId,
      contributorIndices,
      nextMembers,
      newThreshold: change.threshold,
    };
    const requestEvent = await signer.signEvent({
      kind: Kind.CouncilRequest,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ["d", ceremonyId],
        ...plan.contributorIndices.map((index) => ["p", current.members[index - 1].npub]),
        ...plan.nextMembers.map((m) => ["p", m.npub]),
      ],
      content: JSON.stringify({
        v: 1,
        requestId: ceremonyId,
        op: "reshare",
        detail: JSON.stringify({ v: 1, ceremonyId, purposeRotation: true, ...plan }),
        generation: current.generation,
        need: change.threshold,
      }),
    });
    await publishTo(relays(), requestEvent);
    // Contribute this device's shares (a no-op when not a contributor).
    await dkgNostr.runPurposeRotationContributor(device, plan, requestEvent.id);
    // Assemble this device's new purpose shares and publish the next config.
    const assembled = await dkgNostr.assemblePurposeRotation(device, plan, requestEvent.id, { timeoutMs: 90_000 });
    const next: CouncilState = {
      ...current,
      generation: current.generation + 1,
      threshold: change.threshold,
      members: nextMembers,
      // The NEW full commitment vectors per purpose: C₀ unchanged, higher
      // coefficients fresh — departed members' old shares stop verifying.
      purposes: Object.fromEntries(
        [...assembled.commitments].map(([purpose, combined]) => [
          purpose,
          {
            commitments: combined.c.map((point) => hex(point)),
            pubkey: current.purposes[purpose].pubkey,
            chainCode: current.purposes[purpose].chainCode,
          },
        ]),
      ),
    };
    const configEvent = await signer.signEvent({
      kind: Kind.CouncilConfig,
      created_at: Math.floor(Date.now() / 1000),
      tags: [["d", CONFIG_D], ["a", `30078:${orgPubkey}:bitmoot`]],
      content: JSON.stringify(next),
    });
    await publishTo(relays(), configEvent);
    // Adopt locally.
    if (session?.purposeShares) {
      session.purposeShares = assembled.shares;
      session.state = next;
      const mine = next.members.find((m) => m.npub === signer.pubkey);
      if (!mine) lockCouncilSession();
    } else {
      const stored = loadStoredShare(orgPubkey);
      if (stored) {
        saveStoredShare(orgPubkey, {
          ...stored,
          generation: next.generation,
          identityShare: hex(assembled.shares.get(0)?.v ?? new Uint8Array(32)),
          purposeShares: Object.fromEntries([...assembled.shares].map(([purpose, share]) => [purpose, hex(share.v)])),
        });
      }
    }
    return next;
  }
  const { announceCouncilRotation, finalizeCouncilRotation } = await import("./reshare-nostr.ts");
  const available = change.council;
  const relayUrls = relays();
  const plan = await announceCouncilRotation(
    { signer: signerAsDeviceSigner(signer) },
    current,
    { leave: leaving, join: joining, threshold: change.threshold },
    available,
    relayUrls,
  );
  const next = await finalizeCouncilRotation(
    { signer: signerAsDeviceSigner(signer) },
    current,
    plan,
    { timeoutMs: 90_000, relayUrls },
  );
  // Adopt the new generation on this device (the others adopt from the
  // config event; a fresh unlock picks up the new share envelope).
  if (session) {
    const mine = next.members.find((m) => m.npub === signer.pubkey);
    if (!mine) {
      lockCouncilSession();
    }
  }
  return next;
}

function signerAsDeviceSigner(signer: NostrSigner) {
  return {
    pubkey: signer.pubkey,
    signEvent: deviceSignEvent(signer),
    nip44EncryptTo: signer.nip44EncryptTo.bind(signer),
    nip44DecryptFrom: signer.nip44DecryptFrom.bind(signer),
  };
}

export { tagValue, type Event };
