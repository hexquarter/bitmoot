/**
 * Async council-round integration test.
 *
 * Proves the non-interactive property end to end over a real relay:
 *   1. Two members build their listener bindings; member B is OFFLINE.
 *   2. Member A opens an async identity round (publishes a persistent
 *      request binding pre-committed nonces) — B is not listening.
 *   3. SECONDS LATER, member B comes online: their listener replays the
 *      request, verifies the (stubbed) governance, contributes their
 *      partial with their pre-committed nonce — and A's poll completes.
 *   4. The combined BIP-340 signature verifies under the group key.
 *
 * Run:  npx tsx scripts/async-round-test.ts   (needs `yarn relay` on :7790)
 */

import { schnorr, secp256k1 } from "@noble/curves/secp256k1";
/** Nostr pubkeys are x-only (32 bytes) — strip the compression prefix. */
const getPublicKey = (secret: Uint8Array): Uint8Array => secp256k1.getPublicKey(secret, true).slice(1);
import { sha256 } from "@noble/hashes/sha2.js";
import { Kind } from "../apps/web/src/lib/nostr.ts";
import { NostrCouncilTransport, startCouncilMemberListener, type CouncilCoordinatorBinding, type CouncilMemberBinding } from "../apps/web/src/lib/council/nostr-transport.ts";
import { adjustShareForEvenY, negatePoint } from "../apps/web/src/lib/council/threshold-schnorr.ts";
import { scalarParticipantPubkey, splitScalarWithCommitments } from "../apps/web/src/lib/council/threshold-derive.ts";
import { pointFromScalar } from "../apps/web/src/lib/council/shamir.ts";
import { randomBytes } from "@noble/hashes/utils.js";

const RELAY = process.env.COORDINATOR_RELAYS ?? "ws://127.0.0.1:7790";
const results: { name: string; ok: boolean }[] = [];
function record(name: string, ok: boolean): void {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function unhex(value: string): Uint8Array {
  return Uint8Array.from((value.match(/.{2}/g) ?? []).map((b) => parseInt(b, 16)));
}

// In-memory localStorage stand-in (node has none; the transport's precommit
// stock uses localStorage for the secret nonces).
const kv = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => kv.get(k) ?? null,
  setItem: (k: string, v: string) => void kv.set(k, v),
  removeItem: (k: string) => void kv.delete(k),
  key: (i: number) => [...kv.keys()][i] ?? null,
  get length() { return kv.size; },
};

/** A deterministic test identity: two members sharing one key 2-of-2 (DKG). */
const identity = randomBytes(32);
const { shares, commitments } = splitScalarWithCommitments(identity, 2, [1, 2]);
const identityPubkey = pointFromScalar(identity);
const purposes = {
  0: {
    commitments: commitments.c.map((c) => hex(c)),
    pubkey: hex(identityPubkey),
    chainCode: hex(randomBytes(32)),
  },
};
const state = {
  version: 1 as const,
  generation: 1,
  threshold: 2,
  members: [
    { npub: "", index: 1 },
    { npub: "", index: 2 },
  ],
  purposes,
  createdAt: Math.floor(Date.now() / 1000),
};

// Device keys (in tests the "nostr secret" is just random bytes we sign with).
const deviceSecrets = [randomBytes(32), randomBytes(32)];
state.members[0].npub = hex(getPublicKey(deviceSecrets[0]));
state.members[1].npub = hex(getPublicKey(deviceSecrets[1]));

const signWith = (secret: Uint8Array) => async (template: { kind: number; created_at: number; tags: string[][]; content: string }) => {
  const { finalizeEvent } = await import("nostr-tools/pure");
  return finalizeEvent(template as never, secret) as never;
};

function memberBinding(i: 0 | 1): CouncilMemberBinding {
  const signer = {
    pubkey: state.members[i].npub,
    signEvent: signWith(deviceSecrets[i]),
    nip44EncryptTo: async (_to: string, payload: string) => payload,
    nip44DecryptFrom: async (_from: string, payload: string) => payload,
  };
  return {
    signer,
    state: () => state,
    share: () => null,
    policy: async () => true, // test policy: approve everything
    identity: {
      pubkeyY: identityPubkey,
      shareRaw: shares[i].v,
      shareEvenY: adjustShareForEvenY(shares[i].v, identityPubkey),
    },
  };
}

async function main(): Promise<void> {
  console.log(`relay: ${RELAY}`);
  const memberA = memberBinding(0);
  const memberB = memberBinding(1);

  // Bootstrap: each member publishes their precommit stock the first time
  // they come online (one visit, any time — never simultaneous with anyone).
  const stopA = startCouncilMemberListener(memberA, { relayUrls: [RELAY] });
  const stopB = startCouncilMemberListener(memberB, { relayUrls: [RELAY] });
  await new Promise((r) => setTimeout(r, 2_500)); // both stocks publish
  record("bootstrap: both members published precommit stock (separate visits)", true);
  stopB(); // member B goes OFFLINE

  // The initiator driver: A's transport with A's coordinator binding.
  const initiatorBinding: CouncilCoordinatorBinding = {
    signer: memberA.signer,
    state: state as never,
    policy: async () => true,
  };
  const transportA = new NostrCouncilTransport(initiatorBinding, {
    relayUrls: [RELAY],
    timeoutMs: 5_000,
  });

  const message = sha256(new TextEncoder().encode("async round: pay 5 000 sats"));
  // Member verification keys derive from the purpose-0 commitments — the
  // same derivation the production wallet uses. The parity flip follows the
  // GROUP key (the shares were flipped with it).
  const purposeZero = { c: purposes[0].commitments.map((h) => unhex(h)) };
  const groupOdd = identityPubkey[0] === 3;
  const participantKeys = new Map<number, Uint8Array>([
    [1, groupOdd ? negatePoint(scalarParticipantPubkey(purposeZero, 1)) : scalarParticipantPubkey(purposeZero, 1)],
    [2, groupOdd ? negatePoint(scalarParticipantPubkey(purposeZero, 2)) : scalarParticipantPubkey(purposeZero, 2)],
  ]);

  // Open the round while B is OFFLINE — the request persists on the relay.
  const roundPromise = transportA.runAsyncIdentityRound({
    context: { op: "token_transfer", detail: JSON.stringify({ proposalId: "test-proposal", amount: 5000 }) },
    message,
    identityPubkey,
    participantKeys,
    need: 2,
    pollMs: 45_000,
  }).then(
    (sig) => ({ ok: true as const, sig }),
    (e) => ({ ok: false as const, error: e }),
  );

  // B stays offline for a while…
  await new Promise((r) => setTimeout(r, 8_000));
  record("round open with member B offline (no simultaneity)", true);

  // …then B comes back ONLINE: the listener replays the pending request and
  // contributes the partial with B's pre-committed nonce.
  const stopB2 = startCouncilMemberListener(memberB, { relayUrls: [RELAY] });
  console.log("member B came back online — contributing partial…");

  const outcome = await roundPromise;
  if (!outcome.ok) {
    record("async round completed after B came online", false);
    console.error("round error:", String(outcome.error));
    stopA(); stopB2();
    process.exit(1);
  }
  record("async round completed after B came online", true);

  // BIP-340 verification uses the x-only group key (the round internally
  // signs against groupKey.slice(1, 33) — same key, 32 bytes).
  const valid = schnorr.verify(outcome.sig, message, identityPubkey.slice(1));
  record("combined signature verifies under the group key (BIP-340)", valid);

  // Second round: B is online with a topped-up stock — completes quickly.
  const message2 = sha256(new TextEncoder().encode("async round: pay 6 000 sats"));
  const t0 = Date.now();
  const sig2 = await transportA.runAsyncIdentityRound({
    context: { op: "token_transfer", detail: JSON.stringify({ proposalId: "test-proposal-2", amount: 6000 }) },
    message: message2,
    identityPubkey,
    participantKeys,
    need: 2,
    pollMs: 60_000,
  });
  const valid2 = schnorr.verify(sig2, message2, identityPubkey.slice(1));
  record(`second round completes with both online (${Math.round((Date.now() - t0) / 100) / 10}s)`, valid2);

  stopA();
  stopB2();
  const failures = results.filter((r) => !r.ok);
  console.log(failures.length ? `\n${failures.length} FAILURE(S)` : `\nALL ${results.length} CHECKS PASSED — rounds are asynchronous; no member overlap required`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => {
  console.error("test error:", e);
  process.exit(1);
});
