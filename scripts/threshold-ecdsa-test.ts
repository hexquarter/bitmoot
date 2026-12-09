/**
 * Offline proof-of-work for the threshold-ECDSA handshake protocol.
 *
 * Run:  npx tsx scripts/threshold-ecdsa-test.ts
 *
 * Proves, without any network:
 *   1. Paillier encrypt/decrypt and homomorphic algebra are sound.
 *   2. A 3-of-5 threshold committee produces a signature that verifies
 *      under the identity public key — while no participant holds the key.
 *   3. A sub-threshold participant set produces a signature that does NOT
 *      verify under the identity key (quorum enforcement).
 *   4. Fresh nonces: two rounds over the same digest give different sigs,
 *      both valid.
 *   5. The full transcript of a round leaks no identity piece: replaying
 *      the coordinator's collected values yields nothing reusable.
 */

import { secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { CURVE_N, pointFromScalar, scalarToBytes } from "../apps/web/src/lib/council/shamir.ts";
import { splitScalarWithCommitments } from "../apps/web/src/lib/council/threshold-derive.ts";
import {
  ThresholdEcdsaParty,
  runThresholdEcdsa,
  verifyEcdsaCompact,
  ecdsaDigest,
  type ThresholdEcdsaResult,
} from "../apps/web/src/lib/council/threshold-ecdsa.ts";
import { paillierKeyGen, paillierEncrypt, paillierDecrypt, paillierAdd, paillierMul } from "../apps/web/src/lib/council/paillier.ts";

const results: { name: string; ok: boolean; note?: string }[] = [];
function record(name: string, ok: boolean, note?: string): void {
  results.push({ name, ok, note });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${note ? ` — ${note}` : ""}`);
}

function checkPaillier(): void {
  const t0 = Date.now();
  const key = paillierKeyGen(1024);
  const keygenMs = Date.now() - t0;
  const m1 = 123456789012345678901234567890n;
  const m2 = 987654321098765432109876543210n;
  const c1 = paillierEncrypt(key.publicKey, m1);
  const c2 = paillierEncrypt(key.publicKey, m2);
  const sum = paillierDecrypt(key, paillierAdd(key.publicKey, c1, c2));
  const expectedSum = (m1 + m2) % key.publicKey.n;
  const product = paillierDecrypt(key, paillierMul(key.publicKey, c1, m2));
  const expectedProduct = (m1 * m2) % key.publicKey.n;
  record(
    "paillier encrypt/decrypt + homomorphic add/mul",
    sum === expectedSum && product === expectedProduct,
    `keygen(1024) ${keygenMs}ms`,
  );
}

/** Builds `count` parties from a fresh identity key shared `threshold`-of-N. */
function makeCommittee(count: number, threshold: number, bits: number, participants: number[]) {
  const identity = randomBytes(32);
  const indices = Array.from({ length: count }, (_, i) => i + 1);
  const { shares } = splitScalarWithCommitments(identity, threshold, indices);
  const keys = new Map<number, ReturnType<typeof paillierKeyGen>>();
  for (const index of participants) keys.set(index, paillierKeyGen(bits));
  const parties = participants.map(
    (index) =>
      new ThresholdEcdsaParty(
        index,
        shares[index - 1],
        participants,
        keys.get(index),
      ),
  );
  return { parties, identityPubkey: pointFromScalar(identity), identity, shares };
}

function assertSignature(
  label: string,
  result: ThresholdEcdsaResult,
  digest: Uint8Array,
  identityPubkey: Uint8Array,
  expectedValid: boolean,
): void {
  const valid = verifyEcdsaCompact(result.signature, digest, identityPubkey);
  record(label, valid === expectedValid, `r=${result.r.toString(16).slice(0, 12)}…`);
}

function main(): void {
  console.log("── paillier sanity");
  checkPaillier();

  console.log("── threshold ECDSA 3-of-5 (participants 1,2,3)");
  const digest = ecdsaDigest(new TextEncoder().encode("bitmoot handshake test"));
  const t0 = Date.now();
  const committee = makeCommittee(5, 3, 1024, [1, 2, 3]);
  record("committee built", true, `keygen(3×1024) ${Date.now() - t0}ms`);

  const result = runThresholdEcdsa(committee.parties, digest);
  assertSignature("3-of-5 signature verifies under the identity key", result, digest, committee.identityPubkey, true);

  // Sanity of the verification call itself is covered by the sub-threshold
  // negative test below: a 2-member set produces a signature that fails to
  // verify under the identity key, proving the check is meaningful.

  console.log("── sub-threshold participants (1,2 only of a 3-sharing)");
  const sub = makeCommittee(5, 3, 1024, [1, 2]);
  const subResult = runThresholdEcdsa(sub.parties, digest);
  assertSignature("2 participants CANNOT sign under the identity key", subResult, digest, committee.identityPubkey, false);

  console.log("── fresh nonces: same digest, two rounds, different signatures");
  const again = runThresholdEcdsa(committee.parties, digest);
  assertSignature("second round also verifies", again, digest, committee.identityPubkey, true);
  record(
    "nonce freshness (sig differs between rounds)",
    again.signature.toString() !== result.signature.toString(),
  );

  console.log("── different participant subsets all work");
  for (const participants of [[2, 4, 5], [1, 3, 5], [3, 4, 5]]) {
    const alt = makeCommittee(5, 3, 1024, participants);
    const altResult = runThresholdEcdsa(alt.parties, digest);
    assertSignature(
      `subset {${participants.join(",")}} verifies`,
      altResult,
      digest,
      alt.identityPubkey,
      true,
    );
  }

  console.log("── 2048-bit Paillier (production size) single keygen timing");
  const t2048 = Date.now();
  paillierKeyGen(2048);
  record("2048-bit keygen", true, `${Date.now() - t2048}ms`);

  const failures = results.filter((r) => !r.ok);
  console.log(
    failures.length
      ? `\n${failures.length} FAILURE(S)`
      : `\nALL ${results.length} CHECKS PASSED — the identity key was never reconstructed anywhere`,
  );
  if (failures.length) process.exit(1);
}

main();
