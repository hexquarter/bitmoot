import {
  buildResharePackage,
  combineDeliveries,
  deliveryFor,
  sumCommitments,
  verifyShare,
  type CouncilCommitments,
  type ReshareDelivery,
  type ResharePackage,
  type SeedShare,
} from "./shamir.ts";
import {
  commitmentsFromState,
  type CouncilMember,
  type CouncilState,
} from "./committee.ts";
import { pointToHex } from "./committee.ts";

/**
 * Member rotation for a threshold council: resharing the wallet seed to a
 * new (M', N') set without ever reconstructing it.
 *
 * Protocol (one generation step):
 *  1. A rotation request names the contributor set (M current members), the
 *     leaving members, the joining members, and the new threshold.
 *  2. Each contributor shares `λ_i · share` with a FRESH polynomial of the
 *     new threshold and publishes its Feldman commitments.
 *  3. Contributors deliver `p_i(x_new)` to EVERY new member — including
 *     continuing ones — encrypted per recipient. Leaving members are not in
 *     the new set, receive nothing, and their old shares fail verification
 *     against the new commitments.
 *  4. Each new member sums deliveries, verifies against the summed
 *     commitments, and adopts the new share.
 *  5. The coordinator publishes the next CouncilConfig (generation + 1) with
 *     the summed commitments; from then on only new-generation shares count.
 *
 * The seed itself is never reconstructed during any of this.
 */

export interface CouncilChange {
  /** Member npubs removed from the council. */
  leave: string[];
  /** Member npubs added to the council. */
  join: string[];
  /** The new M of N (defaults to the current threshold). */
  threshold?: number;
}

export interface RotationPlan {
  ceremonyId: string;
  /** Current generation the contributors share. */
  fromGeneration: number;
  /** Contributor member npubs (a subset of the current council, ≥ threshold). */
  contributors: { npub: string; index: number }[];
  leaving: { npub: string; index: number }[];
  /** New member list with fresh indices 1..N'. */
  nextMembers: { npub: string; index: number }[];
  newThreshold: number;
}

let ceremonyCounter = 0;

/**
 * Validates and plans a rotation. `availableMembers` are the council members
 * whose devices are known to be online and consenting — resharing is only
 * possible with at least the current threshold of them.
 */
export function planCouncilChange(
  state: CouncilState,
  change: CouncilChange,
  availableMembers: string[],
): RotationPlan {
  const newThreshold = change.threshold ?? state.threshold;
  const leavingSet = new Set(change.leave);

  const contributors = state.members
    .filter((m) => !leavingSet.has(m.npub) && availableMembers.includes(m.npub))
    .map((m) => ({ npub: m.npub, index: m.index }));
  if (contributors.length < state.threshold) {
    throw new Error(
      `Rotation needs at least ${state.threshold} available current members, got ${contributors.length}`,
    );
  }
  const contributorNpubs = contributors.map((c) => c.npub);

  const nextMembers = [...contributorNpubs, ...change.join].map((npub, i) => ({
    npub,
    index: i + 1,
  }));
  if (nextMembers.length < newThreshold) {
    throw new Error("The new council is smaller than its threshold");
  }
  if (newThreshold > nextMembers.length) {
    throw new Error("New threshold exceeds the new member count");
  }

  ceremonyCounter += 1;
  return {
    ceremonyId: `${Date.now().toString(36)}-rot-${ceremonyCounter}`,
    fromGeneration: state.generation,
    contributors,
    leaving: state.members.filter((m) => leavingSet.has(m.npub) || !contributorNpubs.includes(m.npub)),
    nextMembers,
    newThreshold,
  };
}

export interface ReshareCommitment {
  ceremonyId: string;
  fromIndex: number;
  fromNpub: string;
  commitments: CouncilCommitments;
}

/**
 * Contributor step: the member's device builds its resharing package for the
 * announced contributor set and produces the public commitment plus one
 * encrypted delivery per new member.
 */
export function contributeToRotation(
  member: { npub: string; shareOf(state: CouncilState): SeedShare },
  plan: RotationPlan,
  currentState: CouncilState,
): { commitment: ReshareCommitment; deliveries: { toNpub: string; delivery: ReshareDelivery }[] } {
  if (plan.fromGeneration !== currentState.generation) {
    throw new Error("Rotation plan is for a different generation");
  }
  const contributorIndices = plan.contributors.map((c) => c.index);
  const pkg: ResharePackage = buildResharePackage(
    member.shareOf(currentState),
    contributorIndices,
    plan.newThreshold,
  );
  return {
    commitment: {
      ceremonyId: plan.ceremonyId,
      fromIndex: pkg.fromIndex,
      fromNpub: member.npub,
      commitments: pkg.commitments,
    },
    deliveries: plan.nextMembers.map((m) => ({
      toNpub: m.npub,
      delivery: deliveryFor(pkg, m.index),
    })),
  };
}

/**
 * New-member step: assemble and verify the member's next-generation share
 * from the contributors' deliveries. Deliveries must come from at least the
 * new threshold of announced contributors.
 */
export function assembleRotationShare(
  myNpub: string,
  plan: RotationPlan,
  received: ReshareCommitment[],
  deliveriesByFrom: Map<number, ReshareDelivery>,
): { share: SeedShare; nextCommitments: CouncilCommitments } {
  if (received.length < plan.newThreshold) {
    throw new Error(`Need ${plan.newThreshold} contributor commitments, got ${received.length}`);
  }
  if (received.some((r) => r.ceremonyId !== plan.ceremonyId)) {
    throw new Error("Commitments from a different ceremony");
  }
  const nextCommitments = sumCommitments(received.map((r) => r.commitments));
  const myIndex = plan.nextMembers.find((m) => m.npub === myNpub)!.index;
  const deliveries: ReshareDelivery[] = [];
  for (const commitment of received) {
    const delivery = deliveriesByFrom.get(commitment.fromIndex);
    if (!delivery) throw new Error(`No delivery from contributor ${commitment.fromIndex}`);
    deliveries.push(delivery);
  }
  const share = combineDeliveries(deliveries, myIndex, plan.newThreshold, nextCommitments);
  if (!verifyShare(share, nextCommitments)) {
    throw new Error("Assembled share fails verification");
  }
  return { share, nextCommitments };
}

/** The coordinator's finalize step: the next published council state. */
export function nextCouncilState(
  state: CouncilState,
  plan: RotationPlan,
  received: ReshareCommitment[],
): CouncilState {
  if (received.length < plan.newThreshold) {
    throw new Error(`Cannot finalize with ${received.length} contributor commitments`);
  }
  const nextCommitments = sumCommitments(received.map((r) => r.commitments));
  return {
    version: 1,
    generation: state.generation + 1,
    threshold: plan.newThreshold,
    members: plan.nextMembers,
    commitments: {
      c1: nextCommitments.c1.map(pointToHex),
      c2: nextCommitments.c2.map(pointToHex),
    },
    createdAt: Date.now(),
  };
}

// ─── in-process ceremony bus (tests) ───────────────────────────────────────

export interface CeremonyBus {
  /** Contributor → everyone: publish commitments. */
  publishCommitment(commitment: ReshareCommitment): Promise<void>;
  /** Contributor → one new member: encrypted delivery. */
  deliver(toNpub: string, delivery: ReshareDelivery): Promise<void>;
  /** New member → everyone: confirm the assembled share verified. */
  publishAck(ack: { ceremonyId: string; npub: string }): Promise<void>;
}

/**
 * Runs one full rotation over a bus: contributors publish + deliver, new
 * members assemble and ack, the coordinator finalizes, and every member
 * device adopts the next generation. Returns the next state.
 */
export async function runRotationInProcess(
  state: CouncilState,
  plan: RotationPlan,
  members: CouncilMember[],
  bus: CeremonyBus,
): Promise<CouncilState> {
  const byNpub = new Map(members.map((m) => [m.npub, m]));
  const contributorMembers = plan.contributors.map((c) => byNpub.get(c.npub)!);

  // 1+2. Contributors publish commitments and deliver.
  const commitments: ReshareCommitment[] = [];
  const deliveriesByNpub = new Map<string, Map<number, ReshareDelivery>>();
  for (const contributor of contributorMembers) {
    const { commitment, deliveries } = contributeToRotation(
      { npub: contributor.npub, shareOf: (s) => shareOf(contributor, s) },
      plan,
      state,
    );
    commitments.push(commitment);
    await bus.publishCommitment(commitment);
    for (const { toNpub, delivery } of deliveries) {
      const perMember = deliveriesByNpub.get(toNpub) ?? new Map();
      perMember.set(delivery.fromIndex, delivery);
      deliveriesByNpub.set(toNpub, perMember);
      await bus.deliver(toNpub, delivery);
    }
  }

  // 3. New members assemble, verify, ack.
  const nextCommitments = sumCommitments(commitments.map((c) => c.commitments));
  for (const nextMember of plan.nextMembers) {
    const device = byNpub.get(nextMember.npub);
    if (!device) continue;
    const share = combineDeliveries(
      [...(deliveriesByNpub.get(nextMember.npub)?.values() ?? [])],
      nextMember.index,
      plan.newThreshold,
      nextCommitments,
    );
    if (!verifyShare(share, nextCommitments)) {
      throw new Error(`${nextMember.npub} assembled an invalid share`);
    }
    device.adoptGeneration(
      nextCouncilState(state, plan, commitments),
      share,
    );
    await bus.publishAck({ ceremonyId: plan.ceremonyId, npub: nextMember.npub });
  }

  // 5. Everyone else (the coordinator view) moves to the next generation.
  const nextState = nextCouncilState(state, plan, commitments);
  return nextState;
}

/** Reads the member's current share (the device's state may be newer). */
function shareOf(member: CouncilMember, state: CouncilState): SeedShare {
  void state;
  // CouncilMember exposes its share only through the quorum answer path; the
  // rotation uses the same share, so access it via an internal snapshot.
  return member.exportShare();
}

export { commitmentsFromState };
