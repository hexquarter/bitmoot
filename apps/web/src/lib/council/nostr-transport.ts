import { SimplePool } from "nostr-tools";
import type { Event , VerifiedEvent } from "nostr-tools";
import { sha256 } from "@noble/hashes/sha2.js";
import { Kind, normalizeAuthEvent, publishTo, query, relays, tagValue } from "../nostr.ts";
import {
  commitmentsFromState,
  pointToHex,
  type CouncilState,
  type CouncilTransport,
  type QuorumRequest,
  type QuorumContext,
} from "./committee.ts";
import {
  eventToRoundMessage,
  parseEcdsaRoundRequest,
  participateInEcdsaRound,
  roundMessageToEvent,
  runEcdsaRoundSelfCoordinated,
  type EcdsaRoundMessage,
  type EcdsaRoundRequestDetail,
} from "./ecdsa-round-nostr.ts";
import { ThresholdEcdsaParty } from "./threshold-ecdsa.ts";
import { paillierKeyGen, type PaillierKeyPair } from "./paillier.ts";
import {
  scalarFromBytes,
  scalarToBytes,
  verifyShare,
  type SeedShare,
} from "./shamir.ts";
import { addScalars } from "./keys.ts";
import {
  aggregateNonce,
  aggregateSchnorr,
  identityNonces,
  identityPartial,
  verifyPartial,
  type ParticipantKeys,
  type SchnorrCommitment,
  type SchnorrPartial,
} from "./threshold-schnorr.ts";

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
  /**
   * This device's identity share (v2/DKG wallets) — participation in
   * threshold-ECDSA rounds opened through this transport.
   */
  identityShare?: { index: number; v: Uint8Array } | null;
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
  /** Optional hosted combiner (dumb coordinator service). */
  private readonly coordinatorUrl?: string;

  constructor(
    binding: CouncilCoordinatorBinding,
    options?: {
      pool?: SimplePool;
      timeoutMs?: number;
      relayUrls?: string[];
      /** The hosted coordinator: opens rounds + combines partials. */
      coordinatorUrl?: string;
    },
  ) {
    this.binding = binding;
    this.pool = options?.pool ?? new SimplePool();
    this.timeoutMs = options?.timeoutMs ?? 30_000;
    this.relayUrls = options?.relayUrls ?? relays();
    this.coordinatorUrl = options?.coordinatorUrl ?? coordinatorUrlFromEnv();
  }

  /**
   * ASYNC threshold-Schnorr round over the identity shares. Instead of two
   * live collection phases, the initiator:
   *   1. picks one pre-published nonce commitment per member from the
   *      members' `precommit` stock events (public math — no member needs
   *      to be online to be bound),
   *   2. chooses a combination whose aggregate nonce point has even y
   *      (re-choosing within members' stocks otherwise — no restarts),
   *   3. publishes a PERSISTENT request carrying the message digest, the
   *      bound commitments and the governance context,
   *   4. polls for plaintext partials until `need` verify — members
   *      contribute whenever they next come online (hours or days later),
   *      and ANY council device can finalize because partials are public.
   *
   * The request stays on the relays when the in-call poll times out: a
   * retry of the same payment resumes the SAME round (deterministic
   * d-tag from the governance context) instead of starting over.
   */
  async runAsyncIdentityRound(opts: {
    context: { op: string; detail?: string };
    message: Uint8Array;
    identityPubkey: Uint8Array;
    participantKeys: ParticipantKeys;
    need: number;
    onProgress?: (label: string) => void;
    /** How long the in-call poll waits before surfacing "still pending". */
    pollMs?: number;
  }): Promise<Uint8Array> {
    const state = this.binding.state;
    const messageHex = Buffer.from(opts.message).toString("hex");
    const innerOp = opts.context.op;
    const innerDetail = opts.context.detail ?? null;
    const detailPayload = JSON.stringify({ op: innerOp, governance: innerDetail });
    // Deterministic d-tag per payment: a retry (autoPay, next unlock)
    // resumes the same round instead of forking a second one.
    const dtag = innerDetail
      ? `asyncrequest:${Buffer.from(sha256(new TextEncoder().encode(innerDetail))).toString("hex").slice(0, 32)}`
      : `asyncrequest:${requestId({ op: innerOp })}-a`;
    const generation = state.generation;
    const councilPubkeys = state.members.map((m) => m.npub);

    // Resume-or-create: an existing pending request with this d-tag whose
    // message matches is continued; anything else starts fresh.
    const existing = await query(
      { kinds: [Kind.CouncilRequest], "#d": [dtag], authors: councilPubkeys },
      3_000,
      this.relayUrls,
    );
    let roundId: string;
    let bound: { index: number; npub: string; setId: string; hiding: string; binding: string }[];
    let requestEvent: Event;
    const prior = existing
      .filter((e) => e.pubkey === this.binding.signer.pubkey)
      .sort((a, b) => b.created_at - a.created_at)[0];
    if (prior) {
      try {
        const content = JSON.parse(prior.content) as {
          v: number; op: string; generation: number; message: string;
          requestId: string; bound: typeof bound; expiresAt?: number;
        };
        if (
          content.op === "identity_async" && content.generation === generation &&
          content.message === messageHex && (!content.expiresAt || content.expiresAt > Date.now())
        ) {
          roundId = content.requestId;
          bound = content.bound;
          requestEvent = prior;
        } else {
          throw new Error("stale");
        }
      } catch {
        // Stale/mismatched round under this d-tag: a fresh random tag.
        roundId = `${requestId({ op: innerOp })}-a`;
        bound = [];
        requestEvent = null as unknown as Event;
      }
    } else {
      roundId = `${requestId({ op: innerOp })}-a`;
      bound = [];
      requestEvent = null as unknown as Event;
    }

    // Request content builder + revision tracking: rebinds republish the
    // SAME round (same d-tag, same requestId) with a bumped rev, so every
    // device can order request versions deterministically.
    let latestRequestRev = 1;
    const requestContentOf = (boundList: typeof bound) => ({
      v: 1,
      op: "identity_async" as const,
      requestId: roundId,
      generation,
      need: opts.need,
      message: messageHex,
      bound: boundList,
      detail: detailPayload,
      expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
      rev: latestRequestRev,
    });
    const stockRevOf = (e: Event): number => {
      try {
        return (JSON.parse(e.content) as { rev?: number }).rev ?? e.created_at * 1000;
      } catch {
        return 0;
      }
    };

    if (!bound.length || !requestEvent) {
      // Gather pre-published commitment stock from the council members.
      const stockEvents = await query(
        { kinds: [Kind.CouncilRequest], "#d": ["precommit"], authors: councilPubkeys },
        3_000,
        this.relayUrls,
      );
      const stock = new Map<string, { id: string; hiding: string; binding: string; rev: number }[]>();
      for (const e of stockEvents.sort((a, b) => b.created_at - a.created_at || stockRevOf(b) - stockRevOf(a))) {
        if (stock.has(e.pubkey)) continue; // latest per member wins (replaceable)
        try {
          const content = JSON.parse(e.content) as {
            v: number; op: string; generation: number; rev?: number;
            sets: { id: string; hiding: string; binding: string }[];
          };
          if (content.op !== "identity_precommit" || content.generation !== generation) continue;
          stock.set(e.pubkey, content.sets.map((s) => ({ ...s, rev: content.rev ?? e.created_at * 1000 })));
          if (process.env.COUNCIL_DEBUG) {
            console.log(`[async round] stock@${e.created_at} rev=${content.rev ?? "?"} from ${e.pubkey.slice(0, 8)}: ${content.sets.map((s) => s.id.slice(0, 8)).join(",")}`);
          }
        } catch {
          /* malformed stock */
        }
      }
      // Bound members must be known participants (partial verification keys).
      const candidates = state.members
        .filter((m) => opts.participantKeys.has(m.index))
        .map((m) => m.npub)
        .filter((npub) => (stock.get(npub) ?? []).length > 0);
      if (process.env.COUNCIL_DEBUG) {
        console.log(`[async round] stock members: ${[...stock.keys()].map((k) => k.slice(0, 8)).join(",")} | candidates: ${candidates.length}/${opts.need}`);
      }
      // Try combinations for an even-y aggregate nonce point: swapping a
      // member's set for another in their stock re-rolls R without needing
      // anyone online. All the math here is public.
      for (let attempt = 0; attempt < 24 && !bound.length; attempt++) {
        const combo: typeof bound = [];
        for (const npub of candidates) {
          const sets = stock.get(npub) ?? [];
          const pick = sets[attempt % sets.length];
          const member = state.members.find((m) => m.npub === npub)!;
          combo.push({
            index: member.index,
            npub,
            setId: pick.id,
            hiding: pick.hiding,
            binding: pick.binding,
          });
        }
        if (combo.length < opts.need) break;
        const chosen = combo.slice(0, opts.need);
        const comboCommitments: SchnorrCommitment[] = chosen.map((b) => ({
          index: b.index,
          hiding: unhex(b.hiding),
          binding: unhex(b.binding),
        }));
        const R = aggregateNonce(comboCommitments, opts.message);
        if (R[0] === 2) {
          bound = chosen;
        }
      }
      if (!bound.length) {
        throw new Error(
          "No async nonce stock with an even-R combination available — council members unlock to top up their precommit stock, then the round can open",
        );
      }
      requestEvent = await this.binding.signer.signEvent({
        kind: Kind.CouncilRequest,
        created_at: Math.floor(Date.now() / 1000),
        // NIP-70 protected marker at signing time — publishTo then never
        // needs the app's global session to re-sign member-authored events.
        tags: [["d", dtag], ["-", ""], ...bound.map((b) => ["p", b.npub])],
        content: JSON.stringify(requestContentOf(bound)),
      });
      await publishTo(this.relayUrls, requestEvent);
      opts.onProgress?.(
        `Round opened — ${bound.length} members' pre-committed nonces bound; partials accumulate as members come online`,
      );
    }

    const commitments: SchnorrCommitment[] = bound.map((b) => ({
      index: b.index,
      hiding: unhex(b.hiding),
      binding: unhex(b.binding),
    }));
    const partials: SchnorrPartial[] = [];
    const seen = new Set<string>();
    const stockRevAtBind = new Map<string, number>();
    {
      // Remember the stock revision each binding came from — a member whose
      // stock has since been republished (they were online and topped up)
      // can be re-bound to a fresh set when their original binding stalls.
      const stockEvents = await query(
        { kinds: [Kind.CouncilRequest], "#d": ["precommit"], authors: councilPubkeys },
        2_000,
        this.relayUrls,
      );
      for (const e of stockEvents) {
        try {
          const content = JSON.parse(e.content) as { rev?: number };
          if (content.rev) stockRevAtBind.set(e.pubkey, content.rev);
        } catch { /* ignore */ }
      }
    }
    const roundStartedAt = Math.floor(Date.now() / 1000) - 5;
    const deadline = Date.now() + (opts.pollMs ?? 10 * 60_000);
    let lastRebindAttempt = Date.now();
    while (Date.now() < deadline) {
      // Partials are plaintext and reference the ROUND id in their content —
      // query by authors and filter in code, so a rebound request (new event
      // id, same round) never orphans already-collected partials.
      const events = await query(
        { kinds: [Kind.CouncilResponse], authors: councilPubkeys, since: roundStartedAt },
        Math.min(5_000, Math.max(500, deadline - Date.now())),
        this.relayUrls,
      );
      for (const event of events.sort((a, b) => a.created_at - b.created_at)) {
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        try {
          const parsed = JSON.parse(event.content) as {
            v: number; requestId: string; index: number; partial: string;
          };
          if (parsed.v !== 1 || parsed.requestId !== roundId) continue;
          if (partials.some((p) => p.index === parsed.index)) continue;
          const candidate: SchnorrPartial = { index: parsed.index, partial: unhex(parsed.partial) };
          const key = opts.participantKeys.get(candidate.index);
          if (!key) continue;
          const ok = verifyPartial(candidate, commitments, key, opts.identityPubkey, opts.message);
          if (!ok && process.env.COUNCIL_DEBUG) {
            console.log(`[async round] partial from index=${candidate.index} FAILED verification`);
          }
          if (!ok) continue;
          partials.push(candidate);
          opts.onProgress?.(`${partials.length}/${opts.need} partials collected — waiting for the remaining members to come online`);
        } catch {
          /* undecryptable or malformed — not a contribution */
        }
        if (partials.length >= opts.need) break;
      }
      if (partials.length >= opts.need) break;
      // Self-healing: a member whose bound set was consumed elsewhere (or
      // whose stock was empty at open time) refuses silently — the round
      // would pend forever. When their stock has since been republished
      // (they were online), re-bind them to a fresh set and republish the
      // request; already-collected partials survive the rebinding because
      // the poll keys on the round id, not the request event id.
      if (Date.now() - lastRebindAttempt > 15_000 && partials.length < opts.need) {
        lastRebindAttempt = Date.now();
        const missing = bound.filter((b) => !partials.some((p) => p.index === b.index));
        if (missing.length) {
          const freshStock = await query(
            { kinds: [Kind.CouncilRequest], "#d": ["precommit"], authors: councilPubkeys },
            2_000,
            this.relayUrls,
          );
          let changed = false;
          for (const b of missing) {
            const latest = freshStock
              .filter((e) => e.pubkey === b.npub)
              .sort((a, b2) => b2.created_at - a.created_at || stockRevOf(b2) - stockRevOf(a))[0];
            if (!latest) continue;
            try {
              const content = JSON.parse(latest.content) as {
                op: string; generation: number; rev?: number;
                sets: { id: string; hiding: string; binding: string }[];
              };
              if (content.op !== "identity_precommit" || content.generation !== generation) continue;
              const rev = content.rev ?? latest.created_at * 1000;
              if (rev <= (stockRevAtBind.get(b.npub) ?? 0)) continue; // member still offline
              const pick = content.sets[0];
              if (!pick) continue;
              b.setId = pick.id;
              b.hiding = pick.hiding;
              b.binding = pick.binding;
              b.index = state.members.find((m) => m.npub === b.npub)?.index ?? b.index;
              stockRevAtBind.set(b.npub, rev);
              changed = true;
              if (process.env.COUNCIL_DEBUG) {
                console.log(`[async round] rebound ${b.npub.slice(0, 8)} to set ${pick.id.slice(0, 8)} (stock rev ${rev})`);
              }
            } catch { /* malformed */ }
          }
          if (changed) {
            const reboundCommitments = bound.map((b2) => ({
              index: b2.index,
              hiding: unhex(b2.hiding),
              binding: unhex(b2.binding),
            }));
            commitments.length = 0;
            commitments.push(...reboundCommitments);
            const updated = await this.binding.signer.signEvent({
              kind: Kind.CouncilRequest,
              created_at: Math.floor(Date.now() / 1000),
              tags: [["d", dtag], ["-", ""], ...bound.map((b) => ["p", b.npub])],
              content: JSON.stringify({ ...requestContentOf(bound), rev: latestRequestRev + 1 }),
            });
            latestRequestRev = latestRequestRev + 1;
            await publishTo(this.relayUrls, updated);
          }
        }
      }
      await new Promise((r) => setTimeout(r, Math.min(2_000, Math.max(200, deadline - Date.now()))));
    }
    if (partials.length < opts.need) {
      throw new Error(
        `Round pending: ${partials.length}/${opts.need} partials so far — the round stays open on the relays; it completes when the remaining members next unlock (retry to re-check)`,
      );
    }
    const R = aggregateNonce(commitments, opts.message);
    if (R[0] !== 2) throw new Error("Async round produced an odd-R aggregate — open a fresh round");
    return aggregateSchnorr(commitments, partials, opts.message);
  }

  /**
   * Threshold ECDSA (no-keeper wallets): the challenge digest is signed by
   * the committee. Self-coordinated by default; with a coordinator URL the
   * hosted combiner opens the round and combines — this device still
   * participates as a member through its own listener.
   */
  async runEcdsaRound(request: QuorumRequest, digest: Uint8Array): Promise<Uint8Array> {
    const identityPubkey = hexToBytesLocal(this.binding.state.identityPubkey ?? "");
    if (!identityPubkey) throw new Error("No identity pubkey in the council config");
    const councilPubkeys = this.binding.state.members.map((m) => m.npub);
    // Round-level retry: rounds can stall (a slow member, a missed frame) —
    // a FRESH round usually converges. Three attempts, then give up.
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (this.coordinatorUrl) {
          const { roundId, wireRoundId } = await openCoordinatorRound(this.coordinatorUrl, {
            digestHex: Buffer.from(digest).toString("hex"),
            identityPubkeyHex: Buffer.from(identityPubkey).toString("hex"),
            councilPubkeys,
            need: request.need,
            op: request.context.op,
            timeoutMs: request.timeoutMs ?? this.timeoutMs,
          });
          return await this.driveOwnPartyAndAwaitCoordinator({
            roundId,
            wireRoundId,
            identityPubkey,
            councilPubkeys,
            need: request.need,
            op: request.context.op,
            digest,
            timeoutMs: request.timeoutMs ?? this.timeoutMs,
          });
        }
        return await runEcdsaRoundSelfCoordinated({
          signer: {
            pubkey: this.binding.signer.pubkey,
            signEvent: this.binding.signer.signEvent.bind(this.binding.signer),
          },
          identityShare: this.bindingIdentityShare(),
          identityPubkey,
          councilPubkeys,
          need: request.need,
          digest,
          contextOp: request.context.op,
          contextDetail: request.context.detail,
          relayUrls: this.relayUrls,
          timeoutMs: request.timeoutMs ?? this.timeoutMs,
        });
      } catch (error) {
        lastError = error as Error;
      }
    }
    throw lastError ?? new Error("threshold ECDSA rounds failed");
  }

  /** The coordinator-bound device's own identity share (participation). */
  private bindingIdentityShare(): { index: number; v: Uint8Array } | null {
    return this.binding.identityShare ?? null;
  }

  /**
   * COORDINATOR PATH: the hosted combiner opens the round and combines; THIS
   * device still participates as a member — and drives its party through a
   * QUERY loop (reliable) instead of relying on live event dispatch.
   */
  private async driveOwnPartyAndAwaitCoordinator(params: {
    roundId: string;
    wireRoundId: string;
    identityPubkey: Uint8Array;
    councilPubkeys: string[];
    need: number;
    op: string;
    digest: Uint8Array;
    timeoutMs: number;
  }): Promise<Uint8Array> {
    // The device's participation runs through its own listener (the round
    // request is p-tagged to every council member); the hosted coordinator
    // combines what all members broadcast. Wait on the API round id: it is
    // stable across the coordinator's subset rotations.
    return waitForCoordinatorSignature(this.coordinatorUrl!, params.roundId, this.relayUrls, params.timeoutMs + 10_000);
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
      // NIP-70 protected marker at signing time — publishTo then never
      // needs the app's global session to re-sign member-authored events.
      tags: [
        ["d", id],
        ["-", ""],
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
      // NIP-70 protected marker at signing time — publishTo then never
      // needs the app's global session to re-sign member-authored events.
      tags: [["d", id], ["-", ""], ...memberPubkeys.map((p) => ["p", p])],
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

  /**
   * Publish through THIS device's pool. NIP-42 auth is per-connection and
   * the relay requires authed == author, so a member device must publish
   * as ITSELF — never through a shared/global pool (runbook §9).
   */
  const publishViaDevicePool = async (event: Event): Promise<void> => {
    let toPublish = event;
    // NIP-70: protected marker (["-", ""] tag, part of the signature) —
    // re-sign with this device's signer if the builder didn't include it.
    if (!event.tags.some((t) => t[0] === "-")) {
      toPublish = await member.signer.signEvent({
        kind: event.kind,
        created_at: event.created_at,
        tags: [...event.tags, ["-", ""]],
        content: event.content,
      });
    }
    const results = pool.publish(relayUrls, toPublish, {
      maxWait: 8000,
      onauth: (authTemplate) => member.signer.signEvent(normalizeAuthEvent(authTemplate)) as Promise<VerifiedEvent>,
    });
    const settled = await Promise.allSettled(results);
    if (!settled.some((r) => r.status === "fulfilled")) {
      const reasons = settled.map((r) => (r.status === "rejected" ? String(r.reason).slice(0, 80) : "ok"));
      throw new Error(`publish rejected on all relays: ${reasons.join(" | ")}`);
    }
  };
  /** Round-1 nonce pairs awaiting their phase-2 signing request. */
  const nonceStore = new Map<string, { d: Uint8Array; e: Uint8Array }>();
  const currentState = () =>
    typeof member.state === "function" ? member.state() : member.state;
  const currentShare = (): SeedShare | null =>
    typeof member.share === "function" ? member.share() : member.share;


  const ecdsaParties = new Map<string, ThresholdEcdsaParty>();
  /** Cached Paillier keys per device — warmed at listener start (keygen
   *  blocks the event loop for ~450ms, which must not happen mid-round). */
  const paillierKeys = new Map<string, Promise<PaillierKeyPair>>();

  // ─── FROST nonce pre-commitment stock ──────────────────────────────────
  // Asynchronous rounds: each member publishes FRESH nonce COMMITMENTS
  // (public) whenever they unlock, keeping the secret nonces on-device.
  // A round initiator then binds pre-published commitments to its request
  // instead of waiting for members to be online — members contribute
  // partials whenever they next appear. Single-use is enforced in phase
  // two: a commitment bound by two requests is refused by every honest
  // member (the relay transcript orders the binding by created_at).
  const PRECOMMIT_STORE = `bitmoot.frostprecommit.${member.signer.pubkey.slice(0, 16)}`;
  const PRECOMMIT_STOCK = 4;
  interface PrecommitSecret {
    id: string;
    d: string;
    e: string;
    hiding: string;
    binding: string;
    createdAt: number;
    generation: number;
  }

  const loadPrecommitSecrets = (): PrecommitSecret[] => {
    try {
      const raw = JSON.parse(localStorage.getItem(PRECOMMIT_STORE) ?? "[]") as PrecommitSecret[];
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  };
  const savePrecommitSecrets = (sets: PrecommitSecret[]): void => {
    try {
      localStorage.setItem(PRECOMMIT_STORE, JSON.stringify(sets));
    } catch {
      /* storage unavailable (test harness) — precommits stay in-memory */
    }
  };
  const hex = (b: Uint8Array): string => Array.from(b).map((x) => x.toString(16).padStart(2, "0")).join("");

  /** Publishes the public half of every unused secret nonce, topping the
   *  stock up to PRECOMMIT_STOCK. Secret nonces never leave the device.
   *  SERIALIZED: refreshes run one at a time through a queue — concurrent
   *  refreshes would read-modify-write the local stock (lost consumptions)
   *  and publish ambiguous same-second events. */
  let precommitQueue: Promise<void> = Promise.resolve();
  const refreshPrecommitStock = (): Promise<void> => {
    const run = precommitQueue.then(async () => {
    try {
      const generation = currentState().generation;
      const secrets = loadPrecommitSecrets().filter((s) => s.generation === generation);
      while (secrets.length < PRECOMMIT_STOCK) {
        const nonce = identityNonces();
        secrets.push({
          id: crypto.randomUUID(),
          d: hex(nonce.d),
          e: hex(nonce.e),
          hiding: hex(nonce.commitment.hiding),
          binding: hex(nonce.commitment.binding),
          createdAt: Math.floor(Date.now() / 1000),
          generation,
        });
      }
      // Prune other generations and overflow beyond the stock.
      const kept = secrets.slice(0, PRECOMMIT_STOCK);
      savePrecommitSecrets(kept);
      const event = await member.signer.signEvent({
        kind: Kind.CouncilRequest,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["d", "precommit"]],
        content: JSON.stringify({
          v: 1,
          op: "identity_precommit",
          generation,
          // Monotonic revision: same-second republishes must have a
          // deterministic order for initiators reading the stock.
          rev: Date.now(),
          sets: kept.map(({ id, hiding, binding, createdAt }) => ({ id, hiding, binding, createdAt })),
        }),
      });
      await publishViaDevicePool(event);
      if (process.env.COUNCIL_DEBUG) {
        console.log(`[listener ${member.signer.pubkey.slice(0, 8)}] stock@${event.created_at} rev=${event.tags.length}: ${kept.map((s) => s.id.slice(0, 8)).join(",")}`);
      } else {
        console.info(`[listener ${member.signer.pubkey.slice(0, 8)}] precommit stock: ${kept.length} sets published`);
      }
    } catch (error) {
      console.info(`[listener ${member.signer.pubkey.slice(0, 8)}] precommit refresh failed: ${String(error).slice(0, 120)}`);
    }
  });
    precommitQueue = run.catch(() => {});
    return run;
  };
  void refreshPrecommitStock();


  // NOTE: two separate single-filter subscriptions. nostr-tools' subscribe
  // path wraps a filters ARRAY into a nested array on the wire
  // (["REQ", id, [[f1],[f2]]]) which strict relays (strfry) reject with
  // "bad req: provided filter is not an object" — single-object filters
  // produce the correct frame. The listener dedups by event id, so history
  // replays are harmless.
  const onEvent = (event: Event) => {
    handleEvent(event).catch((error) => {
      if (process.env.COUNCIL_DEBUG) {
        console.log(`[listener ${member.signer.pubkey.slice(0, 8)}] handler error:`, String(error).slice(0, 160));
      }
    });
  };
  const unsub1 = pool.subscribeMany(
    relayUrls,
    { kinds: [Kind.CouncilRequest], "#p": [member.signer.pubkey] } as never,
    { onevent: onEvent },
  );
  const unsub2 = pool.subscribeMany(
    relayUrls,
    { kinds: [Kind.CouncilResponse], since: Math.floor(Date.now() / 1000) } as never,
    { onevent: onEvent },
  );

  return () => {
    unsub1.close();
    unsub2.close();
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
      await publishViaDevicePool(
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
    await publishViaDevicePool(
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

  /**
   * Member side of an ASYNC identity round: the request was published
   * earlier (possibly days ago), carries the message digest, the bound
   * pre-published nonce commitments and the governance context. When this
   * device comes online and sees it, it verifies governance under its own
   * policy, computes its partial with the LOCAL secret nonces for its
   * bound set, consumes that set from its stock, and publishes the partial
   * IN PLAINTEXT — any council device (not just the initiator) can then
   * finalize, so the round outlives the initiator.
   */
  async function handleAsyncIdentityRound(
    member: CouncilMemberBinding,
    event: Event,
    content: {
      requestId: string;
      op?: string;
      generation?: number;
      message?: string;
      bound?: { npub: string; index: number; setId: string; hiding: string; binding: string }[];
      detail?: string;
    },
  ): Promise<void> {
    const state = currentState();
    if (content.generation !== state.generation) return;
    const identity = member.identity;
    if (!identity) return;
    const mine = (content.bound ?? []).find((b) => b.npub === member.signer.pubkey);
    if (!mine) return;
    // Governance: the same policy the live rounds run, unwrapping the
    // async payload (money-moving rounds carry the payment context).
    let inner: { op?: string; governance?: string } = {};
    try {
      inner = JSON.parse(content.detail ?? "{}") as typeof inner;
    } catch {
      /* no detail — protocol round */
    }
    const approved = await member.policy(
      { op: inner.op ?? content.op, detail: inner.governance },
      state,
    );
    if (!approved) {
      if (process.env.COUNCIL_DEBUG) {
        console.log(`[listener ${member.signer.pubkey.slice(0, 8)}] async round ${content.requestId.slice(0, 10)} refused by policy`);
      }
      return;
    }
    // Dedup across replays: consumption removes the secret from the stock,
    // so a second handling finds nothing and skips (persistent protection).
    const secrets = loadPrecommitSecrets();
    const mineSecret = secrets.find((s) => s.id === mine.setId);
    if (!mineSecret) {
      if (process.env.COUNCIL_DEBUG) {
        console.log(`[listener ${member.signer.pubkey.slice(0, 8)}] async round: no local secret for set ${mine.setId.slice(0, 10)}`);
      }
      return;
    }
    const nonces = { d: unhex(mineSecret.d), e: unhex(mineSecret.e) };
    const commitments = (content.bound ?? []).map((b) => ({
      index: b.index,
      hiding: unhex(b.hiding),
      binding: unhex(b.binding),
    }));
    const partial = identityPartial(
      identity.shareEvenY,
      mine.index,
      nonces,
      commitments,
      identity.pubkeyY,
      unhex(content.message ?? ""),
    );
    // Consume the set and republish the (smaller) stock.
    savePrecommitSecrets(secrets.filter((s) => s.id !== mine.setId));
    void refreshPrecommitStock();
    await publishViaDevicePool(
      await member.signer.signEvent({
        kind: Kind.CouncilResponse,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["e", event.id]],
        content: JSON.stringify({
          v: 1,
          requestId: content.requestId,
          index: partial.index,
          partial: toHex(partial.partial),
        }),
      }),
    );
    if (process.env.COUNCIL_DEBUG) {
      console.log(`[listener ${member.signer.pubkey.slice(0, 8)}] async partial published for ${content.requestId.slice(0, 10)}`);
    }
  }


  function myIdentityPiece(): { index: number; v: Uint8Array } | null {
    const identity = member.identity;
    const state = currentState();
    if (!identity) return null;
    const index = state.members.find((m) => m.npub === member.signer.pubkey)?.index;
    if (!index) return null;
    return { index, v: identity.shareRaw };
  }

  function warmPaillierKey(): Promise<PaillierKeyPair> | null {
    const identity = member.identity;
    if (!identity) return null;
    const existing = paillierKeys.get("device");
    if (existing) return existing;
    // paillierKeyGen is synchronous CPU — start it on a future tick so the
    // listener's subscription is live first.
    const promise = new Promise<PaillierKeyPair>((resolve) => {
      setTimeout(() => resolve(paillierKeyGen()), 0);
    });
    paillierKeys.set("device", promise);
    return promise;
  }
  void warmPaillierKey();

  async function publishRoundMessages(messages: EcdsaRoundMessage[], roundId: string): Promise<void> {
    for (const message of messages) {
      // Retry: the shared pool's publish timeout can lapse while the event
      // loop is busy (keygen, other rounds) — a transient retry fixes it.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await publishViaDevicePool(
            await roundMessageToEvent(member.signer, message),
          );
          if (message.kind === "partial" && process.env.ECDSA_DEBUG) {
            const party = ecdsaParties.get(roundId);
            if (party) {
              const s = party.debugState(roundId);
              console.log(`[listener ${member.signer.pubkey.slice(0, 6)}] PARTIAL DUMP round=${roundId.slice(-10)} k=${s.k.toString(16)} u=${s.u.toString(16)} ownW=${s.ownW?.toString(16)} c=${s.c?.toString(16)} r=${s.r?.toString(16)} points=${JSON.stringify(s.points)}`);
            }
          }
          break;
        } catch (error) {
          if (process.env.ECDSA_DEBUG) {
            console.log(`[listener ${member.signer.pubkey.slice(0, 6)}] publish failed (${message.kind}): ${(error as Error).message.slice(0, 80)}`);
          }
          if (attempt === 2) throw error;
          await sleep(400);
        }
      }
    }
    void roundId;
  }

  async function handleEcdsaRoundMessage(event: Event): Promise<void> {
    if (answered.has(event.id)) return;
    answered.add(event.id);
    const message = eventToRoundMessage(event);
    if (!message) {
      if (process.env.ECDSA_DEBUG) {
        console.log(`[listener ${member.signer.pubkey.slice(0, 6)}] 30084 parse FAILED: ${event.content.slice(0, 120)}`);
      }
      return;
    }
    const roundId = message.roundId;
    const party = ecdsaParties.get(roundId);
    if (process.env.ECDSA_DEBUG) {
      console.log(`[listener ${member.signer.pubkey.slice(0, 6)}] ${message.kind} from=${message.from} to=${"to" in message ? message.to : "-"} party=${party ? party.index : "none"}`);
    }
    if (!party) return;
    const responses = party.handle(message);
    if (responses.length) await publishRoundMessages(responses, roundId);
  }

  async function handleEcdsaRoundRequest(event: Event, content: RequestContent): Promise<void> {
    if (!content.detail) return;
    const detail = JSON.parse(content.detail) as EcdsaRoundRequestDetail;
    if (ecdsaParties.has(detail.roundId)) return;
    const me = myIdentityPiece();
    if (process.env.ECDSA_DEBUG) {
      console.log(`[listener ${member.signer.pubkey.slice(0, 6)}] round req ${detail.roundId} me=${me ? me.index : "none"} participants=[${detail.participants}]`);
    }
    if (!me || !detail.participants.includes(me.index)) return;
    const state = currentState();
    // The request's op IS the policy op ("sign_ecdsa_auth" today) — the
    // member's own policy decides under its local governance state.
    const approved = await member.policy(
      { op: content.op, detail: content.detail },
      state,
    );
    if (!approved) return;
    const party = await participateInEcdsaRound({
      signer: member.signer,
      identityShare: me,
      detail,
      keyPair: await paillierKeys.get("device"),
      publish: (messages) => publishRoundMessages(messages, detail.roundId),
    });
    if (!party) return;
    ecdsaParties.set(detail.roundId, party);
    // LATE-JOIN REPLAY: members who joined after the round opened missed the
    // earlier announces/MtA traffic — feed the round's relay history through
    // the party (its per-sender maps are idempotent, so replays are safe).
    const history = await query(
      // strfry does not index custom tag names — collect by the council's
      // authors; the round filter is applied in code by the party parser.
      { kinds: [Kind.CouncilResponse], authors: currentState().members.map((m) => m.npub) },
      3_000,
      relayUrls,
    );
    const kindRank = (e: Event): number => (eventToRoundMessage(e)?.kind === "announce" ? 0 : 1);
    for (const event of history.sort((a, b) => a.created_at - b.created_at || kindRank(a) - kindRank(b))) {
      const message = eventToRoundMessage(event);
      if (!message || message.from === me.index) continue;
      const responses = party.handle(message);
      if (responses.length) await publishRoundMessages(responses, detail.roundId);
    }
  }

  async function handleEvent(event: Event): Promise<void> {
    if (process.env.ECDSA_DEBUG) {
      const probe = (() => { try { return JSON.parse(event.content as string).op ?? ""; } catch { return "?"; } })();
      console.log(`[listener ${member.signer.pubkey.slice(0, 6)}] event kind=${event.kind} op=${probe}`);
    }
    if (event.kind === Kind.CouncilResponse) {
      await handleEcdsaRoundMessage(event);
      return;
    }
    let content: RequestContent;
    try {
      content = JSON.parse(event.content) as RequestContent;
    } catch {
      return;
    }
    // Any request whose detail parses as an ECDSA round detail is a round —
    // the op inside is the POLICY op and the member policy decides.
    if (parseEcdsaRoundRequest(event)) {
      await handleEcdsaRoundRequest(event, content);
      return;
    }
    await handleRequest(event, content);
  }

  async function handleRequest(event: Event, content?: RequestContent): Promise<void> {
    if (answered.has(event.id)) return;
    answered.add(event.id);
    if (!content) {
    try {
      content = JSON.parse(event.content) as RequestContent;
    } catch {
      return;
    }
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
      await publishViaDevicePool(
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
    if (content.op === "identity_async" && member.identity) {
      await handleAsyncIdentityRound(member, event, content);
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
    await publishViaDevicePool(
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

/** The hosted coordinator URL (deployment config; empty = self-coordinated). */
function coordinatorUrlFromEnv(): string | undefined {
  const fromGlobal = (globalThis as { __BITMOOT_COORDINATOR_URL__?: string }).__BITMOOT_COORDINATOR_URL__;
  let fromEnv: string | undefined;
  try {
    fromEnv = (import.meta as { env?: { VITE_COORDINATOR_URL?: string } }).env?.VITE_COORDINATOR_URL;
    if (!fromEnv && typeof process !== "undefined") fromEnv = process.env?.BITMOOT_COORDINATOR_URL;
  } catch {
    /* non-vite runtime */
  }
  return fromGlobal?.trim() || fromEnv?.trim() || undefined;
}

/** Opens a round on the hosted coordinator. */
async function openCoordinatorRound(
  baseUrl: string,
  body: { digestHex: string; identityPubkeyHex: string; councilPubkeys: string[]; need: number; op?: string; timeoutMs?: number },
): Promise<{ roundId: string; wireRoundId: string }> {
  const response = await fetch(`${baseUrl}/v1/rounds`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Coordinator rejected the round: ${await response.text()}`);
  const { roundId, wireRoundId } = (await response.json()) as { roundId: string; wireRoundId: string };
  return { roundId, wireRoundId };
}

/** Waits for the coordinator's combined signature (HTTP poll + Nostr events). */
async function waitForCoordinatorSignature(
  baseUrl: string,
  roundId: string,
  relayUrls: string[],
  timeoutMs = 120_000,
): Promise<Uint8Array> {
  const deadline = Date.now() + timeoutMs;
  // Fast path: the result event on the relays.
  while (Date.now() < deadline) {
    const results = await query(
      { kinds: [30088], "#d": [roundId] },
      2_000,
      relayUrls,
    );
    if (results.length) {
      const content = JSON.parse(results[0].content) as { signatureHex: string };
      return hexToBytesLocal(content.signatureHex);
    }
    try {
      const response = await fetch(`${baseUrl}/v1/rounds/${roundId}/signature`);
      if (response.ok) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length === 64) return bytes;
      }
    } catch {
      // Coordinator unreachable — keep polling the relays.
    }
    await sleep(1_000);
  }
  throw new Error("Coordinator round did not produce a signature in time");
}

function hexToBytesLocal(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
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
