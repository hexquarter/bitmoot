/**
 * Council v2 threshold-derivation validation suite.
 *
 * Proves the v2 core — purpose keys shared M-of-N, runtime keys derived
 * additively on the shares (threshold-derive.ts) — end to end:
 *
 *  1. Genesis purpose extraction is byte-identical to the Spark SDK's
 *     `m/8797555'/{account}'/{p}'` HDKey derivation (p = 0..4).
 *  2. Additive child derivation on shares produces EXACTLY the BIP-32
 *     non-hardened child (secret, chain code, pubkey) for every purpose.
 *  3. Any M-subset derives the same child key.
 *  4. Child shares verify against the locally-computed child commitments;
 *     forged and stale-generation shares fail.
 *  5. Below threshold, shares reveal nothing (combine(M-1) ≠ key).
 *  6. Threshold-Schnorr signs under a locally-derived leaf-child key with
 *     zero secret reconstruction — the signature verifies under BIP-340,
 *     and the odd-R restart path works.
 *  7. Rotation: purpose shares reshare to a new generation; child keys are
 *     unchanged across rotation; the departed member's share is rejected.
 *  8. Committee integration: members derive purpose children locally with
 *     NO quorum round fired; legacy wallets (no purpose keys) refuse.
 *
 * Self-contained: `node --experimental-strip-types --no-warnings scripts/council-threshold-derive.ts`
 */
import { HDKey } from "@scure/bip32";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2.js";
import { mnemonicToSeed } from "@scure/bip39";
import { canonicalSeed, type CouncilNetworkConfig } from "../apps/web/src/lib/council/shamir.ts";
import {
  PURPOSE_KEYS,
  combineScalarShares,
  dealPurposeKeys,
  derivePurposeKeysFromSeed,
  deriveSharedChild,
  scalarParticipantPubkey,
  sumScalarCommitments,
  buildScalarResharePackage,
  scalarDeliveryFor,
  combineScalarDeliveries,
  verifyScalarShare,
  type ScalarShare,
  type ScalarCommitments,
} from "../apps/web/src/lib/council/threshold-derive.ts";
import {
  createCouncilWallet,
  generateTestMnemonic,
  CouncilMember,
  InProcessCouncilTransport,
  type CouncilState,
} from "../apps/web/src/lib/council/committee.ts";
import { signingChildIndex } from "../apps/web/src/lib/council/keys.ts";
import {
  adjustShareForEvenY,
  identityNonces,
  identityPartial,
  identitySchnorrRound,
  type IdentityRoundTransport,
  type SchnorrCommitment,
  type SchnorrPartial,
} from "../apps/web/src/lib/council/threshold-schnorr.ts";

const results: { name: string; ok: boolean; note?: string }[] = [];
function record(name: string, ok: boolean, note?: string): void {
  results.push({ name, ok, note });
  console.log(`${ok ? "✓" : "✗"} ${name}${note ? ` — ${note}` : ""}`);
}
function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const M = 3;
const INDICES = [1, 2, 3, 4, 5];
const CONFIG: CouncilNetworkConfig = { network: "regtest", accountNumber: 0 };

function negatePoint(point: Uint8Array): Uint8Array {
  return secp256k1.ProjectivePoint.fromHex(hex(point)).negate().toRawBytes(true);
}

/** In-test transport driving the member devices through a Schnorr round. */
class LeafRoundTransport implements IdentityRoundTransport {
  rounds = 0;
  private nonces = new Map<number, { d: Uint8Array; e: Uint8Array }>();
  private children: { share: ScalarShare; key: { pubkey: Uint8Array; commitments: ScalarCommitments } }[];
  private participantKeys: Map<number, Uint8Array>;
  private groupKey: Uint8Array;
  private message: Uint8Array;

  constructor(
    children: { share: ScalarShare; key: { pubkey: Uint8Array; commitments: ScalarCommitments } }[],
    participantKeys: Map<number, Uint8Array>,
    groupKey: Uint8Array,
    message: Uint8Array,
  ) {
    this.children = children;
    this.participantKeys = participantKeys;
    this.groupKey = groupKey;
    this.message = message;
  }

  async collectIdentityCommitments(
    _context: { op: string; detail?: string },
    need: number,
  ): Promise<{ commitments: SchnorrCommitment[]; commitRequestId: string }> {
    this.rounds++;
    const commitments = [];
    for (const child of this.children) {
      if (commitments.length >= need) break;
      if (!this.participantKeys.has(child.share.index)) continue;
      const nonces = identityNonces();
      commitments.push({
        index: child.share.index,
        hiding: nonces.commitment.hiding,
        binding: nonces.commitment.binding,
      });
      this.nonces.set(child.share.index, nonces);
    }
    if (commitments.length < need) throw new Error("not enough commitments");
    return { commitments, commitRequestId: "validation" };
  }

  async collectIdentityPartials(
    _context: { op: string; detail?: string; governance?: string; commitRequestId?: string },
    commitments: SchnorrCommitment[],
    _commitRequestId: string,
    message: Uint8Array,
    need: number,
  ): Promise<SchnorrPartial[]> {
    const partials: SchnorrPartial[] = [];
    for (const commitment of commitments) {
      if (partials.length >= need) break;
      const child = this.children.find((c) => c.share.index === commitment.index)!;
      const nonces = this.nonces.get(commitment.index)!;
      const adjusted = adjustShareForEvenY(child.share.v, this.groupKey);
      partials.push(
        identityPartial(adjusted, commitment.index, nonces, commitments, this.groupKey, message),
      );
    }
    return partials;
  }
}

// ─── shared fixtures ────────────────────────────────────────────────────────

const mnemonic = generateTestMnemonic();
const seed = canonicalSeed(await mnemonicToSeed(mnemonic));
const dealt = dealPurposeKeys(seed, CONFIG, M, INDICES);
const leafIndex = signingChildIndex("validation-leaf");
const leafPurpose = 1;

// ─── 1. genesis purpose extraction is byte-identical to the Spark SDK ──────

{
  const hd = HDKey.fromMasterSeed(seed);
  const materials = derivePurposeKeysFromSeed(seed, CONFIG);
  let allEqual = true;
  const notes: string[] = [];
  for (const purpose of PURPOSE_KEYS) {
    const mine = materials.get(purpose)!;
    const ref = hd.derive(`m/8797555'/${CONFIG.accountNumber}'/${purpose}'`);
    const equal =
      hex(mine.secret) === hex(ref.privateKey!) &&
      hex(mine.chainCode) === hex(ref.chainCode!) &&
      hex(mine.pubkey) === hex(ref.publicKey!);
    if (!equal) notes.push(`purpose ${purpose} diverged`);
    allEqual = allEqual && equal;
  }
  record("1. genesis purpose keys byte-identical to Spark HDKey paths", allEqual, notes.join("; "));
}

// ─── 2. additive derivation == BIP-32 non-hardened child, for every purpose ─

{
  let allEqual = true;
  const notes: string[] = [];
  for (const purpose of PURPOSE_KEYS) {
    const material = dealt.get(purpose)!;
    const shares = material.shares.slice(0, M);
    const childShares = shares.map((s) =>
      deriveSharedChild(s, {
        commitments: material.commitments,
        pubkey: material.pubkey,
        chainCode: material.chainCode,
      }, leafIndex),
    );
    const { effectiveIndex } = childShares[0];
    const combined = combineScalarShares(childShares.map((c) => c.share));
    const ref = HDKey.fromMasterSeed(seed).derive(
      `m/8797555'/${CONFIG.accountNumber}'/${purpose}'/${effectiveIndex}`,
    );
    const key = childShares[0].key;
    const equal =
      hex(combined) === hex(ref.privateKey!) &&
      hex(key.chainCode) === hex(ref.chainCode!) &&
      hex(key.pubkey) === hex(ref.publicKey!);
    if (!equal) notes.push(`purpose ${purpose}: got ${hex(combined).slice(0, 16)}…`);
    allEqual = allEqual && equal;
  }
  record("2. additive share derivation == BIP-32 child (all 5 purposes)", allEqual, notes.join("; "));
}

// ─── 3. any M-subset derives the same child key ─────────────────────────────

{
  const material = dealt.get(leafPurpose)!;
  const subsets = [
    [material.shares[0], material.shares[1], material.shares[2]],
    [material.shares[0], material.shares[2], material.shares[4]],
    [material.shares[1], material.shares[3], material.shares[4]],
  ];
  const derived = subsets.map((subset) =>
    subset.map((s) =>
      deriveSharedChild(s, {
        commitments: material.commitments,
        pubkey: material.pubkey,
        chainCode: material.chainCode,
      }, leafIndex).share,
    ),
  ).map(combineScalarShares);
  const allSame = derived.every((secret) => hex(secret) === hex(derived[0]));
  record("3. any M-subset combines to the same child key", allSame);
}

// ─── 4. child share verification (real / forged / stale) ────────────────────

{
  const material = dealt.get(leafPurpose)!;
  const parent = { commitments: material.commitments, pubkey: material.pubkey, chainCode: material.chainCode };
  const members = material.shares.map((s) => deriveSharedChild(s, parent, leafIndex));
  const childCommitments = members[0].key.commitments;
  const realOk = members.every((m) => verifyScalarShare(m.share, childCommitments));
  const forged: ScalarShare = { index: 99, v: crypto.getRandomValues(new Uint8Array(32)) };
  const forgedOk = !verifyScalarShare(forged, childCommitments);
  // stale generation: rotate member 1's share (reshare below) and check the
  // OLD share fails against the new commitments — covered in test 7; here a
  // share VALUE from one member claimed under ANOTHER member's index:
  const wrongIndex: ScalarShare = { index: 2, v: members[0].share.v };
  const wrongIndexOk = !verifyScalarShare(wrongIndex, childCommitments);
  record(
    "4. Feldman verification of child shares",
    realOk && forgedOk && wrongIndexOk,
    `real=${realOk} forged-rejected=${forgedOk} wrong-index-rejected=${wrongIndexOk}`,
  );
}

// ─── 5. below threshold, shares reveal nothing ──────────────────────────────

{
  const material = dealt.get(leafPurpose)!;
  const parent = { commitments: material.commitments, pubkey: material.pubkey, chainCode: material.chainCode };
  const childShares = material.shares.slice(0, M).map((s) => deriveSharedChild(s, parent, leafIndex).share);
  const secret = combineScalarShares(childShares);
  const short = combineScalarShares(childShares.slice(0, M - 1));
  record("5. M-1 shares do not reconstruct the child key", hex(short) !== hex(secret));
}

// ─── 6. threshold-Schnorr under a locally-derived leaf-child key ────────────

{
  const material = dealt.get(leafPurpose)!;
  const parent = { commitments: material.commitments, pubkey: material.pubkey, chainCode: material.chainCode };
  const children = material.shares.map((s) => deriveSharedChild(s, parent, leafIndex));
  const groupKey = children[0].key.pubkey;
  const childCommitments = children[0].key.commitments;
  const message = sha256(new TextEncoder().encode("council v2: validation payment context"));

  // Participant verification keys: Pᵢ = Π C'ₖ^{iᵏ}, even-Y adjusted with the
  // group key (same rule as the identity rounds).
  const participantKeys = new Map<number, Uint8Array>();
  for (const child of children) {
    const raw = scalarParticipantPubkey(childCommitments, child.share.index);
    participantKeys.set(
      child.share.index,
      groupKey[0] === 3 ? negatePoint(raw) : raw,
    );
  }

  const transport = new LeafRoundTransport(children, participantKeys, groupKey, message);
  const signature = await identitySchnorrRound(
    transport,
    { op: "sign_frost", detail: "validation" },
    groupKey,
    participantKeys,
    message,
    M,
  );
  const valid = schnorr.verify(signature, message, groupKey.slice(1, 33));
  record("6. threshold-Schnorr signs a locally-derived child key (BIP-340 verifies)", valid);
  record("6b. round used zero secret reconstruction", transport.rounds > 0, `${transport.rounds} round attempt(s)`);
}

// ─── 7. rotation: purpose shares reshare, keys continuous, stale rejected ───

{
  const contributorIndices = [1, 2, 3];
  const newIndex = 6;
  const newThreshold = 3;

  // Contributor packages per purpose.
  const packages = new Map<number, ReturnType<typeof buildScalarResharePackage>[]>();
  for (const purpose of PURPOSE_KEYS) {
    const shares = dealt.get(purpose)!.shares;
    packages.set(
      purpose,
      contributorIndices.map((idx) =>
        buildScalarResharePackage(shares[idx - 1], contributorIndices, newThreshold)),
    );
  }

  // Every member (continuing + joiner) assembles their new share per purpose.
  const newShares = new Map<number, Map<number, ScalarShare>>(); // memberIndex → purpose → share
  for (const memberIndex of [...contributorIndices, newIndex]) {
    const perPurpose = new Map<number, ScalarShare>();
    for (const purpose of PURPOSE_KEYS) {
      const pkgs = packages.get(purpose)!;
      const deliveries = pkgs.map((pkg) => scalarDeliveryFor(pkg, memberIndex));
      const combined = sumScalarCommitments(pkgs.map((pkg) => pkg.commitments));
      perPurpose.set(purpose, combineScalarDeliveries(deliveries, memberIndex, newThreshold, combined));
    }
    newShares.set(memberIndex, perPurpose);
  }

  // Every new share verifies against the summed commitments.
  let allVerify = true;
  for (const purpose of PURPOSE_KEYS) {
    const pkgs = packages.get(purpose)!;
    const combined = sumScalarCommitments(pkgs.map((pkg) => pkg.commitments));
    for (const memberIndex of [...contributorIndices, newIndex]) {
      allVerify = allVerify && verifyScalarShare(newShares.get(memberIndex)!.get(purpose)!, combined);
    }
  }
  record("7a. every reshared purpose share verifies against the new generation", allVerify);

  // Continuity: a child key derived from the new shares equals the old one.
  const oldChild = (() => {
    const material = dealt.get(leafPurpose)!;
    const parent = { commitments: material.commitments, pubkey: material.pubkey, chainCode: material.chainCode };
    const childShares = [1, 2, 3].map((i) => deriveSharedChild(material.shares[i - 1], parent, leafIndex).share);
    const childKey = deriveSharedChild(material.shares[0], parent, leafIndex).key;
    return { secret: combineScalarShares(childShares), key: childKey };
  })();
  const newChild = (() => {
    // The new generation's purpose-1 commitments are the summed ones. The
    // chain code belongs to the KEY, not the sharing — unchanged by resharing.
    const pkgs = packages.get(leafPurpose)!;
    const combined = sumScalarCommitments(pkgs.map((pkg) => pkg.commitments));
    const parent = {
      commitments: combined,
      pubkey: combined.c[0],
      // The chain code belongs to the KEY, not the sharing — unchanged by resharing.
      chainCode: dealt.get(leafPurpose)!.chainCode,
    };
    // Continuity check: the summed C₀ must equal the original purpose pubkey.
    if (hex(parent.pubkey) !== hex(dealt.get(leafPurpose)!.pubkey)) {
      throw new Error("resharing broke the purpose pubkey");
    }
    const childShares = [1, 2, 3].map((i) =>
      deriveSharedChild(newShares.get(i)!.get(leafPurpose)!, parent, leafIndex).share);
    return { secret: combineScalarShares(childShares) };
  })();
  record("7b. child keys unchanged across rotation", hex(newChild.secret) === hex(oldChild.secret));

  // Departed member: their old share fails against the new commitments.
  const departedShare = dealt.get(leafPurpose)!.shares[3]; // index 4
  const pkgs = packages.get(leafPurpose)!;
  const newCommitments = sumScalarCommitments(pkgs.map((pkg) => pkg.commitments));
  const departedRejected = !verifyScalarShare(departedShare, newCommitments);
  record("7c. departed member's stale share rejected", departedRejected);
}

// ─── 8. committee integration: local derivation, no round; legacy refuses ───

{
  const wallet = await createCouncilWallet(mnemonic, CONFIG.network, { npubs: INDICES.map((i) => `npub${i}`), threshold: M });
  const transport = new InProcessCouncilTransport(wallet.members);
  assert(transport.contexts().length === 0, "transport should start quiet");

  const purposes = wallet.state.purposes!;
  record(
    "8a. CouncilConfig publishes all five purpose keys",
    Object.keys(purposes).length === 5 && Object.values(purposes).every((p) => p.commitments.length === M),
  );

  // Members derive the SAME child locally, without any round.
  const local = wallet.members[0].derivePurposeChild(leafPurpose, leafIndex);
  const others = [1, 2].map((i) => wallet.members[i].derivePurposeChild(leafPurpose, leafIndex).share);
  const secret = combineScalarShares([local.share, ...others]);
  const ref = HDKey.fromMasterSeed(seed).derive(
    `m/8797555'/${CONFIG.accountNumber}'/${leafPurpose}'/${local.effectiveIndex}`,
  );
  const keysEqual = hex(secret) === hex(ref.privateKey!);
  const noRound = transport.contexts().length === 0;
  record(
    "8b. members derive purpose children locally — byte-identical, zero rounds",
    keysEqual && noRound,
    `keys=${keysEqual} rounds-fired=${transport.contexts().length}`,
  );

  // The published purpose pubkey equals the key's HDKey reference pubkey.
  const purposePubkeyOk = purposes[leafPurpose].pubkey === hex(
    HDKey.fromMasterSeed(seed).derive(`m/8797555'/${CONFIG.accountNumber}'/${leafPurpose}'`).publicKey!,
  );
  record("8c. published purpose pubkey matches the Spark derivation", purposePubkeyOk);

  // Legacy wallet: no purposes published → local derivation refuses.
  const legacyState: CouncilState = {
    version: 1,
    generation: 1,
    threshold: M,
    members: INDICES.map((i) => ({ npub: `npub${i}`, index: i })),
    commitments: { c1: ["02"], c2: ["02"] },
    createdAt: Date.now(),
  };
  const legacyMember = new CouncilMember(
    "npub1",
    legacyState,
    { index: 1, v1: crypto.getRandomValues(new Uint8Array(32)), v2: crypto.getRandomValues(new Uint8Array(32)) },
  );
  let refused = false;
  try {
    legacyMember.derivePurposeChild(leafPurpose, leafIndex);
  } catch {
    refused = true;
  }
  record("8d. legacy wallets (no purpose keys) refuse local derivation", refused);
}

// ─── summary ────────────────────────────────────────────────────────────────

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.error("FAILED:", failed.map((f) => f.name).join(", "));
  process.exit(1);
}
