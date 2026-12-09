/**
 * Spark FROST oracle validation — THE byte-compat gate.
 *
 * The committee's TS implementation of the Spark user position
 * (`spark-user-frost.ts`) must produce BYTE-IDENTICAL partials to the
 * shipped spark-sdk implementation (`sparkFrost().signFrost` with the full
 * leaf secret in hand) across many random fixtures — including even-y and
 * odd-y group keys (both parity paths), large operator sets, and different
 * messages.
 *
 * Run: `node --experimental-strip-types --no-warnings scripts/spark-frost-oracle.ts`
 */
import "@buildonspark/spark-sdk";
import { secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2.js";
import { scalarFromBytes, scalarToBytes } from "../apps/web/src/lib/council/shamir.ts";
import { sparkFrost, randomNonce, commitmentFromNonce } from "../apps/web/src/lib/council/sparkfrost.ts";
import { computeSparkUserPartial } from "../apps/web/src/lib/council/spark-user-frost.ts";

function hex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}
interface Fixture {
  label: string;
  x: Uint8Array;
  vk: Uint8Array;
  message: Uint8Array;
  commitments: Record<string, { hiding: Uint8Array; binding: Uint8Array }>;
  nonces: { hiding: Uint8Array; binding: Uint8Array };
  self: { hiding: Uint8Array; binding: Uint8Array };
}

function makeFixture(label: string, operatorCount: number): Fixture {
  const x = scalarToBytes(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32))));
  const vk = secp256k1.getPublicKey(x, true);
  const message = sha256(new TextEncoder().encode(`oracle ${label} ${crypto.getRandomValues(new Uint8Array(8))}`));
  const commitments: Record<string, { hiding: Uint8Array; binding: Uint8Array }> = {};
  for (let i = 0; i < operatorCount; i++) {
    const idHex = hex(sha256(new TextEncoder().encode(`operator-${label}-${i}`)));
    commitments[idHex] = {
      hiding: secp256k1.getPublicKey(scalarToBytes(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32)))), true),
      binding: secp256k1.getPublicKey(scalarToBytes(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32)))), true),
    };
  }
  const nonces = randomNonce();
  return {
    label,
    x,
    vk,
    message,
    commitments,
    nonces: { hiding: nonces.hiding, binding: nonces.binding },
    self: commitmentFromNonce(nonces),
  };
}

async function runFixture(fixture: Fixture): Promise<{ ok: boolean; note: string }> {
  const f = sparkFrost();
  const ref = await f.signFrost({
    message: fixture.message,
    keyPackage: { secretKey: fixture.x, publicKey: fixture.vk, verifyingKey: fixture.vk },
    nonce: fixture.nonces,
    selfCommitment: fixture.self,
    statechainCommitments: fixture.commitments,
  });
  const mine = computeSparkUserPartial({
    x: fixture.x,
    verifyingKey: fixture.vk,
    message: fixture.message,
    statechainCommitments: fixture.commitments,
    selfCommitment: fixture.self,
    nonces: { d: fixture.nonces.hiding, e: fixture.nonces.binding },
  });
  const ok = hex(ref) === hex(mine);
  const parity = fixture.vk[0] === 3 ? "odd-y" : "even-y";
  return { ok, note: `${parity}, ${Object.keys(fixture.commitments).length} ops${ok ? "" : ` ref=${hex(ref).slice(0, 12)}… ts=${hex(mine).slice(0, 12)}…`}` };
}

const fixtures: Fixture[] = [
  makeFixture("even-3", 3),
  makeFixture("odd-3", 3),
  makeFixture("even-5", 5),
  makeFixture("odd-5", 5),
  makeFixture("even-2", 2),
  makeFixture("odd-2", 2),
  makeFixture("even-8", 8),
  makeFixture("odd-8", 8),
  makeFixture("even-1", 1),
  makeFixture("odd-1", 1),
];

let passed = 0;
for (const fixture of fixtures) {
  const { ok, note } = await runFixture(fixture);
  if (ok) passed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${fixture.label} — ${note}`);
}
console.log(`\n${passed}/${fixtures.length} fixtures byte-identical to the shipped WASM`);
if (passed !== fixtures.length) process.exit(1);
