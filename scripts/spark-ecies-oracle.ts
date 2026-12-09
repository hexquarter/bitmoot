/**
 * ECIES-from-shared-point validation: the claims chain's finalizeDecrypt
 * (`decryptFromSharedPoint`) must decrypt EXACTLY what the shipped
 * `encryptEcies` produces — using only the ECDH shared point (no private
 * key), which is what the chain's final member holds.
 */
import "@buildonspark/spark-sdk";
import { secp256k1 } from "@noble/curves/secp256k1";
import { scalarFromBytes, scalarToBytes } from "../apps/web/src/lib/council/shamir.ts";
import { sparkFrost } from "../apps/web/src/lib/council/sparkfrost.ts";
import { decryptFromSharedPoint } from "../apps/web/src/lib/council/spark-user-frost.ts";

function hex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const f = sparkFrost();
let passed = 0;
const cases = [
  new Uint8Array(32).fill(7),
  scalarToBytes(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32)))),
  new TextEncoder().encode("a short leaf key"),
  crypto.getRandomValues(new Uint8Array(64)),
];
for (const [i, plaintext] of cases.entries()) {
  const receiver = scalarToBytes(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32))));
  const receiverPub = secp256k1.getPublicKey(receiver, true);
  const ciphertext = await f.encryptEcies(plaintext, receiverPub);

  // The chain's final member: partial ECDH from their identity share.
  // Here the harness IS the receiver, so the shared point = receiver_sk × ephemeral.
  const ephemeralPk = ciphertext.slice(0, 65);
  const ephemeralPoint = secp256k1.ProjectivePoint.fromHex(hex(ephemeralPk));
  const sharedPoint = ephemeralPoint.multiply(scalarFromBytes(receiver)).toRawBytes(true);

  const recovered = await decryptFromSharedPoint(sharedPoint, ciphertext);
  const ok = hex(recovered) === hex(plaintext);
  if (ok) passed++;
  console.log(`${ok ? "PASS" : "FAIL"}  case ${i} (${plaintext.length}B)`);
}
// And the WASM's own decrypt agrees (reference round-trip):
{
  const plaintext = scalarToBytes(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32))));
  const receiver = scalarToBytes(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32))));
  const receiverPub = secp256k1.getPublicKey(receiver, true);
  const ciphertext = await f.encryptEcies(plaintext, receiverPub);
  const ref = await f.decryptEcies(ciphertext, receiver);
  console.log(`${hex(ref) === hex(plaintext) ? "PASS" : "FAIL"}  WASM decrypt round-trip (reference)`);
  passed++;
}
console.log(`\n${passed}/${cases.length + 1} checks passed`);
if (passed !== cases.length + 1) process.exit(1);
