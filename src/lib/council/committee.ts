import { mnemonicToSeed, generateMnemonic } from "@scure/bip39";
import { wordlist as englishWordlist } from "@scure/bip39/wordlists/english.js";
import {
  councilAccountNumber,
  deriveAccountSecret,
  pubkeyOf,
  type CouncilNetworkConfig,
} from "./keys.ts";
import {
  canonicalSeed,
  combineDeliveries,
  deliveryFor,
  splitWithCommitments,
  sumCommitments,
  verifyShare,
  type CouncilCommitments,
  type ReshareDelivery,
  type ResharePackage,
  type SeedShare,
} from "./shamir.ts";
import { scalarToBytes } from "./shamir.ts";

/**
 * The council runtime for a threshold (M-of-N) wallet: members hold Shamir
 * shares of the seed, a keeper holds the identity key, and every quorum
 * round collects M verified contributions through a transport that each
 * member's device answers under its own policy.
 *
 * In production the transport is Nostr (NIP-44 encrypted share events,
 * `nostr-transport.ts`); the in-process transport here stands in for tests
 * and lets a member refuse or turn stale.
 */

export interface QuorumContext {
  /** What the round is for, e.g. "prepare_transfer" / "sign_frost". */
  op: string;
  /** Human-readable detail (proposal id, recipient, amount) for the policy. */
  detail?: string;
}

/** A coordinator's request for M verified contributions. */
export interface QuorumRequest {
  context: QuorumContext;
  /** How many contributions the round needs (the council threshold). */
  need: number;
  /** Deadline in ms; the transport throws when it passes without quorum. */
  timeoutMs?: number;
}

export interface CouncilTransport {
  /**
   * Collects `request.need` valid shares of the CURRENT generation. Invalid
   * or stale shares are rejected by the transport, not counted.
   */
  collectShares(request: QuorumRequest): Promise<SeedShare[]>;
  /** Collects random scalar contributions for jointly generated keys. */
  collectRandomScalars(request: QuorumRequest, count: number): Promise<Uint8Array[]>;
}

/**
 * The published council state. Addressable on Nostr (kind 30082) so every
 * device converges on the current generation; shares only count against the
 * generation they verify against.
 */
export interface CouncilState {
  version: 1;
  /** Bumped on every rotation; old shares verify only against old commitments. */
  generation: number;
  /** M of N: contributions needed per round. */
  threshold: number;
  /** Member npubs with their share index (x coordinate). */
  members: { npub: string; index: number }[];
  /** Feldman commitment vectors for the seed halves. */
  commitments: { c1: string[]; c2: string[] };
  /**
   * The identity key is Shamir-shared separately (same M) for threshold
   * Schnorr over token movements. These fields are absent on legacy configs.
   */
  identityCommitments?: { c1: string[]; c2: string[] };
  /** The wallet identity pubkey (compressed hex). */
  identityPubkey?: string;
  /** The identity tree's public chain code, for the Breez-layer signer. */
  identityChainCode?: string;
  createdAt: number;
}

export function commitmentsFromState(state: CouncilState): CouncilCommitments {
  const fromHex = (hex: string[]): Uint8Array[] => hex.map((h) => hexToBytes(h));
  function hexToBytes(hex: string): Uint8Array {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  return { c1: fromHex(state.commitments.c1), c2: fromHex(state.commitments.c2) };
}

/**
 * One member's device: a share of the current generation and the policy that
 * guards it. A member whose policy refuses never produces a contribution;
 * the transport times out if quorum cannot be met.
 */
export class CouncilMember {
  readonly npub: string;
  private state: CouncilState;
  private share: SeedShare;
  private policy: (context: QuorumContext, state: CouncilState) => boolean;

  constructor(
    npub: string,
    state: CouncilState,
    share: SeedShare,
    policy?: (context: QuorumContext, state: CouncilState) => boolean,
  ) {
    this.npub = npub;
    this.state = state;
    this.share = share;
    this.policy = policy ?? (() => true);
  }

  /** Replaces the member's share after a rotation (new generation). */
  adoptGeneration(state: CouncilState, share: SeedShare): void {
    if (!verifyShare(share, commitmentsFromState(state))) {
      throw new Error("Refusing to adopt a share that fails verification");
    }
    this.state = state;
    this.share = share;
  }

  /** Swaps the guarding policy (test hook; production policies are static). */
  setPolicy(policy: (context: QuorumContext, state: CouncilState) => boolean): void {
    this.policy = policy;
  }

  /** Refuses every round until called with a new policy. */
  refuseAll(): void {
    this.setPolicy(() => false);
  }

  restoreDefaultPolicy(): void {
    this.setPolicy(() => true);
  }

  /**
   * This device's own share of its current generation — used by the rotation
   * ceremony, which runs on the same device.
   */
  exportShare(): SeedShare {
    return { ...this.share };
  }

  /** The generation this device's share belongs to. */
  generation(): number {
    return this.state.generation;
  }

  /** A contribution for a round, or null when the policy refuses. */
  answerShare(request: QuorumRequest): SeedShare | null {
    if (request.need !== this.state.threshold || !this.policy(request.context, this.state)) {
      return null;
    }
    // Stale shares are worthless: a member must hold the current generation.
    return verifyShare(this.share, commitmentsFromState(this.state)) ? { ...this.share } : null;
  }

  answerRandomScalar(request: QuorumRequest): Uint8Array | null {
    if (!this.policy(request.context, this.state)) return null;
    return crypto.getRandomValues(new Uint8Array(32));
  }

  /** Builds this member's resharing package for a rotation. */
  buildResharePackage(contributorIndices: number[], newThreshold: number): ResharePackage {
    return buildResharePackageFn(this.share, contributorIndices, newThreshold);
  }

  /** Assembles the member's new share from contributor deliveries. */
  applyReshare(
    nextState: CouncilState,
    deliveries: ReshareDelivery[],
    combinedCommitments: CouncilCommitments,
  ): void {
    const share = combineDeliveries(
      deliveries,
      nextState.members.find((m) => m.npub === this.npub)!.index,
      nextState.threshold,
      combinedCommitments,
    );
    this.adoptGeneration(nextState, share);
  }
}

// Avoids duplicating the math: shamir.ts is the single home for it.
import { buildResharePackage as buildResharePackageFn } from "./shamir.ts";

/** Collects quorum contributions from members; refuses below the threshold. */
export class InProcessCouncilTransport implements CouncilTransport {
  readonly members: CouncilMember[];
  private recentContexts: QuorumContext[] = [];
  private timeoutMs: number;

  constructor(members: CouncilMember[], timeoutMs = 5_000) {
    this.members = members;
    this.timeoutMs = timeoutMs;
  }

  contexts(): QuorumContext[] {
    return this.recentContexts;
  }

  async collectShares(request: QuorumRequest): Promise<SeedShare[]> {
    this.recentContexts.push(request.context);
    const deadline = Date.now() + (request.timeoutMs ?? this.timeoutMs);
    const contributions: SeedShare[] = [];
    for (const member of this.members) {
      const share = member.answerShare(request);
      if (share) contributions.push(share);
      if (contributions.length >= request.need) return contributions;
      if (Date.now() > deadline) break;
    }
    throw new Error(
      `Quorum refused: ${contributions.length}/${request.need} contributions for "${request.context.op}"` +
        (request.context.detail ? ` (${request.context.detail})` : ""),
    );
  }

  async collectRandomScalars(request: QuorumRequest, count: number): Promise<Uint8Array[]> {
    this.recentContexts.push(request.context);
    const scalars: Uint8Array[] = [];
    for (const member of this.members) {
      const scalar = member.answerRandomScalar(request);
      if (scalar) scalars.push(scalar);
      if (scalars.length >= count) return scalars;
    }
    throw new Error(
      `Quorum refused: ${scalars.length}/${count} random contributions for "${request.context.op}"`,
    );
  }
}

/** Identity-key holder (the executing admin device in BitMoot's flow). */
export interface CouncilKeeper {
  identitySecret: Uint8Array;
}

export interface CreatedCouncilWallet {
  config: CouncilNetworkConfig;
  /** The published council state (kind 30082 content). */
  state: CouncilState;
  /** One member device per dealt share, in member order. */
  members: CouncilMember[];
  keeper: CouncilKeeper;
  identityPublicKey: Uint8Array;
  /** The canonical seed — kept ONLY by the creator for the ceremony handoff. */
  seed: Uint8Array;
}

export interface CreateCouncilOptions {
  npubs: string[];
  /** M of N. */
  threshold: number;
}

/**
 * Creates a threshold council wallet from a mnemonic: Shamir-splits the seed
 * (M-of-N) with Feldman commitments, deals one share per member, and hands
 * the identity key (derived from the seed at wallet creation) to the keeper.
 * No member holds — or can reconstruct — the seed alone.
 */
export async function createCouncilWallet(
  mnemonic: string,
  network: string,
  options: CreateCouncilOptions,
): Promise<CreatedCouncilWallet> {
  if (options.threshold < 2) throw new Error("A council threshold must be at least 2");
  if (options.threshold > options.npubs.length) {
    throw new Error("Threshold cannot exceed the member count");
  }
  const config: CouncilNetworkConfig = {
    network,
    accountNumber: councilAccountNumber(network),
  };
  // Canonicalize: the wallet's seed is the reduced-scalar form, so every
  // reconstruction (initial or rotated) derives the same keys.
  const seed = canonicalSeed(await mnemonicToSeed(mnemonic));
  const indices = options.npubs.map((_, i) => i + 1);
  const { shares, commitments } = splitWithCommitments(seed, options.threshold, indices);
  const state: CouncilState = {
    version: 1,
    generation: 1,
    threshold: options.threshold,
    members: options.npubs.map((npub, i) => ({ npub, index: indices[i] })),
    commitments: {
      c1: commitments.c1.map(pointToHex),
      c2: commitments.c2.map(pointToHex),
    },
    createdAt: Date.now(),
  };
  const members = shares.map((share, i) => new CouncilMember(options.npubs[i], state, share));
  const identitySecret = deriveAccountSecret(seed, config, 0);
  return {
    config,
    state,
    members,
    keeper: { identitySecret },
    identityPublicKey: pubkeyOf(identitySecret),
    seed,
  };
}

export function pointToHex(point: Uint8Array): string {
  return Array.from(point).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A fresh 12-word test mnemonic. */
export function generateTestMnemonic(): string {
  return generateMnemonic(englishWordlist, 128);
}

export {
  combineDeliveries,
  deliveryFor,
  scalarToBytes,
  splitWithCommitments,
  sumCommitments,
  verifyShare,
};
export type { ReshareDelivery, ResharePackage, SeedShare };
