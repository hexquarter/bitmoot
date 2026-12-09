/**
 * Council v2 over Nostr: the DKG creation ceremony and purpose-key rotation,
 * end to end through a real NIP-01 relay over WebSockets.
 *
 * Proves:
 *  1. DKG creation: every member contributes (30089), every member assembles
 *     and verifies purpose shares, the config publishes purpose keys only —
 *     no seed anywhere — and every member's assembled material AGREES.
 *  2. Local derivation from the relayed config matches the joint key
 *     (omniscient check) with zero quorum rounds.
 *  3. Threshold-Schnorr signs under the DKG'd identity key.
 *  4. Rotation: purpose resharing over Nostr (30085/30086 with per-purpose
 *     d tags) — the departed member's OLD share fails against the NEW full
 *     commitment vectors, the joiner assembles, and child keys are unchanged.
 *  5. The claims decrypt-and-reshare chain (Phase 3): partial ECDH pieces
 *     pass member-to-member, the final member splits the incoming leaf
 *     secret, every share verifies and reconstructs to the secret.
 *
 * Self-contained: `node --experimental-strip-types --no-warnings scripts/council-dkg-nostr.ts`
 */
import { SimplePool } from "nostr-tools";
import { generateSecretKey, getPublicKey, finalizeEvent, type Event, type EventTemplate } from "nostr-tools/pure";
import * as nip44 from "nostr-tools/nip44";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2.js";
import { mod } from "@noble/curves/abstract/modular";
import { startTestRelay } from "./test-relay.ts";
import {
  CURVE_N,
  lagrangeCoefficients,
  scalarFromBytes,
  scalarToBytes,
} from "../apps/web/src/lib/council/shamir.ts";
import {
  publicChildTweak,
  scalarParticipantPubkey,
  verifyScalarShare,
  type ScalarShare,
} from "../apps/web/src/lib/council/threshold-derive.ts";
import {
  adjustShareForEvenY,
  aggregateNonce,
  aggregateSchnorr,
  identityNonces,
  identityPartial,
  nonceContribution,
  verifyPartial,
  type SchnorrCommitment,
  type SchnorrPartial,
} from "../apps/web/src/lib/council/threshold-schnorr.ts";
import {
  assembleDkgMemberFromRelay,
  announceDkgCreation,
  finalizeDkgCreation,
  runDkgContributor,
  runPurposeRotationContributor,
  assemblePurposeRotation,
  type DkgNostrDevice,
  type PurposeRotationPlan,
} from "../apps/web/src/lib/council/dkg-nostr.ts";
import {
  runClaimDecryptChain,
  claimPartialPiece,
  accumulatePiece,
} from "../apps/web/src/lib/council/claims.ts";

const results: { name: string; ok: boolean; note?: string }[] = [];
function record(name: string, ok: boolean, note?: string): void {
  results.push({ name, ok, note });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${note ? ` — ${note}` : ""}`);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function hexToBytes(hexStr: string): Uint8Array {
  const out = new Uint8Array(hexStr.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hexStr.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function verifyAgainstHex(share: ScalarShare, commitmentHex: string[]): boolean {
  return verifyScalarShare(share, { c: commitmentHex.map(hexToBytes) });
}

function negate(point: Uint8Array): Uint8Array {
  return secp256k1.ProjectivePoint.fromHex(hex(point)).negate().toRawBytes(true);
}

const M = 3;
const N = 5;
let RELAY_URL = "";
const RELAYS: string[] = [];
const pool = new SimplePool();

interface Device {
  npub: string;
  device: DkgNostrDevice;
}

function makeDkgDevice(secretKey: Uint8Array): Device {
  const pubkey = getPublicKey(secretKey);
  const signer = {
    pubkey,
    signEvent: (template: EventTemplate) =>
      Promise.resolve(
        finalizeEvent(
          { ...template, created_at: template.created_at ?? Math.floor(Date.now() / 1000) },
          secretKey,
        ),
      ),
    nip44EncryptTo: (to: string, plaintext: string) =>
      Promise.resolve(nip44.encrypt(plaintext, nip44.getConversationKey(secretKey, to))),
    nip44DecryptFrom: (from: string, payload: string) =>
      Promise.resolve(nip44.decrypt(payload, nip44.getConversationKey(secretKey, from))),
  };
  return { npub: pubkey, device: { signer } };
}

async function main(): Promise<void> {
  const relay = await startTestRelay(0);
  RELAY_URL = relay.url;
  RELAYS.push(RELAY_URL);
  console.log("relay:", RELAY_URL);

  const deviceKeys = Array.from({ length: N }, () => generateSecretKey());
  const devices = deviceKeys.map(makeDkgDevice);
  const npubs = devices.map((d) => d.npub);

  // ─── 1. DKG creation over Nostr ────────────────────────────────────────────

  const { plan, requestEvent } = await announceDkgCreation(devices[0].device, {
    npubs,
    threshold: M,
    network: "MAINNET",
  });
  record("1a. DKG creation announced (30083 op=dkg_create)", Boolean(plan.ceremonyId));

  for (const device of devices) {
    await runDkgContributor(device.device, requestEvent, plan.npubs, plan.threshold, RELAYS);
  }

  const assemblies = new Map<string, Awaited<ReturnType<typeof assembleDkgMemberFromRelay>>>();
  for (const device of devices) {
    assemblies.set(device.npub, await assembleDkgMemberFromRelay(device.device, plan, { relayUrls: RELAYS }));
  }
  const purposes0 = assemblies.get(npubs[0])!.purposes!;
  const allAgree = npubs.every((npub) =>
    JSON.stringify(assemblies.get(npub)!.purposes) === JSON.stringify(purposes0));
  record("1b. every member's assembled purpose material agrees", allAgree);

  const published = await finalizeDkgCreation(devices[0].device, plan, purposes0, "org-pubkey", { relayUrls: RELAYS });
  const hasSeed = published.commitments !== undefined;
  record(
    "1c. CouncilConfig published: purposes only, no seed",
    Boolean(published.purposes) && Object.keys(published.purposes!).length === 5 && !hasSeed,
  );

  // Every member verifies their shares against the PUBLISHED config.
  const purposeShares = new Map<string, Map<number, ScalarShare>>();
  for (const device of devices) {
    purposeShares.set(device.npub, assemblies.get(device.npub)!.purposeShares);
  }
  let allVerify = true;
  for (const device of devices) {
    for (const [purpose, share] of purposeShares.get(device.npub)!) {
      allVerify = allVerify && verifyAgainstHex(share, published.purposes![purpose].commitments);
    }
  }
  record("1d. every member's shares verify against the PUBLISHED config", allVerify);

  // ─── 2. local derivation from the relayed config (zero rounds) ────────────

  {
    const parent = {
      commitments: { c: published.purposes![1].commitments.map(hexToBytes) },
      pubkey: hexToBytes(published.purposes![1].pubkey),
      chainCode: hexToBytes(published.purposes![1].chainCode),
    };
    const childIndex = 987654;
    const { tweak } = publicChildTweak(parent.pubkey, parent.chainCode, childIndex);
    // Omniscient: the joint secret reconstructed from M members' purpose-1
    // shares (they are shares of it).
    const firstThree = npubs.slice(0, 3).map((npub) => purposeShares.get(npub)!.get(1)!);
    const lambdas = lagrangeCoefficients(0n, firstThree.map((s) => BigInt(s.index)));
    const joint = firstThree.reduce(
      (acc, s, i) => mod(acc + scalarFromBytes(s.v) * lambdas[i], CURVE_N),
      0n,
    );
    const expectedChild = mod(joint + scalarFromBytes(tweak), CURVE_N);
    const childShares = npubs.slice(0, 3).map((npub) => {
      const own = purposeShares.get(npub)!.get(1)!;
      return scalarToBytes(mod(scalarFromBytes(own.v) + scalarFromBytes(tweak), CURVE_N));
    });
    const childLambdas = lagrangeCoefficients(0n, [1n, 2n, 3n]);
    const derived = childShares.reduce(
      (acc, v, i) => mod(acc + scalarFromBytes(v) * childLambdas[i], CURVE_N),
      0n,
    );
    record("2. local child derivation from the relayed config (zero rounds)", derived === expectedChild);
  }

  // ─── 3. threshold-Schnorr under the DKG'd identity key ────────────────────

  {
    const identityPubkey = hexToBytes(published.identityPubkey!);
    const message = sha256(new TextEncoder().encode("dkg-nostr: usdb transfer"));
    const participants = new Map<number, Uint8Array>();
    for (const device of devices) {
      const index = published.members.find((m) => m.npub === device.npub)!.index;
      const raw = scalarParticipantPubkey(
        { c: published.purposes![0].commitments.map(hexToBytes) },
        index,
      );
      participants.set(index, identityPubkey[0] === 3 ? negate(raw) : raw);
    }
    const signingShares = npubs.slice(0, 3).map((npub) => {
      const share = purposeShares.get(npub)!.get(0)!;
      return adjustShareForEvenY(share.v, identityPubkey);
    });
    const signature = await runLocalRound(signingShares, participants, identityPubkey, message);
    const valid = schnorr.verify(signature, message, identityPubkey.slice(1, 33));
    record("3. threshold-Schnorr under the DKG'd identity key", valid);
  }

  // ─── 4. rotation: purpose resharing over Nostr ────────────────────────────

  {
    const ceremonyId = `rot-${Date.now().toString(36)}`;
    const leaverNpub = npubs[4];
    const joinerKey = generateSecretKey();
    const joinerNpub = getPublicKey(joinerKey);
    const joiner = makeDkgDevice(joinerKey);
    const nextMembers = [
      ...npubs.slice(0, 4).map((npub, i) => ({ npub, index: published.members[i].index })),
      { npub: joinerNpub, index: 6 },
    ];
    const contributorIndices = published.members
      .filter((m) => m.npub !== leaverNpub)
      .map((m) => m.index);
    const rotationPlan: PurposeRotationPlan = {
      ceremonyId,
      contributorIndices,
      nextMembers,
      newThreshold: M,
    };
    const requestEvent = await finalizeEvent(
      {
        kind: 30083,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ["d", ceremonyId],
          ...contributorIndices.map((index) => ["p", published.members[index - 1].npub]),
          ...nextMembers.map((m) => ["p", m.npub]),
        ],
        content: JSON.stringify({
          v: 1,
          requestId: ceremonyId,
          op: "reshare",
          detail: JSON.stringify({ v: 1, ceremonyId, purposeRotation: true, ...rotationPlan }),
          generation: published.generation,
          need: M,
        }),
      },
      deviceKeys[0],
    );
    await pool.publish(RELAYS, requestEvent as never);
    await new Promise((r) => setTimeout(r, 300));

    // Contributors: members 1..4 (member 5 left). The joiner gets the current
    // state too — the assembly's continuity check reads the published config.
    for (const device of [...devices.slice(0, 4), joiner]) {
      (device.device as { state: unknown }).state = published;
    }
    for (const device of devices.slice(0, 4)) {
      (device.device as { purposeShares?: Map<number, ScalarShare> }).purposeShares =
        purposeShares.get(device.npub);
    }
    for (const device of devices.slice(0, 4)) {
      await runPurposeRotationContributor(
        device.device as never,
        rotationPlan,
        requestEvent.id,
        RELAYS,
      );
    }

    // Every next member assembles.
    const newShares = new Map<string, Map<number, ScalarShare>>();
    let newCommitments: Map<number, import("../apps/web/src/lib/council/threshold-derive.ts").ScalarCommitments> | null = null;
    for (const device of [...devices.slice(0, 4), joiner]) {
      const assembled = await assemblePurposeRotation(
        device.device as never,
        rotationPlan,
        requestEvent.id,
        { relayUrls: RELAYS },
      );
      newShares.set(device.npub, assembled.shares);
      if (!newCommitments) newCommitments = assembled.commitments;
      else {
        const agree = [...assembled.commitments].every(([purpose, combined]) =>
          combined.c.length === newCommitments!.get(purpose)!.c.length &&
          combined.c.every((point, k) => hex(point) === hex(newCommitments!.get(purpose)!.c[k])));
        if (!agree) throw new Error("assembled commitments disagree between members");
      }
    }

    const c0Continuous = [...newCommitments!].every(([purpose, combined]) =>
      hex(combined.c[0]) === published.purposes![purpose].pubkey);
    const higherFresh = [...newCommitments!].every(([purpose, combined]) =>
      combined.c.slice(1).some((point, k) =>
        hex(point) !== published.purposes![purpose].commitments[k + 1]));
    record("4a. rotation keeps the keys, refreshes the commitment vectors", c0Continuous && higherFresh);

    const leaverOldShare = purposeShares.get(leaverNpub)!.get(1)!;
    const leaverRejected = !verifyAgainstHex(leaverOldShare, newCommitments!.get(1)!.c.map(hex));
    record("4b. departed member's stale share rejected by the new commitments", leaverRejected);

    const joinerShare = newShares.get(joinerNpub)!.get(1)!;
    const joinerVerified = verifyAgainstHex(joinerShare, newCommitments!.get(1)!.c.map(hex));
    const parent = {
      commitments: { c: newCommitments!.get(1)!.c },
      pubkey: hexToBytes(published.purposes![1].pubkey),
      chainCode: hexToBytes(published.purposes![1].chainCode),
    };
    const { tweak } = publicChildTweak(parent.pubkey, parent.chainCode, 987654);
    const childOf = (shareMap: Map<string, Map<number, ScalarShare>>): bigint => {
      const shares = npubs.slice(0, 3).map((npub) => shareMap.get(npub)!.get(1)!);
      const child = shares.map((s) => scalarToBytes(mod(scalarFromBytes(s.v) + scalarFromBytes(tweak), CURVE_N)));
      const lambdas = lagrangeCoefficients(0n, child.map((_, i) => BigInt(i + 1)));
      return child.reduce((acc, v, i) => mod(acc + scalarFromBytes(v) * lambdas[i], CURVE_N), 0n);
    };
    record(
      "4c. joiner's share verifies; child keys unchanged across rotation",
      joinerVerified && childOf(purposeShares) === childOf(newShares),
    );
  }

  // ─── 5. Phase 3: the claims decrypt-and-reshare chain ─────────────────────

  {
    const identitySecret = scalarToBytes((() => {
      const shares = npubs.slice(0, 3).map((npub) => purposeShares.get(npub)!.get(0)!);
      const lambdas = lagrangeCoefficients(0n, shares.map((s) => BigInt(s.index)));
      return shares.reduce((acc, s, i) => mod(acc + scalarFromBytes(s.v) * lambdas[i], CURVE_N), 0n);
    })());
    const incomingSecret = scalarToBytes(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32))));
    const kEph = scalarToBytes(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32))));
    const ephemeralPubkey = secp256k1.getPublicKey(kEph, true);
    // Stand-in KDF (the byte-compat adapter is the operator item): sha256(S).
    const kdf = (point: Uint8Array) => sha256(point);
    const trueSharedPoint = secp256k1.ProjectivePoint.fromHex(hex(ephemeralPubkey))
      .multiply(scalarFromBytes(identitySecret))
      .toRawBytes(true);
    const ciphertext = incomingSecret.map((byte, i) => byte ^ kdf(trueSharedPoint)[i]);

    const participants = devices.slice(0, 3).map((device, i) => ({
      index: i + 1,
      identityShare: purposeShares.get(device.npub)!.get(0)!.v,
      npub: device.npub,
    }));
    const order = [...participants.map((p) => p.npub)].sort(() => Math.random() - 0.5);
    const hops: string[] = [];
    const splits: number[] = [];
    const result = await runClaimDecryptChain({
      participants,
      ephemeralPubkey,
      ciphertext,
      threshold: 3,
      order,
      finalizeDecrypt: (point, ct) => {
        const key = kdf(point);
        return Uint8Array.from(ct.map((byte, i) => byte ^ key[i]));
      },
      transport: {
        sendPiece: async (to) => {
          hops.push(to);
        },
        publishDealerSplit: async (purpose) => {
          splits.push(purpose);
        },
      },
    });

    const verifiedShares = participants.every((p) =>
      verifyScalarShare(result.shares.get(p.npub)!, result.commitments));
    const shares = participants.map((p) => result.shares.get(p.npub)!);
    const lambdas = lagrangeCoefficients(0n, shares.map((s) => BigInt(s.index)));
    const secret = shares.reduce(
      (acc, s, i) => mod(acc + scalarFromBytes(s.v) * lambdas[i], CURVE_N),
      0n,
    );
    record(
      "5. claims chain: final member decrypts, one-time dealer split verified",
      verifiedShares && hex(scalarToBytes(secret)) === hex(incomingSecret) && splits.length === 1,
      `hops=${hops.length} finalHolder=${result.finalHolder.slice(0, 8)}`,
    );
  }

  await relay.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.error("FAILED:", failed.map((f) => f.name).join(", "));
    process.exit(1);
  }
  void RELAY_URL;
  void Event;
}

/** In-test threshold round over shares (the Nostr transport's math, driven locally). */
async function runLocalRound(
  shares: Uint8Array[],
  participantKeys: Map<number, Uint8Array>,
  groupKey: Uint8Array,
  message: Uint8Array,
): Promise<Uint8Array> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const indices = shares.map((_, i) => i + 1);
    const nonces = shares.map(() => identityNonces());
    const commitments: SchnorrCommitment[] = shares.map((_, i) => ({
      index: indices[i],
      hiding: nonces[i].commitment.hiding,
      binding: nonces[i].commitment.binding,
    }));
    // Even-R gate: the aggregate nonce must have even y (BIP-340).
    const R = commitments.reduce(
      (acc, commitment) =>
        acc.add(secp256k1.ProjectivePoint.fromHex(hex(nonceContribution(commitment, message, commitments)))),
      secp256k1.ProjectivePoint.ZERO,
    );
    if (R.toRawBytes(true)[0] === 3) continue;
    const partials: SchnorrPartial[] = shares.map((share, i) =>
      identityPartial(share, indices[i], nonces[i], commitments, groupKey, message));
    const valid = partials.every((partial, i) =>
      verifyPartial(partial, commitments, participantKeys.get(indices[i])!, groupKey, message));
    if (!valid) continue;
    const agg = aggregateNonce(commitments, message);
    void agg;
    return aggregateSchnorr(commitments, partials, message);
  }
  throw new Error("No even-R signature produced");
}

// Exercise the chain's public helpers so the imports stay meaningful.
void claimPartialPiece;
void accumulatePiece;

await main();
