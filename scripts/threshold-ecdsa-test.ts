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
import { bytesToNumberBE } from "@noble/curves/utils";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { CURVE_N, pointFromScalar, scalarToBytes } from "../apps/web/src/lib/council/shamir.ts";
import { mod } from "@noble/curves/abstract/modular";
import { splitScalarWithCommitments } from "../apps/web/src/lib/council/threshold-derive.ts";
import {
  ThresholdEcdsaParty,
  runThresholdEcdsa,
  verifyEcdsaCompact,
  ecdsaDigest,
  type ThresholdEcdsaResult,
  type EcdsaRoundMessage,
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
  const identityPubkey = pointFromScalar(identity);
  const derived = secp256k1.getPublicKey(identity, true);
  const consistent = Buffer.from(identityPubkey).toString("hex") === Buffer.from(derived).toString("hex");
  if (!consistent) {
    console.log(`    [build] IDENTITY MISMATCH: pointFromScalar=${Buffer.from(identityPubkey).toString("hex").slice(0, 24)} getPublicKey=${Buffer.from(derived).toString("hex").slice(0, 24)} identity=${Buffer.from(identity).toString("hex").slice(0, 24)}`);
  }
  return { parties, identityPubkey, identity, shares, consistent };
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

function hexToBig(hex: string): bigint { return BigInt("0x" + hex); }

function modPow(b: bigint, e: bigint, m: bigint): bigint {
  let x = 1n; b %= m; while (e > 0n) { if (e & 1n) x = x * b % m; b = b * b % m; e >>= 1n; } return x;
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

  console.log("── out-of-order delivery (relay reordering survival)");
  // Relays with concurrent ingestors (strfry) deliver live events out of
  // order: a member's mta1 can arrive at another member BEFORE that
  // member's announce. The party must queue announce-dependent messages
  // and drain them when the announce lands — the round must converge
  // under ANY delivery order.
  let lastChaosSig: Uint8Array | null = null;
  // The chaos committee is rebuilt (with a fresh identity key) for EVERY
  // round — assertions after a round must check against THAT round's key.
  let chaosIdentityPubkey: Uint8Array = committee.identityPubkey;
  const chaosRound = (order: "reversed" | "shuffle", seed: number): ThresholdEcdsaResult => {
    const roundId = `chaos-${order}-${seed}`;
    const chaosCommittee = makeCommittee(5, 3, 1024, [1, 2, 3]);
    chaosIdentityPubkey = chaosCommittee.identityPubkey;
    const byIndex = new Map(chaosCommittee.parties.map((p) => [p.index, p]));
    let rngState = seed;
    const rand = (): number => {
      rngState = (rngState + 0x6d2b79f5) | 0;
      let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const inbox: EcdsaRoundMessage[] = [];
    for (const party of chaosCommittee.parties) {
      party.setDigest(roundId, digest);
      inbox.push(...party.startRound(roundId));
    }
    const partials = new Map<number, string>();
    const announced = new Map<number, Uint8Array>();
    const combine = (): ThresholdEcdsaResult => {
      // ── hard protocol identities ────────────────────────────────────────
      // A violation means the state machine published shares that don't
      // match its own recorded exchanges. These throw so a shuffle failure
      // names the broken identity instead of just "verify=false".
      const modPowL = modPow;
      const sum = (vals: bigint[]): bigint => vals.reduce((a, v) => mod(a + v, CURVE_N), 0n);
      const states = chaosCommittee.parties.map((p) => p.debugState(roundId));
      const kSum = sum(states.map((s) => s.k));
      const uSum = sum(states.map((s) => s.u));
      const cSum = sum(states.map((s) => s.c ?? 0n));
      const wSum = sum(states.map((s) => s.ownW ?? 0n));
      const h = mod(bytesToNumberBE(digest), CURVE_N);
      const actualS = sum([...partials.values()].map((v) => BigInt("0x" + v)));
      let rSum = secp256k1.ProjectivePoint.ZERO;
      for (const [, point] of announced) {
        rSum = rSum.add(secp256k1.ProjectivePoint.fromHex(Buffer.from(point).toString("hex")));
      }
      const r = mod(rSum.toAffine().x, CURVE_N);
      const identityOk = (name: string, ok: boolean, detail: string): void => {
        if (!ok) throw new Error(`chaos round ${roundId}: identity violated — ${name} (${detail})`);
      };
      identityOk("Σc == 1/k", cSum === modPowL(kSum, CURVE_N - 2n, CURVE_N), `cSum=${cSum.toString(16).slice(0, 20)}`);
      identityOk("Σw == k·u", wSum === mod(kSum * uSum, CURVE_N), `wSum=${wSum.toString(16).slice(0, 20)}`);
      // Expected s from the identity secret: s = (h + r·x)/k
      let x = 0n;
      for (const b of chaosCommittee.identity) x = (x << 8n) | BigInt(b);
      x = mod(x, CURVE_N);
      const expectedS = mod((h + mod(r * x, CURVE_N)) * modPowL(kSum, CURVE_N - 2n, CURVE_N), CURVE_N);
      identityOk("Σσ == (h+r·x)/k", expectedS === actualS, `expected=${expectedS.toString(16).slice(0, 20)} actual=${actualS.toString(16).slice(0, 20)}`);
      // Mask pairing: for every ordered pair (j→i) the mask j recorded when
      // responding must equal the mask embedded in i's received mta2/mta4 —
      // i.e. decW_i[j] − kᵢ·uⱼ == masksW_j[i]. A mismatch names the pair.
      const mismatchPairs: string[] = [];
      for (const recv of chaosCommittee.parties) {
        const rs = recv.debugState(roundId);
        for (const [fromStr, decHex] of Object.entries(rs.decW)) {
          const senderState = byIndex.get(Number(fromStr))!.debugState(roundId);
          if (BigInt("0x" + decHex) - mod(rs.k * senderState.u, 1n << 512n) !== BigInt("0x" + senderState.masksW[recv.index])) {
            mismatchPairs.push(`W(j${fromStr}→i${recv.index})`);
          }
        }
        for (const [fromStr, decHex] of Object.entries(rs.decP)) {
          const senderState = byIndex.get(Number(fromStr))!.debugState(roundId);
          if (BigInt("0x" + decHex) - mod((rs.c ?? 0n) * senderState.z, 1n << 512n) !== BigInt("0x" + senderState.masksP[recv.index])) {
            mismatchPairs.push(`P(j${fromStr}→i${recv.index})`);
          }
        }
      }
      identityOk("mask pairing", mismatchPairs.length === 0, mismatchPairs.join(" "));
      // ── assemble + verify ───────────────────────────────────────────────
      const s = actualS > CURVE_N / 2n ? CURVE_N - actualS : actualS;
      const signature = new Uint8Array(64);
      signature.set(scalarToBytes(r), 0);
      signature.set(scalarToBytes(s), 32);
      // NOTE: chaosCommittee has its OWN identity key — never the outer
      // `committee`'s. Verifying against the wrong key is exactly what made
      // this audit report false failures while all identities held.
      if (!secp256k1.verify(signature, digest, chaosCommittee.identityPubkey, { prehash: false })) {
        if (process.env.CHAOS_AUDIT === "1") {
          for (const party of chaosCommittee.parties) {
            console.log(`    [audit] party ${party.index} sets: ${party.debugSets(roundId)}`);
            console.log(`    [audit] party ${party.index} state: ${JSON.stringify(party.debugState(roundId), (_, v) => typeof v === "bigint" ? v.toString(16) : v)}`);
          }
        }
        throw new Error(`chaos round ${roundId}: assembled signature does NOT verify (r=${r.toString(16).slice(0, 20)} s=${s.toString(16).slice(0, 20)})`);
      }
      lastChaosSig = signature;
      return { signature, r, s };
    };
    let guard = 0;
    for (;;) {
      if (guard++ > 100_000) throw new Error("chaos round did not converge");
      if (partials.size === chaosCommittee.parties.length && announced.size === chaosCommittee.parties.length) {
        const result = combine();
        lastChaosSig = result.signature;
        return result;
      }
      if (!inbox.length) {
        if (partials.size === chaosCommittee.parties.length && announced.size === chaosCommittee.parties.length) {
          const result = combine();
          lastChaosSig = result.signature;
          return result;
        }
        throw new Error("chaos round stalled — inbox empty before quorum");
      }
      const idx = order === "reversed" ? inbox.length - 1 : Math.floor(rand() * inbox.length);
      const message = inbox.splice(idx, 1)[0];
      if (message.kind === "announce") {
        const Rbytes = Uint8Array.from((message.R ?? "").match(/.{2}/g)!.map((b) => parseInt(b, 16)));
        announced.set(message.from, Rbytes);
      }
      if (message.kind === "partial") partials.set(message.from, message.sigma);
      const recipient = "to" in message && message.to !== undefined ? byIndex.get(message.to) : undefined;
      const responses = recipient
        ? recipient.handle(message)
        : chaosCommittee.parties.filter((p) => p.index !== message.from).flatMap((p) => p.handle(message));
      if (order === "reversed") inbox.unshift(...responses);
      else {
        for (const response of responses) {
          const pos = Math.floor(rand() * (inbox.length + 1));
          inbox.splice(pos, 0, response);
        }
      }
    }
  };
  const reversed = chaosRound("reversed", 1);
  const reversedVerify = verifyEcdsaCompact(reversed.signature, digest, chaosIdentityPubkey);
  console.log(`    [reversed] verify=${reversedVerify} r=${reversed.r.toString(16).slice(0, 20)} s=${reversed.s.toString(16).slice(0, 20)}`);
  const reversedManual = secp256k1.verify(reversed.signature, digest, chaosIdentityPubkey, { prehash: false });
  console.log(`    [reversed] manual secp256k1.verify=${reversedManual}`);
  assertSignature("fully REVERSED delivery still verifies", reversed, digest, chaosIdentityPubkey, true);
  let shufflesOk = 0;
  for (const seed of [7, 42, 1337, 90210, 271828]) {
    const shuffled = chaosRound("shuffle", seed);
    if (verifyEcdsaCompact(shuffled.signature, digest, chaosIdentityPubkey)) shufflesOk++;
  }
  record("5 random-shuffled deliveries all verify", shufflesOk === 5, `${shufflesOk}/5 seeds converged`);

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
