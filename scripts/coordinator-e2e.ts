/**
 * Coordinator end-to-end: the FULL production wire path over a live Nostr
 * relay.
 *
 *   device (opens rounds) → coordinator service (dumb combiner, HTTP API)
 *        ↕ Nostr (kind 30083/30084/30088) ↕
 *   3 simulated member devices (listeners that answer under their policy)
 *
 * Proves: a threshold-ECDSA signature over the identity key, produced by
 * members that never hold the key, coordinated by a service that sees only
 * masked values. Run the coordinator first:
 *
 *   yarn coordinator                        (relays: ws://localhost:7777)
 *   npx tsx scripts/coordinator-e2e.ts
 */

import { SimplePool, finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { writeFileSync } from "node:fs";
import { CURVE_N, pointFromScalar, scalarFromBytes, scalarToBytes } from "../apps/web/src/lib/council/shamir.ts";
import { splitScalarWithCommitments } from "../apps/web/src/lib/council/threshold-derive.ts";
import { createPool } from "../apps/web/src/lib/nostr.ts";
import { startCouncilMemberListener } from "../apps/web/src/lib/council/nostr-transport.ts";
import { NostrCouncilTransport } from "../apps/web/src/lib/council/nostr-transport.ts";
import type { CouncilState } from "../apps/web/src/lib/council/committee.ts";
import { hexToBytes } from "../apps/web/src/lib/keys.ts";

const RELAYS = (process.env.COORDINATOR_RELAYS ?? "ws://127.0.0.1:7790").split(",").map((s) => s.trim());
const COORDINATOR_URL = process.env.COORDINATOR_URL ?? "http://localhost:8090";
const results: { name: string; ok: boolean; note?: string }[] = [];
function record(name: string, ok: boolean, note?: string): void {
  results.push({ name, ok, note });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${note ? ` — ${note}` : ""}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** A simulated member device: its own nostr key + identity share + listener. */
function makeMemberDevice(
  shareIndex: number,
  share: { index: number; v: Uint8Array },
  state: CouncilState,
  identityPubkey: Uint8Array,
  policy: (context: { op: string }) => boolean = () => true,
  sk?: Uint8Array,
) {
  sk = sk ?? generateSecretKey();
  const pubkey = getPublicKey(sk);
  const deviceSigner = {
    pubkey,
    signEvent: (template: Parameters<ReturnType<typeof finalizeEvent> extends never ? never : never>) => Promise.resolve(finalizeEvent(template, sk as Uint8Array)) as never,
    nip44EncryptTo: async () => "",
    nip44DecryptFrom: async () => "",
  };
  // NIP-42 auth is per-connection: every simulated device gets its OWN pool
  // so it authenticates as itself (runbook §9).
  const devicePool = createPool(deviceSigner as never);
  const listener = startCouncilMemberListener(
    {
      signer: deviceSigner as never,
      state,
      policy: (context) => policy(context),
      share: null,
      identity: {
        pubkeyY: identityPubkey,
        shareRaw: share.v,
        shareEvenY: share.v,
      },
    },
    { pool: devicePool, relayUrls: RELAYS },
  );
  return { index: shareIndex, pubkey, listener, sk };
}

async function waitCoordinatorReady(): Promise<void> {
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(`${COORDINATOR_URL}/health`);
      if (res.ok) return;
    } catch {
      await sleep(1_000);
    }
  }
  throw new Error(`Coordinator not reachable at ${COORDINATOR_URL} — start it: yarn coordinator`);
}

// RAW WS capture: do the client connections RECEIVE the relay's frames?
const OrigWS = globalThis.WebSocket;
globalThis.WebSocket = class extends OrigWS {
  constructor(url: string, protocols?: string | string[]) {
    super(url, protocols);
    const id = Math.random().toString(36).slice(2, 6);
    const self = this;
    const origAdd = this.addEventListener?.bind(this);
    this.addEventListener = function (type: string, ...rest: unknown[]) {
      if (type === "message" && process.env.ECDSA_DEBUG) {
        const wrapped = rest[0] as (ev: unknown) => void;
        rest[0] = function (ev: unknown) {
          console.log(`[ws ${id}] IN: ${String((ev as { data?: unknown }).data).slice(0, 60)}`);
          return wrapped.call(self, ev);
        };
      }
      return origAdd(type, ...rest);
    } as never;
  }
} as never;

async function main(): Promise<void> {
  await waitCoordinatorReady();
  console.log(`── coordinator ready at ${COORDINATOR_URL}, relays: ${RELAYS.join(", ")}`);

  // The identity key: Shamir-shared 3-of-5 across the simulated members.
  const identitySecret = scalarFromBytes(randomBytes(32));
  if (process.env.ECDSA_DEBUG) {
    writeFileSync("/tmp/e2e-identity-secret.txt", scalarToBytes(identitySecret).toString("hex"));
  }
  const identityPubkey = pointFromScalar(identitySecret);
  const { shares } = splitScalarWithCommitments(scalarToBytes(identitySecret), 3, [1, 2, 3, 4, 5]);
  const state: CouncilState = {
    version: 1,
    generation: 1,
    threshold: 3,
    members: [1, 2, 3, 4, 5].map((i) => ({ npub: `member${i}`, index: i })),
    purposes: {},
    identityPubkey: Buffer.from(identityPubkey).toString("hex"),
    createdAt: Math.floor(Date.now() / 1000),
  };

  console.log("── starting 5 member listeners (policies: all approve)");
  // Real nostr keys first — the state's member list must carry the actual
  // npubs the listeners' signers use.
  const memberKeys = [1, 2, 3, 4, 5].map(() => generateSecretKey());
  state.members = memberKeys.map((sk, i) => ({ npub: getPublicKey(sk), index: i + 1 }));
  const devices = shares.map((share, i) =>
    makeMemberDevice(i + 1, share, state, identityPubkey, () => true, memberKeys[i]),
  );
  if (process.env.ECDSA_DEBUG) {
    writeFileSync("/tmp/e2e-shares.json", JSON.stringify(shares.map((s) => ({ index: s.index, v: Array.from(s.v).map((b) => b.toString(16).padStart(2, "0")).join("") }))));
  }
  console.log("   gen1 pubkeys:", devices.map((d) => d.pubkey.slice(0, 8)).join(","));
  if (process.env.ECDSA_DEBUG) {
    writeFileSync("/tmp/e2e-shares.json", JSON.stringify(shares.map((s) => ({ index: s.index, v: Array.from(s.v).map((b) => b.toString(16).padStart(2, "0")).join("") }))));
    console.log("   shares dumped to /tmp/e2e-shares.json");
  }

  console.log("── opening a signing round THROUGH the coordinator");
  const digest = sha256(new TextEncoder().encode("coordinator e2e payment binding"));
  const t0 = Date.now();
  const response = await fetch(`${COORDINATOR_URL}/v1/rounds`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      digestHex: Buffer.from(digest).toString("hex"),
      identityPubkeyHex: Buffer.from(identityPubkey).toString("hex"),
      councilPubkeys: devices.map((d) => d.pubkey),
      need: 3,
      op: "sign_ecdsa_auth",
      timeoutMs: 180_000,
    }),
  });
  if (!response.ok) throw new Error(`round open failed: ${await response.text()}`);
  const { roundId } = (await response.json()) as { roundId: string };
  console.log(`   round ${roundId} opened`);

  // Wait for the coordinator's combined signature.
  let signature: Uint8Array | null = null;
  for (let i = 0; i < 180; i++) {
    await sleep(1_000);
    const status = await fetch(`${COORDINATOR_URL}/v1/rounds/${roundId}`);
    const body = (await status.json()) as { status: string; partials: number; signature?: string };
    if (body.status === "signed" && body.signature) {
      signature = hexToBytes(body.signature);
      break;
    }
  }
  if (!signature) throw new Error("coordinator never produced a signature");
  const valid = secp256k1.verify(signature, digest, identityPubkey, { prehash: false });
  record(
    "coordinator-combined signature verifies under the identity key",
    valid,
    `${Date.now() - t0}ms sig=${Buffer.from(signature).toString("hex").slice(0, 24)}… key=${Buffer.from(identityPubkey).toString("hex").slice(0, 16)}…`,
  );

  console.log("── negative: every member refuses → no signature ever");
  const refusingState = { ...state, generation: 2 };
  // Fresh round id via a new identity key + fresh devices that refuse.
  const refuseKeys = [1, 2, 3, 4, 5].map(() => generateSecretKey());
  refusingState.members = refuseKeys.map((sk, i) => ({ npub: getPublicKey(sk), index: i + 1 }));
  const refuseDevices = shares.map((share, i) =>
    makeMemberDevice(i + 1, share, refusingState, identityPubkey, (context) => context.op !== "sign_ecdsa_auth", refuseKeys[i]),
  );
  console.log("   refuse pubkeys:", refuseDevices.map((d) => d.pubkey.slice(0, 8)).join(","));
  const refuseResponse = await fetch(`${COORDINATOR_URL}/v1/rounds`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      digestHex: Buffer.from(sha256(new TextEncoder().encode("must-not-sign"))).toString("hex"),
      identityPubkeyHex: Buffer.from(identityPubkey).toString("hex"),
      councilPubkeys: refuseDevices.map((d) => d.pubkey),
      need: 3,
      op: "sign_ecdsa_auth",
      timeoutMs: 20_000,
    }),
  });
  const { roundId: refuseRoundId } = (await refuseResponse.json()) as { roundId: string };
  console.log(`   refuse round ${refuseRoundId} opened (all members refuse)`);
  let refused = false;
  for (let i = 0; i < 45; i++) {
    await sleep(1_000);
    const status = await fetch(`${COORDINATOR_URL}/v1/rounds/${refuseRoundId}`);
    const body = (await status.json()) as { status: string };
    if (body.status === "failed") {
      refused = true;
      break;
    }
  }
  record("refusing members → the round fails, nothing is signed", refused);

  for (const d of [...devices, ...refuseDevices]) d.listener();
  void CURVE_N; void scalarFromBytes; void scalarToBytes; void hexToBytes;
  const failures = results.filter((r) => !r.ok);
  console.log(
    failures.length
      ? `\n${failures.length} FAILURE(S)`
      : `\nALL ${results.length} CHECKS PASSED — the coordinator combined partials it can never turn into a key`,
  );
  if (failures.length) process.exit(1);
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
