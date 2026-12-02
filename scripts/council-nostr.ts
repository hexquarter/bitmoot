/**
 * Council-over-Nostr test: five member devices + a coordinator, each with
 * its own Nostr key, talking through a real NIP-01 relay over WebSockets.
 *
 * Proves the actual Nostr wire path end to end:
 *  1. An M-of-N quorum round: the coordinator's 30083 request, members'
 *     NIP-44-encrypted 30084 responses, share verification against the
 *     generation's Feldman commitments.
 *  2. Policy refusal: members declining leave the round short of quorum.
 *  3. Rotation (member leaving): commitments (30085), encrypted deliveries
 *     (30086), acks (30087), the new CouncilConfig (30082). The departed
 *     member's stale share is rejected, and the wallet keeps working with
 *     the remaining members under the same seed.
 */
import { generateSecretKey, getPublicKey, finalizeEvent, type Event, type EventTemplate } from "nostr-tools/pure";
import * as nip44 from "nostr-tools/nip44";
import { SimplePool } from "nostr-tools";
import { bytesToHex } from "@noble/curves/utils";
import { startTestRelay } from "./test-relay.ts";
import "@buildonspark/spark-sdk";
import {
  createCouncilWallet,
  generateTestMnemonic,
  type CouncilState,
} from "../src/lib/council/committee.ts";
import type { SeedShare } from "../src/lib/council/shamir.ts";
import {
  NostrCouncilTransport,
  startCouncilMemberListener,
} from "../src/lib/council/nostr-transport.ts";
import {
  announceCouncilRotation,
  finalizeCouncilRotation,
  runRotationContributor,
  runRotationJoiner,
  type CouncilNostrDevice,
} from "../src/lib/council/reshare-nostr.ts";

const results: { name: string; ok: boolean; note?: string }[] = [];
function record(name: string, ok: boolean, note?: string): void {
  results.push({ name, ok, note });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${note ? ` — ${note}` : ""}`);
}

const APPROVED_OPS = ["derive_leaf_key", "prepare_transfer", "derive_static_deposit_key", "sign_frost"];

interface MemberDevice {
  npub: string;
  device: CouncilNostrDevice;
  stop: () => void;
  /** Ops this device currently refuses (the device's own policy). */
  refusedOps: Set<string>;
}

const sharedPool = new SimplePool();
let RELAY_URL = "";

function makeDevice(
  secretKey: Uint8Array,
  state: CouncilState,
  share: SeedShare,
): MemberDevice {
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
  // The device's own mutable state: its share and the current council state
  // are replaced when it adopts a rotation.
  const device: CouncilNostrDevice & { refusedOps: Set<string> } = {
    signer,
    share,
    state: structuredClone(state),
    refusedOps: new Set<string>(),
  };
  const stop = startCouncilMemberListener(
    {
      signer,
      state: () => device.state,
      share: () => device.share,
      policy: (context) =>
        APPROVED_OPS.includes(context.op) && !device.refusedOps.has(context.op),
    },
    { pool: sharedPool, relayUrls: [RELAY_URL] },
  );
  return { npub: pubkey, device, stop, refusedOps: device.refusedOps };
}

async function main(): Promise<void> {
  const relay = await startTestRelay(0);
  RELAY_URL = relay.url;
  console.log("relay:", RELAY_URL);

  const mnemonic = generateTestMnemonic();
  // Member devices ARE the council npubs: each device's Nostr key is its
  // member key (in the app these are the org members' keys).
  const deviceKeys = Array.from({ length: 5 }, () => generateSecretKey());
  const npubs = deviceKeys.map((sk) => getPublicKey(sk));
  const council = await createCouncilWallet(mnemonic, "regtest", { npubs, threshold: 3 });
  console.log("identity pubkey:", bytesToHex(council.identityPublicKey).slice(0, 16) + "…");

  const devices = council.members.map((member, i) =>
    makeDevice(deviceKeys[i], council.state, member.exportShare()),
  );
  await sleep(400);

  const coordinator = { signer: devices[0].device.signer, state: council.state };
  const transport = new NostrCouncilTransport(coordinator, {
    pool: sharedPool,
    relayUrls: [RELAY_URL],
    timeoutMs: 10_000,
  });

  // ── 1. quorum round over Nostr ──
  const shares = await transport.collectShares({
    context: { op: "derive_leaf_key", detail: "leaf-1" },
    need: 3,
  });
  record("quorum round collects 3 verified shares over Nostr", shares.length === 3);

  // ── 2. policy refusal: three of five decline — below the threshold of 3 ──
  devices[1].refusedOps.add("prepare_transfer");
  devices[2].refusedOps.add("prepare_transfer");
  devices[3].refusedOps.add("prepare_transfer");
  let refused: string;
  try {
    await transport.collectShares({
      context: { op: "prepare_transfer", detail: "proposal-x" },
      need: 3,
    });
    refused = "unexpectedly succeeded";
  } catch (error) {
    refused = String(error).includes("Quorum refused") ? "quorum refused" : String(error).slice(0, 80);
  }
  record("round with refusing members fails", refused === "quorum refused", refused);
  devices[1].refusedOps.delete("prepare_transfer");
  devices[2].refusedOps.delete("prepare_transfer");
  devices[3].refusedOps.delete("prepare_transfer");

  // ── 3. rotation: member 5 leaves, a fresh member joins ──
  const leavingNpub = council.state.members[4].npub;
  const joinerKey = generateSecretKey();
  const joinNpub = getPublicKey(joinerKey);
  const rotationListeners: (() => void)[] = [];
  for (const d of devices) {
    const binding = d.device;
    const sub = sharedPool.subscribeMany(
      [RELAY_URL],
      [{ kinds: [30083], "#p": [binding.signer.pubkey], since: 0 }] as never,
      {
        onevent: (event: Event) => {
          void (async () => {
            let content: { op?: string };
            try {
              content = JSON.parse(event.content) as { op?: string };
            } catch {
              return;
            }
            if (content.op !== "reshare") return;
            if (binding.signer.pubkey === leavingNpub) return;
            const isContributor = council.state.members.some(
              (m) => m.npub === binding.signer.pubkey,
            );
            try {
              if (isContributor) {
                await runRotationContributor(binding, event, [RELAY_URL]);
              }
              // Every continuing member is ALSO a next-generation member:
              // they assemble their own new share and confirm.
              const assembled = await runRotationJoiner(binding, event, {
                timeoutMs: 30_000,
                relayUrls: [RELAY_URL],
              });
              binding.share = assembled.share;
              binding.state = assembled.nextState;
            } catch (error) {
              console.log(
                `rotation ${binding.signer.pubkey.slice(0, 8)} failed:`,
                String(error).slice(0, 160),
              );
            }
          })();
        },
      },
    );
    rotationListeners.push(() => sub.close());
  }
  // The joiner runs its own flow on a fresh device.
  const joinerSigner = {
    pubkey: joinNpub,
    signEvent: (template: EventTemplate) =>
      Promise.resolve(
        finalizeEvent(
          { ...template, created_at: template.created_at ?? Math.floor(Date.now() / 1000) },
          joinerKey,
        ),
      ),
    nip44EncryptTo: (to: string, plaintext: string) =>
      Promise.resolve(nip44.encrypt(plaintext, nip44.getConversationKey(joinerKey, to))),
    nip44DecryptFrom: (from: string, payload: string) =>
      Promise.resolve(nip44.decrypt(payload, nip44.getConversationKey(joinerKey, from))),
  };
  const joinerDevice: CouncilNostrDevice = {
    signer: joinerSigner,
    share: { index: 0, v1: new Uint8Array(32), v2: new Uint8Array(32) },
    state: structuredClone(council.state),
  };
  const joinerSub = sharedPool.subscribeMany(
    [RELAY_URL],
    [{ kinds: [30083], "#p": [joinNpub], since: 0 }] as never,
    {
      onevent: (event: Event) => {
        void (async () => {
          try {
            const content = JSON.parse(event.content) as { op?: string };
            if (content.op !== "reshare") return;
            const assembled = await runRotationJoiner(joinerDevice, event, {
              timeoutMs: 20_000,
              relayUrls: [RELAY_URL],
            });
            joinerDevice.share = assembled.share;
            joinerDevice.state = assembled.nextState;
          } catch (error) {
            console.log(
              `joiner failed (kind ${event.kind} id ${event.id.slice(0, 8)}):`,
              String(error).slice(0, 100),
            );
          }
        })();
      },
    },
  );
  rotationListeners.push(() => joinerSub.close());
  await sleep(400);

  const plan = await announceCouncilRotation(
    { signer: coordinator.signer },
    council.state,
    { leave: [leavingNpub], join: [joinNpub] },
    council.state.members.map((m) => m.npub).filter((n) => n !== leavingNpub),
    [RELAY_URL],
  );
  const nextState = await finalizeCouncilRotation(
    { signer: coordinator.signer },
    council.state,
    plan,
    { timeoutMs: 40_000, relayUrls: [RELAY_URL] },
  );
  record(
    "rotation over Nostr completes with a new generation",
    nextState.generation === council.state.generation + 1 &&
      nextState.members.length === 5 &&
      !nextState.members.some((m) => m.npub === leavingNpub),
    `gen ${council.state.generation} → ${nextState.generation}, ${nextState.members.length} members`,
  );
  for (const stop of rotationListeners) stop();

  // ── 4. post-rotation round: only new-generation shares count ──
  const transport2 = new NostrCouncilTransport(
    { signer: coordinator.signer, state: nextState },
    { pool: sharedPool, relayUrls: [RELAY_URL], timeoutMs: 10_000 },
  );
  const shares2 = await transport2.collectShares({
    context: { op: "derive_leaf_key", detail: "leaf-2" },
    need: 3,
  });
  record(
    "post-rotation round succeeds without the leaver",
    shares2.length === 3 &&
      shares2.every((s) => nextState.members.some((m) => m.index === s.index)),
  );

  // The leaver's device kept its OLD share and still approves; the
  // coordinator must reject its stale contribution — only new-generation
  // indices may appear in a collected round.
  const leaverStillAnswered = shares2.every((s) => s.index !== council.state.members[4].index);
  record("stale shares from the departed member are rejected", leaverStillAnswered);

  for (const d of devices) d.stop();
  await relay.close();

  console.log("\n── summary");
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(` ${r.ok ? "✓" : "✗"} ${r.name}${r.note ? ` (${r.note})` : ""}`);
  console.log(failed.length === 0 ? "\nALL TESTS PASSED" : `\n${failed.length} TEST(S) FAILED`);
  process.exit(failed.length === 0 ? 0 : 1);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

main().catch((error) => {
  console.error("FATAL:", error);
  process.exit(1);
});
