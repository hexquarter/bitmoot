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
import {
  dealPurposeKeys,
  deriveSharedChild,
  verifyScalarShare,
  type ScalarShare,
  type SharedKey,
} from "./threshold-derive.ts";
import {
  assembleDkgMemberShare,
  createDkgContribution,
  dkgPurposeMaterial,
  DKG_PURPOSES,
  type DkgContribution,
} from "./dkg.ts";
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
  /**
   * Feldman commitment vectors for the seed halves. Present on seed-based
   * wallets; ABSENT on DKG wallets (dkg.ts) — they have no seed at all.
   */
  commitments?: { c1: string[]; c2: string[] };
  /**
   * v2: the Spark purpose keys (`m/8797555'/{account}'/{p}'`, p = 0..4),
   * each Shamir-shared M-of-N with Feldman commitments. With these published,
   * every runtime key is derived ADDITIVELY on the member shares (see
   * threshold-derive.ts) — the seed is never reconstructed after genesis.
   * Absent on legacy (pre-v2) configs.
   */
  purposes?: Record<
    number,
    { commitments: string[]; pubkey: string; chainCode: string }
  >;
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
  if (!state.commitments) {
    throw new Error("Wallet has no seed commitments (DKG wallet) — seed-share operations are unavailable");
  }
  const fromHex = (hex: string[]): Uint8Array[] => hex.map((h) => hexToBytes(h));
  function hexToBytes(hex: string): Uint8Array {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  return { c1: fromHex(state.commitments.c1), c2: fromHex(state.commitments.c2) };
}

/** Parses one published purpose key from the CouncilConfig into a SharedKey. */
export function sharedKeyFromState(published: {
  commitments: string[];
  pubkey: string;
  chainCode: string;
}): SharedKey {
  const bytes = (hex: string): Uint8Array => {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  };
  return {
    commitments: { c: published.commitments.map(bytes) },
    pubkey: bytes(published.pubkey),
    chainCode: bytes(published.chainCode),
  };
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
  /** v2: this member's shares of the purpose keys, by purpose number. */
  private purposeShares: Map<number, ScalarShare>;
  private policy: (context: QuorumContext, state: CouncilState) => boolean;

  constructor(
    npub: string,
    state: CouncilState,
    share: SeedShare,
    policy?: (context: QuorumContext, state: CouncilState) => boolean,
    purposeShares?: Map<number, ScalarShare>,
  ) {
    this.npub = npub;
    this.state = state;
    this.share = share;
    this.purposeShares = purposeShares ?? new Map();
    this.policy = policy ?? (() => true);
  }

  /** Replaces the member's share after a rotation (new generation). */
  adoptGeneration(state: CouncilState, share: SeedShare, purposeShares?: Map<number, ScalarShare>): void {
    if (!verifyShare(share, commitmentsFromState(state))) {
      throw new Error("Refusing to adopt a share that fails verification");
    }
    this.state = state;
    this.share = share;
    if (purposeShares) this.purposeShares = purposeShares;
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

  /**
   * v2: derives this member's share of a purpose key's non-hardened child,
   * LOCALLY — no quorum round, no coordinator, no secret assembled anywhere.
   * One HMAC and one scalar add on the member's device. Throws on legacy
   * wallets without published purpose keys, or when the member's share
   * fails verification against the current generation.
   */
  derivePurposeChild(purpose: number, index: number): { share: ScalarShare; key: SharedKey; effectiveIndex: number } {
    const published = this.state.purposes?.[purpose];
    const own = this.purposeShares.get(purpose);
    if (!published || !own) {
      throw new Error(`No v2 purpose shares for purpose ${purpose} (legacy wallet?)`);
    }
    const parent = sharedKeyFromState(published);
    if (!verifyScalarShare(own, parent.commitments)) {
      throw new Error("Purpose share fails verification against the current generation");
    }
    return deriveSharedChild(own, parent, index);
  }

  /** This member's raw share of one purpose key (rotation ceremonies). */
  exportPurposeShare(purpose: number): ScalarShare | null {
    return this.purposeShares.get(purpose) ?? null;
  }

  /** A contribution for a round, or null when the policy refuses. */
  answerShare(request: QuorumRequest): SeedShare | null {
    if (request.need !== this.state.threshold || !this.policy(request.context, this.state)) {
      return null;
    }
    if (!this.state.commitments) return null; // DKG wallet: no seed shares exist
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
      if (contributions.length >= request.need) return contributions;
      // Deadline BEFORE accepting: a contribution that would count after the
      // window closed is refused — expired requests accept nothing.
      if (Date.now() > deadline) break;
      const share = member.answerShare(request);
      if (share) contributions.push(share);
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
  // v2: extract the Spark purpose keys from the seed (the LAST time the seed
  // is ever touched) and Shamir-share each one M-of-N. From here on every
  // runtime key is derived additively on the shares — no reconstruction.
  const dealt = dealPurposeKeys(seed, config, options.threshold, indices);
  const purposes: CouncilState["purposes"] = {};
  const purposeSharesByMember = new Map<number, Map<number, ScalarShare>>();
  for (const [purpose, material] of dealt) {
    purposes[purpose] = {
      commitments: material.commitments.c.map(pointToHex),
      pubkey: pointToHex(material.pubkey),
      chainCode: pointToHex(material.chainCode),
    };
    material.shares.forEach((share, i) => {
      let memberShares = purposeSharesByMember.get(i);
      if (!memberShares) {
        memberShares = new Map();
        purposeSharesByMember.set(i, memberShares);
      }
      memberShares.set(purpose, share);
    });
  }
  const state: CouncilState = {
    version: 1,
    generation: 1,
    threshold: options.threshold,
    members: options.npubs.map((npub, i) => ({ npub, index: indices[i] })),
    commitments: {
      c1: commitments.c1.map(pointToHex),
      c2: commitments.c2.map(pointToHex),
    },
    purposes,
    createdAt: Date.now(),
  };
  const members = shares.map(
    (share, i) => new CouncilMember(options.npubs[i], state, share, undefined, purposeSharesByMember.get(i)),
  );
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

// ─── DKG creation path (Phase 2): no seed exists, ever ─────────────────────

export interface CreatedCouncilWalletDkg {
  config: CouncilNetworkConfig;
  /** The published council state — purpose keys only, NO seed commitments. */
  state: CouncilState;
  /** One member device per member, each holding assembled purpose shares. */
  members: CouncilMember[];
  /** The wallet identity pubkey (= purpose 0's pubkey). */
  identityPublicKey: Uint8Array;
  /**
   * Every member's contribution, in member order. In production each member
   * holds ONLY their own contribution and their assembled shares; the full
   * list exists here for the in-process test harness.
   */
  contributions: DkgContribution[];
}

/**
 * Creates a council wallet by distributed key generation: every member
 * contributes randomness per purpose key, everyone verifies everyone's
 * deliveries, and the wallet comes into existence as M members' shares —
 ** no device, dealer, or creator ever holds the seed, because no seed
 ** exists.** Purpose keys are jointly generated scalars (not BIP-32 children
 * of anything); their chain codes are derived publicly from the ceremony
 * (dkg.ts). Exit is transfer-based, by governance.
 */
export function createCouncilWalletDkg(options: CreateCouncilOptions & { network: string }): CreatedCouncilWalletDkg {
  if (options.threshold < 2) throw new Error("A council threshold must be at least 2");
  if (options.threshold > options.npubs.length) {
    throw new Error("Threshold cannot exceed the member count");
  }
  const config: CouncilNetworkConfig = {
    network: options.network,
    accountNumber: councilAccountNumber(options.network),
  };
  const indices = options.npubs.map((_, i) => i + 1);
  // Every member contributes randomness per purpose (locally, on their device).
  const contributions = options.npubs.map((_, i) => createDkgContribution(indices[i], indices, options.threshold));
  // Every member assembles their shares: verify each delivery, then sum.
  const memberPurposeShares = indices.map((index) => {
    const perPurpose = new Map<number, ScalarShare>();
    for (const purpose of DKG_PURPOSES) {
      perPurpose.set(purpose, assembleDkgMemberShare(purpose, index, contributions).share);
    }
    return perPurpose;
  });
  const purposes: CouncilState["purposes"] = {};
  for (const purpose of DKG_PURPOSES) {
    const material = dkgPurposeMaterial(purpose, contributions);
    purposes[purpose] = {
      commitments: material.commitments.c.map(pointToHex),
      pubkey: pointToHex(material.pubkey),
      chainCode: pointToHex(material.chainCode),
    };
  }
  const state: CouncilState = {
    version: 1,
    generation: 1,
    threshold: options.threshold,
    members: options.npubs.map((npub, i) => ({ npub, index: indices[i] })),
    purposes,
    createdAt: Date.now(),
  };
  const members = options.npubs.map(
    (npub, i) => new CouncilMember(npub, state, { index: indices[i], v1: new Uint8Array(32), v2: new Uint8Array(32) }, undefined, memberPurposeShares[i]),
  );
  return {
    config,
    state,
    members,
    identityPublicKey: hexToBytes(purposes[0].pubkey),
    contributions,
  };
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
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
