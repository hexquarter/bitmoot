/**
 * Council v2 Phase 2 + Phase 1b validation: DKG genesis and the committee's
 * emulation of the Spark user FROST position.
 *
 * DKG (dkg.ts): no seed exists, ever — every member contributes randomness
 * per purpose key, everyone verifies everyone's deliveries, the wallet comes
 * into existence as M members' shares.
 *
 * Committee-FROST (committee-frost.ts): the committee emulates the Spark
 * "user" position (index 0, share = full leaf secret) with threshold-generated
 * nonces and piece-wise partials — no member, coordinator included, ever
 * knows the leaf secret or the nonce scalars.
 *
 * Self-contained: `node --experimental-strip-types --no-warnings scripts/council-dkg-frost.ts`
 */
import { schnorr, secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2.js";
import { mod } from "@noble/curves/abstract/modular";
import {
  CURVE_N,
  lagrangeCoefficients,
  scalarFromBytes,
  scalarToBytes,
  type CouncilNetworkConfig,
} from "../src/lib/council/shamir.ts";
import {
  publicChildTweak,
  scalarParticipantPubkey,
  splitScalarWithCommitments,
  verifyScalarShare,
  type ScalarShare,
} from "../src/lib/council/threshold-derive.ts";
import {
  assembleDkgMemberShare,
  createDkgContribution,
  dkgChainCode,
  dkgPurposeMaterial,
  DKG_PURPOSES,
  type DkgContribution,
} from "../src/lib/council/dkg.ts";
import {
  aggregateUserNonceCommitment,
  aggregateUserPartial,
  frostBindingFactor,
  frostChallenge,
  frostAggregateNonce,
  taprootTweakedShare,
  userLagrangeWeight,
  userNoncePiece,
  userPartialPiece,
  type UserPartialContext,
} from "../src/lib/council/committee-frost.ts";
import {
  createCouncilWalletDkg,
  InProcessCouncilTransport,
} from "../src/lib/council/committee.ts";
import {
  adjustShareForEvenY,
  identityNonces,
  identityPartial,
  identitySchnorrRound,
  type IdentityRoundTransport,
  type SchnorrCommitment,
  type SchnorrPartial,
} from "../src/lib/council/threshold-schnorr.ts";

const results: { name: string; ok: boolean; note?: string }[] = [];
function record(name: string, ok: boolean, note?: string): void {
  results.push({ name, ok, note });
  console.log(`${ok ? "✓" : "✗"} ${name}${note ? ` — ${note}` : ""}`);
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hexStr: string): Uint8Array {
  const out = new Uint8Array(hexStr.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hexStr.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function negate(point: Uint8Array): Uint8Array {
  return secp256k1.ProjectivePoint.fromHex(hex(point)).negate().toRawBytes(true);
}

const M = 3;
const NPUBS = Array.from({ length: 5 }, (_, i) => `npub${i + 1}`);
const INDICES = NPUBS.map((_, i) => i + 1);
const CONFIG: CouncilNetworkConfig = { network: "regtest", accountNumber: 0 };

/** Generic in-test transport: members hold ScalarShares of the group key. */
class ScalarRoundTransport implements IdentityRoundTransport {
  private nonces = new Map<number, { d: Uint8Array; e: Uint8Array }>();
  private shares: ScalarShare[];
  private participantKeys: Map<number, Uint8Array>;
  private groupKey: Uint8Array;

  constructor(shares: ScalarShare[], participantKeys: Map<number, Uint8Array>, groupKey: Uint8Array) {
    this.shares = shares;
    this.participantKeys = participantKeys;
    this.groupKey = groupKey;
  }
  async collectIdentityCommitments(
    _context: { op: string; detail?: string },
    need: number,
  ): Promise<{ commitments: SchnorrCommitment[]; commitRequestId: string }> {
    const commitments = [];
    for (const share of this.shares) {
      if (commitments.length >= need) break;
      if (!this.participantKeys.has(share.index)) continue;
      const nonces = identityNonces();
      commitments.push({ index: share.index, hiding: nonces.commitment.hiding, binding: nonces.commitment.binding });
      this.nonces.set(share.index, nonces);
    }
    if (commitments.length < need) throw new Error("not enough commitments");
    return { commitments, commitRequestId: "scalar-round" };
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
      const share = this.shares.find((s) => s.index === commitment.index)!;
      const adjusted = adjustShareForEvenY(share.v, this.groupKey);
      partials.push(identityPartial(adjusted, commitment.index, this.nonces.get(commitment.index)!, commitments, this.groupKey, message));
    }
    return partials;
  }
}

// ═══ A. DKG genesis ══════════════════════════════════════════════════════════

const contributions: DkgContribution[] = INDICES.map((index) =>
  createDkgContribution(index, INDICES, M),
);

// Omniscient reference: the harness sums every contributor's secret piece.
// In production NO ONE can do this — it is the check that the DKG'd key
// equals the sum of the contributions. Each contributor's own secret is
// recovered from any M of their own deliveries (their polynomial's constant).
const omniscientSecrets = new Map<number, bigint>();
for (const purpose of DKG_PURPOSES) {
  let sum = 0n;
  for (const contribution of contributions) {
    const pkg = contribution.purposes[purpose];
    const own = INDICES.slice(0, M).map((index) => ({ index, v: pkg.deliveries.get(index)! }));
    const lambdas = lagrangeCoefficients(0n, own.map((s) => BigInt(s.index)));
    let secret = 0n;
    own.forEach((s, i) => {
      secret = mod(secret + scalarFromBytes(s.v) * lambdas[i], CURVE_N);
    });
    sum = mod(sum + secret, CURVE_N);
  }
  omniscientSecrets.set(purpose, sum);
}

// ─── 1. every member's assembled share verifies, for every purpose ──────────

{
  let allOk = true;
  for (const purpose of DKG_PURPOSES) {
    const material = dkgPurposeMaterial(purpose, contributions);
    for (const index of INDICES) {
      const { share } = assembleDkgMemberShare(purpose, index, contributions);
      allOk = allOk && verifyScalarShare(share, material.commitments);
    }
  }
  record("1. all assembled member shares verify against summed commitments", allOk);
}

// ─── 2. any M-subset reconstructs exactly the sum of contributions ──────────

{
  let allOk = true;
  for (const purpose of DKG_PURPOSES) {
    const reconstruct = (memberIndices: number[]): bigint => {
      const shares = memberIndices.map((index) => assembleDkgMemberShare(purpose, index, contributions).share);
      const lambdas = lagrangeCoefficients(0n, shares.map((s) => BigInt(s.index)));
      return shares.reduce(
        (acc, s, i) => mod(acc + scalarFromBytes(s.v) * lambdas[i], CURVE_N),
        0n,
      );
    };
    allOk = allOk &&
      reconstruct([1, 2, 3]) === omniscientSecrets.get(purpose) &&
      reconstruct([1, 3, 5]) === omniscientSecrets.get(purpose);
  }
  record("2. any M-subset reconstructs the jointly-generated key", allOk);
}

// ─── 3. secrecy: no contributor knows the key; M-1 members don't either ─────

{
  let noDealer = true;
  for (const purpose of DKG_PURPOSES) {
    for (const contribution of contributions) {
      const pkg = contribution.purposes[purpose];
      const own = INDICES.slice(0, M).map((index) => ({ index, v: pkg.deliveries.get(index)! }));
      const lambdas = lagrangeCoefficients(0n, own.map((s) => BigInt(s.index)));
      let secret = 0n;
      own.forEach((s, i) => {
        secret = mod(secret + scalarFromBytes(s.v) * lambdas[i], CURVE_N);
      });
      noDealer = noDealer && secret !== omniscientSecrets.get(purpose);
    }
  }
  const shares = [1, 2].map((index) => assembleDkgMemberShare(1, index, contributions).share);
  const lambdas = lagrangeCoefficients(0n, shares.map((s) => BigInt(s.index)));
  const shortReconstruct = shares.reduce(
    (acc, s, i) => mod(acc + scalarFromBytes(s.v) * lambdas[i], CURVE_N),
    0n,
  );
  record(
    "3. no contributor holds the key; M-1 members cannot reconstruct it",
    noDealer && shortReconstruct !== omniscientSecrets.get(1),
  );
}

// ─── 4. chain codes: deterministic, purpose-distinct, ceremony-distinct ─────

{
  const deterministic = DKG_PURPOSES.every((purpose) =>
    hex(dkgChainCode(purpose, contributions)) === hex(dkgChainCode(purpose, contributions)));
  const distinct = new Set(DKG_PURPOSES.map((p) => hex(dkgChainCode(p, contributions)))).size === 5;
  const fresh = INDICES.map((index) => createDkgContribution(index, INDICES, M));
  const differs = DKG_PURPOSES.every((purpose) =>
    hex(dkgChainCode(purpose, contributions)) !== hex(dkgChainCode(purpose, fresh)));
  record("4. chain codes deterministic and ceremony-bound", deterministic && distinct && differs);
}

// ─── 5. committee integration: DKG wallet, local derivation, no seed ────────

{
  const wallet = createCouncilWalletDkg({ npubs: NPUBS, threshold: M, network: CONFIG.network });
  const transport = new InProcessCouncilTransport(wallet.members);
  const purposes = wallet.state.purposes!;
  const published = Object.keys(purposes).length === 5 &&
    Object.values(purposes).every((p) => p.commitments.length === M);
  const noSeedCommitments = wallet.state.commitments === undefined;
  const noSeedField = !("seed" in wallet) && !("keeper" in wallet);
  record(
    "5a. DKG wallet publishes purpose keys, no seed anywhere",
    published && noSeedCommitments && noSeedField,
  );

  // Omniscient reference for THIS wallet's own ceremony.
  let jointSecret = 0n;
  for (const contribution of wallet.contributions) {
    const pkg = contribution.purposes[1];
    const own = INDICES.slice(0, M).map((index) => ({ index, v: pkg.deliveries.get(index)! }));
    const lambdas = lagrangeCoefficients(0n, own.map((s) => BigInt(s.index)));
    let secret = 0n;
    own.forEach((s, i) => {
      secret = mod(secret + scalarFromBytes(s.v) * lambdas[i], CURVE_N);
    });
    jointSecret = mod(jointSecret + secret, CURVE_N);
  }

  // Local child derivation: byte-identity against the omniscient secret.
  const childIndex = 4242;
  const parent = {
    commitments: { c: purposes[1].commitments.map(hexToBytes) },
    pubkey: hexToBytes(purposes[1].pubkey),
    chainCode: hexToBytes(purposes[1].chainCode),
  };
  const children = wallet.members.slice(0, M).map((member) => member.derivePurposeChild(1, childIndex));
  const { tweak, effectiveIndex } = publicChildTweak(parent.pubkey, parent.chainCode, childIndex);
  const expected = scalarToBytes(mod(jointSecret + scalarFromBytes(tweak), CURVE_N));
  const childLambdas = lagrangeCoefficients(0n, children.map((c) => BigInt(c.share.index)));
  const childSecret = children.reduce(
    (acc, c, i) => mod(acc + scalarFromBytes(c.share.v) * childLambdas[i], CURVE_N),
    0n,
  );
  const localOk = hex(scalarToBytes(childSecret)) === hex(expected) && children[0].effectiveIndex === effectiveIndex;
  const noRound = transport.contexts().length === 0;
  record(
    "5b. DKG members derive children locally — matches the joint key, zero rounds",
    localOk && noRound,
    `keys=${localOk} rounds-fired=${transport.contexts().length}`,
  );

  const identityOk = wallet.identityPublicKey.toString() === hexToBytes(purposes[0].pubkey).toString();
  record("5c. wallet identity pubkey = DKG'd purpose-0 key", identityOk);
}

// ─── 6. threshold-Schnorr under a DKG'd key ─────────────────────────────────

{
  const wallet = createCouncilWalletDkg({ npubs: NPUBS, threshold: M, network: CONFIG.network });
  const children = wallet.members.map((member) => member.derivePurposeChild(0, 777));
  const groupKey = children[0].key.pubkey;
  const message = sha256(new TextEncoder().encode("dkg: usdb token transfer"));

  const participantKeys = new Map<number, Uint8Array>();
  for (const child of children) {
    const raw = scalarParticipantPubkey(children[0].key.commitments, child.share.index);
    participantKeys.set(child.share.index, groupKey[0] === 3 ? negate(raw) : raw);
  }
  const signature = await identitySchnorrRound(
    new ScalarRoundTransport(children.map((c) => c.share), participantKeys, groupKey),
    { op: "token_transfer", detail: "dkg-validation" },
    groupKey,
    participantKeys,
    message,
    M,
  );
  const valid = schnorr.verify(signature, message, groupKey.slice(1, 33));
  record("6. threshold-Schnorr signs under a DKG'd key (BIP-340 verifies)", valid);
}

// ═══ B. Committee-FROST: the committee as the Spark user position ═══════════

// Simulated Spark leaf-key composition: leaf secret x, poly f(t) = x + a·t
// (degree 1, threshold 2), user = index 0 holding f(0) = x, operators at
// indices 1..2 holding f(i). Signing set: user + 2 operators. The council
// members (M=3) hold Shamir shares of the same even-Y signing secret —
// these are the purpose-1 child shares the additive derivation produces.

{
  // The round retries with FRESH nonces whenever the aggregate R has odd y
  // (BIP-340 even-R rule) — the coordinator's job, mirrored from the
  // identity rounds' internal restart loop.
  for (let attempt = 0; attempt < 8; attempt++) {
    const x = scalarToBytes(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32))));
    let groupKey = secp256k1.getPublicKey(x, true);
    let xSign = x;
    if (groupKey[0] === 3) {
      xSign = scalarToBytes(mod(-scalarFromBytes(x), CURVE_N));
      groupKey = secp256k1.getPublicKey(xSign, true);
    }
    const aBig = scalarFromBytes(crypto.getRandomValues(new Uint8Array(32)));
    const f = (t: bigint): Uint8Array => scalarToBytes(mod(scalarFromBytes(xSign) + aBig * t, CURVE_N));

    const message = sha256(new TextEncoder().encode("council-frost: validation leaf spend"));
    const operatorIndices = [1, 2];
    const signingIndices = [0, ...operatorIndices];

    // Council members' shares of the signing secret (simulated child shares).
    const memberShares = splitScalarWithCommitments(xSign, M, INDICES).shares.slice(0, M);

    // Nonces: operators single-party; the USER's nonces are threshold-generated
    // (M pieces; the scalars never exist in one place).
    const opNonces = operatorIndices.map(() => userNoncePiece());
    const memberPieces = memberShares.map((share) => ({ index: share.index, ...userNoncePiece() }));
    const userCommitment = aggregateUserNonceCommitment(memberPieces);

    const participantCommitments = new Map<number, { hiding: Uint8Array; binding: Uint8Array }>();
    participantCommitments.set(0, userCommitment);
    operatorIndices.forEach((index, i) =>
      participantCommitments.set(index, { hiding: opNonces[i].hiding, binding: opNonces[i].binding }));

    const context: UserPartialContext = { signingIndices, participantCommitments, message, groupKey };

    // Even-R gate: restart with fresh nonces if the aggregate nonce is odd-y.
    if (frostAggregateNonce(context)[0] === 3) continue;

    // Member pieces: π_j = d_j + ρ_0·e_j + λ_0·c·λ'_j·w_j
    const pieces = memberPieces.map((piece, i) =>
      userPartialPiece({
        index: piece.index,
        share: memberShares[i].v, // group key is even-Y already
        ownNoncePiece: piece,
        context,
        memberIndices: memberPieces.map((p) => p.index),
      }));
    const userPartial = aggregateUserPartial(pieces);

    // Omniscient check: z_u equals what a single user with the SUM nonces and
    // the full secret would compute.
    const dU = memberPieces.reduce((acc, p) => mod(acc + scalarFromBytes(p.d), CURVE_N), 0n);
    const eU = memberPieces.reduce((acc, p) => mod(acc + scalarFromBytes(p.e), CURVE_N), 0n);
    const rho0 = frostBindingFactor(0, context);
    const c = frostChallenge(context);
    const lambda0 = userLagrangeWeight(context);
    const zURef = scalarToBytes(mod(
      dU + rho0 * eU + lambda0 * c * scalarFromBytes(xSign),
      CURVE_N,
    ));
    record(
      "7. committee pieces aggregate to the exact single-user partial",
      hex(userPartial) === hex(zURef),
    );

    // Mask check: what a SINGLE-party user leaks (x from z_u given d, e) is NOT
    // computable from the committee's z_u: z_u − λ_0·c·x ≠ 0 — the threshold
    // nonce sum stands between the coordinator and the secret.
    const mask = mod(
      scalarFromBytes(userPartial) - lambda0 * c % CURVE_N * scalarFromBytes(xSign),
      CURVE_N,
    );
    record("7b. z_u is nonce-masked (secret not directly extractable)", mask !== 0n);

    // Operator partials (single-party math, exactly what the WASM computes).
    const opPartials = operatorIndices.map((index, i) => {
      const rho = frostBindingFactor(index, context);
      const nonce = opNonces[i];
      const share = f(BigInt(index));
      const lambda = lagrangeCoefficients(0n, signingIndices.map((s) => BigInt(s)))[
        signingIndices.indexOf(index)
      ];
      return scalarToBytes(mod(
        scalarFromBytes(nonce.d) + rho * scalarFromBytes(nonce.e) + lambda * c * scalarFromBytes(share),
        CURVE_N,
      ));
    });

    // Aggregate: z = z_u + Σ z_op; R = Σ (D_i + ρ_i·E_i).
    const R = frostAggregateNonce(context);
    let z = scalarFromBytes(userPartial);
    for (const opPartial of opPartials) z = mod(z + scalarFromBytes(opPartial), CURVE_N);
    const signature = new Uint8Array(64);
    signature.set(R.slice(1, 33), 0);
    signature.set(scalarToBytes(z), 32);
    const valid = schnorr.verify(signature, message, groupKey.slice(1, 33));
    record("8. committee user + operator partials → valid BIP-340 leaf signature", valid);
    break;
  }
}

// ─── 9. taproot key-path spend under a shared leaf key ──────────────────────

{
  // Find leaf keys giving both parities of the tweaked pubkey.
  const cases: { x: bigint; pubkey: Uint8Array; parity: string }[] = [];
  const seen = new Set<string>();
  for (let attempt = 0; cases.length < 2 && attempt < 50; attempt++) {
    const x = scalarToBytes(scalarFromBytes(crypto.getRandomValues(new Uint8Array(32))));
    const pubkey = secp256k1.getPublicKey(x, true);
    const tweaked = taprootTweakedShare({ index: 1, v: x }, pubkey);
    const parity = tweaked.pubkey[0] === 2 ? "even" : "odd";
    if (!seen.has(parity)) {
      seen.add(parity);
      cases.push({ x: scalarFromBytes(x), pubkey, parity });
    }
  }

  let allVerify = true;
  const parities: string[] = [];
  for (const testCase of cases) {
    // Members hold shares of the leaf key with its ORIGINAL parity (exactly
    // what the additive derivation produces) — the public BIP-341 tweak
    // handles parity afterwards.
    const shares = splitScalarWithCommitments(scalarToBytes(testCase.x), M, INDICES).shares.slice(0, M);
    // Each member tweaks their OWN share with the public BIP-341 tweak —
    // the tweaked key is shared again, no assembly anywhere.
    const tweaked = shares.map((share) => taprootTweakedShare(share, testCase.pubkey));
    const tweakedGroupKey = tweaked[0].pubkey;
    const message = sha256(new TextEncoder().encode(`taproot spend ${testCase.parity}`));

    // Participant keys: the tweaked share points v'_i·G.
    const participantKeys = new Map<number, Uint8Array>();
    for (const t of tweaked) {
      const raw = secp256k1.getPublicKey(t.share.v, true);
      participantKeys.set(t.share.index, tweakedGroupKey[0] === 3 ? negate(raw) : raw);
    }
    const signature = await identitySchnorrRound(
      new ScalarRoundTransport(tweaked.map((t) => t.share), participantKeys, tweakedGroupKey),
      { op: "sign_leaf_refund", detail: testCase.parity },
      tweakedGroupKey,
      participantKeys,
      message,
      M,
    );
    const ok = schnorr.verify(signature, message, tweakedGroupKey.slice(1, 33));
    allVerify = allVerify && ok;
    parities.push(`${testCase.parity}:${ok ? "ok" : "FAIL"}`);
  }
  record("9. committee taproot key-path spend, both parities (BIP-340 verifies)", allVerify, parities.join(" "));
}

// ─── summary ────────────────────────────────────────────────────────────────

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.error("FAILED:", failed.map((f) => f.name).join(", "));
  process.exit(1);
}
