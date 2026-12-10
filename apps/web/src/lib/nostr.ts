import { SimplePool, finalizeEvent } from "nostr-tools";
import type { Event, EventTemplate, Filter, VerifiedEvent } from "nostr-tools";
import { getSettings } from "./settings.ts";
import { getSigner } from "./auth.ts";

/**
 * Nostr transport layer.
 *
 * BitMoot-specific event kinds (custom, experimental):
 *  - 5     Delete      — NIP-09 deletion request (e.g. retracting a feed post)
 *  - 30078 OrgConfig   — addressable org configuration, authored by the org key
 *  - 30079 WalletShare — NIP-44 encrypted org wallet seed, one event per recipient
 *  - 30080 VaultSigner — member's vault signer x-only pubkey
 *  - 30081 PsbtCosign  — PSBT exchange for taproot multisig co-signing
 *  - 37000 Proposal    — governance proposal
 *  - 30052 Vote        — vote on a proposal (replaceable per member)
 *  - 9705  Execution   — on-chain execution record for a proposal
 *  - 9703  JoinRequest — ask to join an org
 */
export const Kind = {
  /** NIP-01 user profile metadata. */
  Profile: 0,
  /** NIP-09 deletion request, tagging deleted event ids with `e` tags. */
  Delete: 5,
  /** NIP-01 short text note (the org feed). */
  Note: 1,
  OrgConfig: 30078,
  WalletShare: 30079,
  VaultSigner: 30080,
  PsbtCosign: 30081,
  /** Council wallet config: threshold, member set, share commitments, generation. */
  CouncilConfig: 30082,
  /** Coordinator → members: a round needs M contributions (op + context). */
  CouncilRequest: 30083,
  /** Member → coordinator: NIP-44 encrypted share contribution for a request. */
  CouncilResponse: 30084,
  /** Rotation: a contributor's public polynomial commitments for a ceremony. */
  CouncilReshareCommitment: 30085,
  /** Rotation: NIP-44 encrypted polynomial delivery to one new member. */
  CouncilReshareDelivery: 30086,
  /** Rotation: a new member's confirmation that their share verifies. */
  CouncilReshareAck: 30087,

  CouncilDkgContribution: 30089,
  Proposal: 37000,
  Vote: 30052,
  Execution: 9705,
  JoinRequest: 9703,
} as const;

export type NostrEvent = Event;

/** NIP-42 auth events must carry the relay tag exactly as the relay's
 *  serviceUrl — nostr-tools normalizes bare-host URLs WITH a trailing
 *  slash ("wss://host/"), which strict relays (strfry) reject. */
export function normalizeAuthEvent(template: EventTemplate): EventTemplate {
  return {
    ...template,
    tags: template.tags.map((t) => (t[0] === "relay" ? ["relay", t[1].replace(/\/+$/, "")] : t)),
  };
}

/**
 * One pool per signer. NIP-42 auth is per-connection, and the relay
 * requires the AUTHENTICATED key to equal the event author — so two
 * identities sharing a pool would break each other's writes. In the real
 * app a device has one signer (one pool); test harnesses that simulate
 * several devices in one process get one pool each.
 */
const pools = new Map<string, SimplePool>();

/** The pool for a given author (or the anonymous shared pool for reads). */
export function getPool(authorPubkey?: string): SimplePool {
  const key = authorPubkey ?? "anon";
  let pool = pools.get(key);
  if (!pool) {
    // automaticallyAuth is supported at runtime; the shipped types lag.
    const opts = {
      // NIP-42: relays that gate writes behind an auth challenge (the hosted
      // relay does) get answered with THIS pool's signer — resolved at
      // challenge time. The anonymous pool has no signer to authenticate
      // with, so auth-gated relays will refuse its writes.
      automaticallyAuth: () => (authTemplate: EventTemplate) => {
        const signer = getSigner();
        if (authorPubkey && (!signer || signer.pubkey !== authorPubkey)) {
          return Promise.reject(new Error("sign in to authenticate with the relay"));
        }
        return signer!.signEvent(normalizeAuthEvent(authTemplate));
      },
    } as never;
    pool = new SimplePool(opts);
    pools.set(key, pool);
  }
  return pool;
}

/** Creates an ISOLATED pool for a specific signer (test harnesses / tools
 *  that drive several identities from one process). The signer is captured
 *  by the closure, so the pool always authenticates as THAT identity. */
export function createPool(signer: {
  pubkey: string;
  signEvent(template: EventTemplate): Promise<VerifiedEvent>;
}): SimplePool {
  const existing = pools.get(signer.pubkey);
  if (existing) return existing;
  const opts = {
    automaticallyAuth: () => (authTemplate: EventTemplate) =>
      signer.signEvent(normalizeAuthEvent(authTemplate)),
  } as never;
  const pool = new SimplePool(opts);
  pools.set(signer.pubkey, pool);
  return pool;
}

/**
 * Pool for an author that is not the signed-in member: the ORG key. Org
 * config/share events are signed by the org key, and the hosted relay
 * requires the AUTHENTICATED key to equal the event author — so these
 * publishes authenticate AS THE ORG. The org secret is captured by the
 * closure; connections on this pool never authenticate as a member.
 */
export function getOrgPool(orgPubkey: string, orgSecret: Uint8Array): SimplePool {
  const existing = pools.get(orgPubkey);
  if (existing) return existing;
  const opts = {
    automaticallyAuth: () => (authTemplate: EventTemplate) =>
      finalizeEvent(normalizeAuthEvent(authTemplate), orgSecret),
  } as never;
  const pool = new SimplePool(opts);
  pools.set(orgPubkey, pool);
  return pool;
}

/** Current relay list from settings. */
export function relays(): string[] {
  return getSettings().relays;
}

/** Publish an event to all configured relays. Resolves when at least one relay accepts it. */
export async function publish(
  event: Event,
  opts?: { authorSecret?: Uint8Array },
): Promise<void> {
  await publishTo(relays(), event, opts);
}

/** The hosted relay — the durable home of org history. When it is in the
 *  configured list, publishing treats it as the PRIMARY copy: the other
 *  relays are fallback copies, and their acceptance never masks a hosted
 *  rejection (the event is retried on the hosted relay, then loudly
 *  reported if it still refused). */
export const HOSTED_RELAY = "wss://relay.bitmoot.xyz";

/**
 * Publish to an explicit relay list (used by the council transport).
 *
 * Authorship is load-bearing: events are ingested keyed by author, and the
 * relay requires authed == author. Member-signed events may be re-signed
 * with the protected marker by this signer (same key — authorship is
 * unchanged). ORG-SIGNED events must already carry the marker and are
 * authenticated with the org key via `authorSecret` — re-signing them with
 * a member key would change the author and orphan the config on every
 * device, so that path is refused outright.
 */
export async function publishTo(
  relayUrls: string[],
  event: Event,
  opts?: { authorSecret?: Uint8Array },
): Promise<void> {
  const signer = getSigner();
  const authorSecret = opts?.authorSecret;
  const authorIsSigner = !authorSecret || (signer != null && event.pubkey === signer.pubkey);
  let toPublish = event;
  // NIP-70: the hosted relay accepts only PROTECTED events — marked with a
  // ["-", ""] tag that is part of the signature (strfry challenges unauthed
  // writes and requires the authed key to equal the author).
  if (!event.tags.some((t) => t[0] === "-")) {
    if (!authorIsSigner) {
      throw new Error(
        "org-signed events must carry the protected marker at signing time — they are never re-signed by a member key",
      );
    }
    if (!signer) throw new Error("sign in to publish");
    // Re-signing with the member's own key is a no-op authorship-wise: the
    // payload is identical, only the protected tag is added.
    toPublish = await signer.signEvent({
      kind: event.kind,
      created_at: event.created_at,
      tags: [...event.tags, ["-", ""]],
      content: event.content,
    });
  }
  // The pool is keyed by the AUTHOR: its connections authenticate as this
  // signer (or as the org), so the relay's author-match check passes.
  const pool = authorIsSigner
    ? getPool(signer?.pubkey)
    : getOrgPool(event.pubkey, authorSecret!);
  const results = pool.publish(relayUrls, toPublish, {
    maxWait: 8000,
    onauth: (authTemplate) => {
      if (authorIsSigner) {
        if (!signer) return Promise.reject(new Error("sign in to authenticate with the relay"));
        return signer.signEvent(normalizeAuthEvent(authTemplate));
      }
      return Promise.resolve(finalizeEvent(normalizeAuthEvent(authTemplate), authorSecret!));
    },
  });
  const settled = await Promise.allSettled(results);
  const ok = settled.some((r) => r.status === "fulfilled");
  if (!ok) {
    const reasons = settled
      .map((r) => (r.status === "rejected" ? String(r.reason).slice(0, 80) : "ok"))
      .join(" | ");
    throw new Error(`Failed to publish to any relay (${event.id.slice(0, 8)}): ${reasons}`);
  }
  // Primary-copy guard: the hosted relay's copy is the one org history
  // depends on (publics prune custom kinds). A fallback acceptance must
  // not mask a hosted rejection — retry once, then report loudly while
  // still keeping the fallback success.
  const hostedIdx = relayUrls.indexOf(HOSTED_RELAY);
  if (hostedIdx >= 0 && settled[hostedIdx].status === "rejected") {
    const hostedReason = settled[hostedIdx].status === "rejected" ? String(settled[hostedIdx].reason).slice(0, 80) : "";
    try {
      const retry = getPool(signer?.pubkey).publish([HOSTED_RELAY], toPublish, {
        maxWait: 8000,
        onauth: (authTemplate) => {
          if (!signer) return Promise.reject(new Error("sign in to authenticate with the relay"));
          return signer.signEvent(normalizeAuthEvent(authTemplate));
        },
      });
      const [retrySettled] = await Promise.allSettled(retry);
      if (retrySettled.status === "fulfilled") return;
    } catch {
      // fall through to the loud report below
    }
    console.warn(
      `[nostr] hosted relay ${HOSTED_RELAY} rejected ${event.id.slice(0, 8)} (${hostedReason}) — ` +
        `event survives on fallback relays only; org history copy is incomplete`,
    );
  }
}

/** How long the hosted-relay stage waits before declaring it "has nothing"
 *  and consulting the fallback relays. strfry answers its EOSE in tens of
 *  milliseconds (local LMDB scan), so this only binds when the hosted relay
 *  is down or the result set is genuinely empty there. */
const HOSTED_FIRST_WAIT_MS = 1500;

/**
 * Query relays for events matching a filter (deduplicated), HOSTED-FIRST.
 * The common case is one fast round trip to relay.bitmoot.xyz: the query
 * resolves as soon as its EOSE arrives, instead of waiting for the
 * slowest public relay in a fan-out. The fallback relays are consulted
 * only when the hosted relay is unreachable or yields nothing — which
 * also covers events that predate the hosted relay and standard-kinded
 * data the wider network holds.
 */
export async function query(filter: Filter, maxWait?: number, relayUrls: string[] = relays()): Promise<Event[]> {
  const hostedIdx = relayUrls.indexOf(HOSTED_RELAY);
  if (hostedIdx === -1 || relayUrls.length === 1) {
    return getPool().querySync(relayUrls, filter, { maxWait });
  }
  const fallbacks = relayUrls.filter((_, i) => i !== hostedIdx);
  let primary: Event[];
  try {
    primary = await getPool().querySync([HOSTED_RELAY], filter, {
      maxWait: Math.min(maxWait ?? HOSTED_FIRST_WAIT_MS, HOSTED_FIRST_WAIT_MS),
    });
  } catch {
    primary = [];
  }
  if (primary.length > 0) return primary;
  return getPool().querySync(fallbacks, filter, { maxWait });
}

/** Query and return the newest matching event. */
export async function queryLatest(filter: Filter): Promise<Event | null> {
  const events = await query(filter);
  if (!events.length) return null;
  return events.reduce((a, b) => (b.created_at > a.created_at ? b : a));
}

/** Fetch the latest version of an addressable (replaceable/parameterized) event. */
export async function fetchAddressable(
  kind: number,
  authorPubkey: string,
  d: string,
): Promise<Event | null> {
  return queryLatest({ kinds: [kind], authors: [authorPubkey], "#d": [d] });
}

/**
 * Live subscription over all configured relays.
 * Returns an unsubscribe function.
 */
export function subscribe(
  filter: Filter,
  onevent: (event: Event) => void,
  onclose?: () => void,
): () => void {
  const sub = getPool().subscribeMany(relays(), filter, {
    onevent,
    onclose,
  });
  return () => sub.close();
}

/** `a` tag value (`kind:pubkey:d`) used to tag events to an org. */
export function orgAddressTag(orgPubkey: string, orgId: string): string {
  return `${Kind.OrgConfig}:${orgPubkey}:${orgId}`;
}

/** Parse event content as JSON, returning null when malformed. */
export function parseJsonContent<T>(event: Event): T | null {
  try {
    return JSON.parse(event.content) as T;
  } catch {
    return null;
  }
}

/** Read a single tag value off an event. */
export function tagValue(event: Event, name: string): string | undefined {
  const t = event.tags.find((t) => t[0] === name);
  return t?.[1];
}

export type { Event, EventTemplate, Filter, VerifiedEvent };
