import { SimplePool } from "nostr-tools";
import type { Event } from "nostr-tools";
import { Kind, publishTo, query, relays, tagValue } from "../nostr.ts";
import {
  commitmentsFromState,
  pointToHex,
  type CouncilState,
  type CouncilTransport,
  type QuorumRequest,
  type QuorumContext,
} from "./committee.ts";
import {
  scalarFromBytes,
  scalarToBytes,
  verifyShare,
  type SeedShare,
} from "./shamir.ts";
import { addScalars } from "./keys.ts";
import { identityNonces, identityPartial, type SchnorrCommitment, type SchnorrPartial } from "./threshold-schnorr.ts";

/**
 * The Nostr transport for council quorum rounds.
 *
 * A round is two event kinds: the coordinator publishes a `CouncilRequest`
 * (30083) tagging the member set; members who approve the context answer with
 * a `CouncilResponse` (30084) whose content is NIP-44 encrypted to the
 * coordinator and carries their Shamir share. The coordinator accepts the
 * first M responses whose shares verify against the CURRENT generation's
 * Feldman commitments — stale shares from before a rotation fail
 * verification, which is what locks a departed member out.
 *
 * The member side runs `startCouncilMemberListener`, which answers requests
 * under the member's own policy (the governance check that binds every round
 * to a passed proposal).
 */

export interface CouncilMemberBinding {
  /** The member's Nostr signer (key held on their device). */
  signer: {
    pubkey: string;
    signEvent(template: { kind: number; tags: string[][]; content: string; created_at?: number }): Promise<Event>;
    nip44EncryptTo(pubkey: string, plaintext: string): Promise<string>;
    nip44DecryptFrom(pubkey: string, payload: string): Promise<string>;
  };
  /**
   * Current council state, or a getter for it (preferred: rotations replace
   * the state object, so a getter always sees the current generation).
   */
  state: CouncilState | (() => CouncilState);
  /**
   * Governance policy: decide whether THIS device contributes to a request.
   * In the app this checks the referenced proposal is passed and unexecuted;
   * returning false simply declines to answer.
   */
  policy: (context: QuorumContext, state: CouncilState) => boolean | Promise<boolean>;
  /**
   * This device's share of the current generation, or a getter for it
   * (rotations replace the share object). Null for DKG wallets — they have
   * no seed, and the device declines seed-share rounds.
   */
  share: SeedShare | null | (() => SeedShare | null);
  /**
   * Identity-share participation for threshold-Schnorr rounds (token
   * movements) and session reconstruction. Present when the org's council
   * config carries an identity sharing.
   */
  identity?: {
    /** The wallet identity pubkey (33-byte compressed). */
    pubkeyY: Uint8Array;
    /** This member's raw identity share (session reconstruction). */
    shareRaw: Uint8Array;
    /** This member's even-Y-adjusted identity share (Schnorr rounds). */
    shareEvenY: Uint8Array;
  };
}

export interface CouncilCoordinatorBinding {
  signer: {
    pubkey: string;
    signEvent(template: { kind: number; tags: string[][]; content: string; created_at?: number }): Promise<Event>;
    nip44DecryptFrom(pubkey: string, payload: string): Promise<string>;
  };
  state: CouncilState;
}

interface RequestContent {
  v: 1;
  requestId: string;
  op: string;
  detail?: string;
  generation: number;
  need: number;
  /**
   * Epoch ms when the round's collection window closes — the member-side
   * answer to "is this request still waiting for signatures, or has it
   * expired?". Absent on legacy events (treat as unbounded then).
   */
  expiresAt?: number;
}

/**
 * A member's view of a round request: is it still collecting signatures, or
 * has its window closed? Pure function over the request content and the
 * member's clock — this is what the member UI shows for a pending payment.
 */
export function councilRequestStatus(
  content: { requestId?: string; op?: string; need?: number; expiresAt?: number },
  nowMs: number = Date.now(),
): { requestId: string; op: string; need: number; expired: boolean; remainingMs: number } {
  const requestId = content.requestId ?? "";
  const op = content.op ?? "";
  const need = content.need ?? 0;
  if (content.expiresAt === undefined) {
    return { requestId, op, need, expired: false, remainingMs: Number.POSITIVE_INFINITY };
  }
  const remainingMs = content.expiresAt - nowMs;
  return { requestId, op, need, expired: remainingMs <= 0, remainingMs: Math.max(0, remainingMs) };
}

/** Clock-skew grace for member-side expiry decisions (ms). */
const EXPIRY_SKEW_MS = 500;

/**
 * A returning member's history view: from the rounds recorded for one
 * proposal, the round that is LIVE — un-expired, current generation, with
 * the latest window. The member approves ONLY this one; expired rounds stay
 * dead (their requests accept nothing). Returns null when every round has
 * expired and a re-request is needed.
 *
 * Rounds without `expiresAt` (legacy events) are treated as unbounded.
 */
export function latestLiveRequest<
  R extends { requestId?: string; op?: string; need?: number; expiresAt?: number; generation?: number },
>(rounds: R[], nowMs: number = Date.now(), currentGeneration?: number): R | null {
  const candidates = rounds.filter((round) => {
    if (councilRequestStatus(round, nowMs).expired) return false;
    if (
      currentGeneration !== undefined &&
      round.generation !== undefined &&
      round.generation !== currentGeneration
    ) {
      return false;
    }
    return true;
  });
  if (!candidates.length) return null;
  return candidates.reduce((latest, round) =>
    (round.expiresAt ?? Number.POSITIVE_INFINITY) >= (latest.expiresAt ?? Number.POSITIVE_INFINITY)
      ? round
      : latest);
}

interface ShareResponseContent {
  v: 1;
  requestId: string;
  index: number;
  v1: string;
  v2: string;
}

interface ScalarResponseContent {
  v: 1;
  requestId: string;
  scalar: string;
}

let requestCounter = 0;

function requestId(context: QuorumContext): string {
  requestCounter += 1;
  return `${Date.now().toString(36)}-${requestCounter}-${context.op}`;
}

/** Coordinator side: run one M-of-N round over Nostr. */
export class NostrCouncilTransport implements CouncilTransport {
  private readonly binding: CouncilCoordinatorBinding;
  private readonly pool: SimplePool;
  private readonly timeoutMs: number;
  private readonly relayUrls: string[];

  constructor(
    binding: CouncilCoordinatorBinding,
    options?: { pool?: SimplePool; timeoutMs?: number; relayUrls?: string[] },
  ) {
    this.binding = binding;
    this.pool = options?.pool ?? new SimplePool();
    this.timeoutMs = options?.timeoutMs ?? 30_000;
    this.relayUrls = options?.relayUrls ?? relays();
  }

  async collectShares(request: QuorumRequest): Promise<SeedShare[]> {
    const context = request.context;
    const id = requestId(context);
    const expiresAt = Date.now() + (request.timeoutMs ?? this.timeoutMs);
    const content: RequestContent = {
      v: 1,
      requestId: id,
      op: context.op,
      detail: context.detail,
      generation: this.binding.state.generation,
      need: request.need,
      expiresAt,
    };
    const memberPubkeys = this.binding.state.members.map((m) => m.npub);
    const requestEvent = await this.binding.signer.signEvent({
      kind: Kind.CouncilRequest,
      tags: [
        ["d", id],
        ...memberPubkeys.map((p) => ["p", p]),
      ],
      content: JSON.stringify(content),
    });
    await publishTo(this.relayUrls, requestEvent);

    // Collect member responses until M verify against the current generation.
    const deadline = expiresAt;
    const contributions = new Map<number, SeedShare>();
    const seen = new Set<string>();
    while (Date.now() < deadline && contributions.size < request.need) {
      const events = await query(
        {
          kinds: [Kind.CouncilResponse],
          "#e": [requestEvent.id],
          since: Math.floor((Date.now() - 60_000) / 1000),
        },
        Math.min(5_000, Math.max(500, deadline - Date.now())),
        this.relayUrls,
      );
      if (process.env.COUNCIL_DEBUG) {
        console.log(`[transport] query ${id.slice(0, 12)} -> ${events.length} events`);
      }
      for (const event of events) {
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        if (!memberPubkeys.includes(event.pubkey)) continue;
        const share = await this.decryptShareResponse(event, content);
        if (process.env.COUNCIL_DEBUG) {
          console.log(`[transport] response from ${event.pubkey.slice(0, 8)} verified=${Boolean(share)}`);
        }
        if (share && !contributions.has(share.index)) {
          contributions.set(share.index, share);
        }
        if (contributions.size >= request.need) break;
      }
      if (contributions.size < request.need) {
        await sleep(Math.min(1_000, Math.max(100, deadline - Date.now())));
      }
    }
    if (contributions.size < request.need) {
      throw new Error(
        `Quorum refused: ${contributions.size}/${request.need} verified contributions for "${context.op}"` +
          (context.detail ? ` (${context.detail})` : "") +
          ` — ${this.binding.state.members.length - contributions.size} member(s) declined or are unreachable`,
      );
    }
    return [...contributions.values()].slice(0, request.need);
  }

  private async decryptShareResponse(
    event: Event,
    request: RequestContent,
  ): Promise<SeedShare | null> {
    try {
      const plaintext = await this.binding.signer.nip44DecryptFrom(event.pubkey, event.content);
      const parsed = JSON.parse(plaintext) as ShareResponseContent;
      if (parsed.requestId !== request.requestId) return null;
      if (parsed.v !== 1) return null;
      const share: SeedShare = {
        index: parsed.index,
        v1: hexToBytes(parsed.v1),
        v2: hexToBytes(parsed.v2),
      };
      // Only shares of the CURRENT generation count: this is what makes a
      // rotated-out member's share worthless.
      const state = commitmentsFromState(this.binding.state);
      if (!verifyShare(share, state)) return null;
      const known = this.binding.state.members.find((m) => m.index === parsed.index);
      if (!known || known.npub !== event.pubkey) return null;
      return share;
    } catch {
      return null;
    }
  }

  /**
   * Generic collection loop for M encrypted responses to one request event.
   * `parse` returns the contribution, or null when the response is not
   * countable (undecryptable, wrong generation, fails verification).
   */
  private async collectResponses<T>(options: {
    op: string;
    /** Optional stable request id (correlating multi-phase rounds). */
    requestId?: string;
    detail?: string | ((requestId: string) => string);
    need: number;
    timeoutMs?: number;
    parse: (plaintext: string, fromPubkey: string, requestId: string) => T | null;
  }): Promise<T[]> {
    const id = options.requestId ?? requestId({ op: options.op });
    const expiresAt = Date.now() + (options.timeoutMs ?? this.timeoutMs);
    const content: RequestContent = {
      v: 1,
      requestId: id,
      op: options.op,
      detail: typeof options.detail === "function" ? options.detail(id) : options.detail,
      generation: this.binding.state.generation,
      need: options.need,
      expiresAt,
    };
    const memberPubkeys = this.binding.state.members.map((m) => m.npub);
    const requestEvent = await this.binding.signer.signEvent({
      kind: Kind.CouncilRequest,
      tags: [["d", id], ...memberPubkeys.map((p) => ["p", p])],
      content: JSON.stringify(content),
    });
    await publishTo(this.relayUrls, requestEvent);

    const deadline = expiresAt;
    const results = new Map<string, T>();
    const seen = new Set<string>();
    while (Date.now() < deadline && results.size < options.need) {
      const events = await query(
        {
          kinds: [Kind.CouncilResponse],
          "#e": [requestEvent.id],
          since: Math.floor((Date.now() - 60_000) / 1000),
        },
        Math.min(5_000, Math.max(500, deadline - Date.now())),
        this.relayUrls,
      );
      for (const event of events) {
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        if (!memberPubkeys.includes(event.pubkey)) continue;
        try {
          const plaintext = await this.binding.signer.nip44DecryptFrom(event.pubkey, event.content);
          const value = options.parse(plaintext, event.pubkey, id);
          if (value !== null && !results.has(event.pubkey)) results.set(event.pubkey, value);
        } catch {
          /* undecryptable or invalid: not a contribution */
        }
        if (results.size >= options.need) break;
      }
      if (results.size < options.need) {
        await sleep(Math.min(1_000, Math.max(100, deadline - Date.now())));
      }
    }
    if (results.size < options.need) {
      throw new Error(
        `Quorum refused: ${results.size}/${options.need} verified contributions for "${options.op}"` +
          (typeof options.detail === "string" ? ` (${options.detail.slice(0, 60)})` : ""),
      );
    }
    return [...results.values()].slice(0, options.need);
  }

  /** Session reconstruction: M members' identity shares. */
  async collectIdentityShares(
    context: QuorumContext & { need: number },
    state: { identityPubkey?: string },
  ): Promise<{ index: number; share: Uint8Array }[]> {
    const identityPubkey = state.identityPubkey;
    if (!identityPubkey) throw new Error("This council config has no identity sharing");
    return this.collectResponses({
      op: context.op,
      detail: context.detail,
      need: context.need,
      parse: (plaintext, fromPubkey, requestId) => {
        const parsed = JSON.parse(plaintext) as {
          v: number;
          requestId: string;
          index: number;
          identityShare: string;
        };
        if (parsed.v !== 1 || parsed.requestId !== requestId) return null;
        const share = unhex(parsed.identityShare);
        // Only current-generation members with a known index count.
        const known = this.binding.state.members.find((m) => m.npub === fromPubkey);
        if (!known || known.index !== parsed.index) return null;
        return { index: parsed.index, share };
      },
    });
  }

  /** Threshold-Schnorr phase 1: M nonce commitments from members. */
  async collectIdentityCommitments(
    context: { op: string; detail?: string },
    need: number,
  ): Promise<{ commitments: SchnorrCommitment[]; commitRequestId: string }> {
    const commitRequestId = requestId({ op: "identity_commit" });
    const commitments = await this.collectResponses({
      op: "identity_commit",
      requestId: commitRequestId,
      detail: context.detail,
      need,
      parse: (plaintext, fromPubkey, requestId) => {
        const parsed = JSON.parse(plaintext) as {
          v: number;
          requestId: string;
          commitments: { index: number; hiding: string; binding: string }[];
        };
        if (parsed.v !== 1 || parsed.requestId !== requestId) return null;
        const known = this.binding.state.members.find((m) => m.npub === fromPubkey);
        if (!known) return null;
        const mine = parsed.commitments.find((c) => c.index === known.index);
        if (!mine) return null;
        return {
          index: known.index,
          hiding: unhex(mine.hiding),
          binding: unhex(mine.binding),
        } satisfies SchnorrCommitment;
      },
    });
    return { commitments, commitRequestId };
  }

  /** Threshold-Schnorr phase 2: M partial signatures for the message. */
  async collectIdentityPartials(
    context: { op: string; detail?: string; commitRequestId?: string; governance?: string },
    commitments: SchnorrCommitment[],
    commitRequestId: string,
    message: Uint8Array,
    need: number,
  ): Promise<SchnorrPartial[]> {
    const detail = JSON.stringify({
      phase: "sign",
      requestId: commitRequestId,
      governance: context.governance ?? null,
      message: toHex(message),
      commitments: commitments.map((c) => ({
        index: c.index,
        hiding: toHex(c.hiding),
        binding: toHex(c.binding),
      })),
    });
    return this.collectResponses({
      op: "identity_sign",
      detail,
      need,
      parse: (plaintext, fromPubkey, requestId) => {
        const parsed = JSON.parse(plaintext) as {
          v: number;
          requestId: string;
          partials: { index: number; partial: string }[];
        };
        if (parsed.v !== 1 || parsed.requestId !== requestId) return null;
        const known = this.binding.state.members.find((m) => m.npub === fromPubkey);
        if (!known) return null;
        const mine = parsed.partials.find((p) => p.index === known.index);
        if (!mine) return null;
        return { index: known.index, partial: unhex(mine.partial) } satisfies SchnorrPartial;
      },
    });
  }

  async collectRandomScalars(
    request: QuorumRequest,
    count: number,
  ): Promise<Uint8Array[]> {
    const context = request.context;
    const id = requestId(context);
    const expiresAt = Date.now() + (request.timeoutMs ?? this.timeoutMs);
    const content: RequestContent = {
      v: 1,
      requestId: id,
      op: context.op,
      detail: context.detail,
      generation: this.binding.state.generation,
      need: count,
      expiresAt,
    };
    const memberPubkeys = this.binding.state.members.map((m) => m.npub);
    const requestEvent = await this.binding.signer.signEvent({
      kind: Kind.CouncilRequest,
      tags: [
        ["d", id],
        ...memberPubkeys.map((p) => ["p", p]),
      ],
      content: JSON.stringify(content),
    });
    await publishTo(this.relayUrls, requestEvent);

    const deadline = expiresAt;
    const scalars: Uint8Array[] = [];
    const seen = new Set<string>();
    while (Date.now() < deadline && scalars.length < count) {
      const events = await query(
        {
          kinds: [Kind.CouncilResponse],
          "#e": [requestEvent.id],
          since: Math.floor((Date.now() - 60_000) / 1000),
        },
        Math.min(5_000, Math.max(500, deadline - Date.now())),
        this.relayUrls,
      );
      for (const event of events) {
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        if (!memberPubkeys.includes(event.pubkey)) continue;
        try {
          const parsed = JSON.parse(
            await this.binding.signer.nip44DecryptFrom(event.pubkey, event.content),
          ) as ScalarResponseContent;
          if (parsed.requestId === id && parsed.scalar) {
            scalars.push(hexToBytes(parsed.scalar));
          }
        } catch {
          // Undecryptable or malformed: not a contribution.
        }
        if (scalars.length >= count) break;
      }
      if (scalars.length < count) {
        await sleep(Math.min(1_000, Math.max(100, deadline - Date.now())));
      }
    }
    if (scalars.length < count) {
      throw new Error(`Quorum refused: ${scalars.length}/${count} contributions for "${context.op}"`);
    }
    return scalars;
  }
}

/**
 * Member side: answer council requests under this device's policy. Keeps
 * running until stopped; safe to call once per app session.
 */
export function startCouncilMemberListener(
  member: CouncilMemberBinding,
  options?: { pool?: SimplePool; relayUrls?: string[] },
): () => void {
  const pool = options?.pool ?? new SimplePool();
  const relayUrls = options?.relayUrls ?? relays();
  const answered = new Set<string>();
  /** Round-1 nonce pairs awaiting their phase-2 signing request. */
  const nonceStore = new Map<string, { d: Uint8Array; e: Uint8Array }>();
  const currentState = () =>
    typeof member.state === "function" ? member.state() : member.state;
  const currentShare = (): SeedShare | null =>
    typeof member.share === "function" ? member.share() : member.share;

  const unsub = pool.subscribeMany(
    relayUrls,
    [{ kinds: [Kind.CouncilRequest], "#p": [member.signer.pubkey], since: 0 }] as never,
    {
      onevent: (event: Event) => {
        handleRequest(event).catch((error) => {
          if (process.env.COUNCIL_DEBUG) {
            console.log(`[listener ${member.signer.pubkey.slice(0, 8)}] handler error:`, String(error).slice(0, 160));
          }
        });
      },
    },
  );

  return () => {
    unsub.close();
  };

  /**
   * Member side of a threshold-Schnorr round over the identity shares:
   * "identity_commit" publishes this device's nonce commitments; the follow-up
   * request (phase 2) carries the full commitment set + the message and is
   * answered with this device's partial signature.
   */
  async function handleIdentityRound(
    member: CouncilMemberBinding,
    event: Event,
    content: { requestId: string; op: string; detail?: string; generation?: number },
  ): Promise<void> {
    if (process.env.COUNCIL_DEBUG) {
      console.log(
        `[listener ${member.signer.pubkey.slice(0, 8)}] identity round: op=${content.op} hasIdentity=${Boolean(member.identity)}`,
      );
    }
    if (!member.identity) return;
    const identity = member.identity;
    if (content.op === "identity_commit") {
      const nonces = identityNonces();
      const key = `${content.requestId}:${member.signer.pubkey}`;
      nonceStore.set(key, nonces);
      const ciphertext = await member.signer.nip44EncryptTo(
        event.pubkey,
        JSON.stringify({
          v: 1,
          requestId: content.requestId,
          commitments: [{
            index: currentIndex(member),
            hiding: toHex(nonces.commitment.hiding),
            binding: toHex(nonces.commitment.binding),
          }],
        }),
      );
      await publishTo(
        relayUrls,
        await member.signer.signEvent({
          kind: Kind.CouncilResponse,
          tags: [["e", event.id], ["p", event.pubkey]],
          content: ciphertext,
        }),
      );
      return;
    }
    // Phase 2: identity_sign (the token-movement round's signing phase).
    let request: {
      requestId: string;
      phase: string;
      commitRequestId?: string;
      governance?: string;
      message: string;
      commitments: { index: number; hiding: string; binding: string }[];
    };
    try {
      request = JSON.parse(content.detail ?? "{}") as typeof request;
    } catch {
      return;
    }
    if (request.phase !== "sign") return;
    // Only participants in the announced commitment set produce a partial;
    // the Lagrange coefficient is undefined otherwise.
    if (!request.commitments.some((c) => c.index === currentIndex(member))) return;
    const commitKey = `${request.commitRequestId ?? request.requestId}:${member.signer.pubkey}`;
    const nonces = nonceStore.get(commitKey);
    nonceStore.delete(commitKey);
    if (!nonces) {
      if (process.env.COUNCIL_DEBUG) {
        console.log(`[listener ${member.signer.pubkey.slice(0, 8)}] no nonces for commitKey ${commitKey}`);
      }
      return;
    }
    const commitments = request.commitments.map((c) => ({
      index: c.index,
      hiding: unhex(c.hiding),
      binding: unhex(c.binding),
    }));
    const partial = identityPartial(
      identity.shareEvenY,
      currentIndex(member),
      nonces,
      commitments,
      identity.pubkeyY,
      unhex(request.message),
    );
    if (process.env.COUNCIL_DEBUG) {
      console.log(`[listener ${member.signer.pubkey.slice(0, 8)}] partial computed, publishing`);
    }
    const ciphertext = await member.signer.nip44EncryptTo(
      event.pubkey,
      JSON.stringify({ v: 1, requestId: content.requestId, partials: [{ index: partial.index, partial: toHex(partial.partial) }] }),
    );
    await publishTo(
      relayUrls,
      await member.signer.signEvent({
        kind: Kind.CouncilResponse,
        tags: [["e", event.id], ["p", event.pubkey]],
        content: ciphertext,
      }),
    );
  }

  function currentIndex(member: CouncilMemberBinding): number {
    const share = currentShare();
    if (share) return share.index;
    // DKG wallets have no seed share; the member index lives in the config.
    const known = currentState().members.find((m) => m.npub === member.signer.pubkey);
    if (!known) throw new Error("This device is not a council member");
    return known.index;
  }

  async function handleRequest(event: Event): Promise<void> {
    if (answered.has(event.id)) return;
    answered.add(event.id);
    let content: RequestContent;
    try {
      content = JSON.parse(event.content) as RequestContent;
    } catch {
      return;
    }
    if (process.env.COUNCIL_DEBUG) {
      console.log(
        `[listener ${member.signer.pubkey.slice(0, 8)}] request ${content.requestId?.slice(0, 16)} op=${content.op} reqGen=${content.generation} myGen=${currentState().generation}`,
      );
    }
    if (content.v !== 1 || content.generation !== currentState().generation) return;
    const known = currentState().members.find((m) => m.npub === member.signer.pubkey);
    if (!known) return;

    // Expiry: a request whose window has closed accepts nothing — answering
    // it would waste relay traffic and mean nothing. The member can tell the
    // difference with councilRequestStatus(); the listener simply declines.
    if (content.expiresAt !== undefined && Date.now() > content.expiresAt + EXPIRY_SKEW_MS) {
      if (process.env.COUNCIL_DEBUG) {
        console.log(
          `[listener ${member.signer.pubkey.slice(0, 8)}] request ${content.requestId.slice(0, 12)} expired at ${new Date(content.expiresAt).toISOString()} — declining`,
        );
      }
      return;
    }

    let approved: boolean;
    try {
      approved = Boolean(await member.policy(content, currentState()));
    } catch {
      approved = false;
    }
    if (process.env.COUNCIL_DEBUG) {
      console.log(`[listener ${member.signer.pubkey.slice(0, 8)}] approved=${approved}`);
    }
    if (!approved) return; // Declining is silence: the round just misses this member.

    if (content.op === "open_session" && member.identity) {
      // Session reconstruction: contribute this member's RAW identity share
      // (the reconstructor applies even-Y correction from the public key).
      // DKG wallets: the identity share IS the member's purpose-0 share.
      const share = currentShare();
      const ciphertext = await member.signer.nip44EncryptTo(
        event.pubkey,
        JSON.stringify({
          v: 1,
          requestId: content.requestId,
          index: known.index,
          identityShare: toHex(member.identity.shareRaw),
        }),
      );
      void share;
      await publishTo(
        relayUrls,
        await member.signer.signEvent({
          kind: Kind.CouncilResponse,
          tags: [["e", event.id], ["p", event.pubkey]],
          content: ciphertext,
        }),
      );
      return;
    }
    if ((content.op === "identity_commit" || content.op === "token_transfer") && member.identity) {
      await handleIdentityRound(member, event, content);
      return;
    }
    const isSeedShareRound = content.op !== "random_scalar";
    const share = isSeedShareRound ? currentShare() : null;
    if (isSeedShareRound && !share) {
      // DKG wallets: no seed exists — decline seed-share rounds silently.
      return;
    }
    const body =
      content.op === "random_scalar"
        ? (JSON.stringify({
            v: 1,
            requestId: content.requestId,
            scalar: toHex(crypto.getRandomValues(new Uint8Array(32))),
          }) as string)
        : (JSON.stringify({
            v: 1,
            requestId: content.requestId,
            index: share!.index,
            v1: toHex(share!.v1),
            v2: toHex(share!.v2),
          }) as string);
    const ciphertext = await member.signer.nip44EncryptTo(event.pubkey, body);
    await publishTo(
      relayUrls,
      await member.signer.signEvent({
        kind: Kind.CouncilResponse,
        tags: [
          ["e", event.id],
          ["p", event.pubkey],
        ],
        content: ciphertext,
      }),
    );
  }
}


function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function unhex(value: string): Uint8Array {
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export { scalarFromBytes, scalarToBytes, addScalars, tagValue, pointToHex };
