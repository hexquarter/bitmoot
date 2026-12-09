import { sha256 } from "@noble/hashes/sha2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { mod } from "@noble/curves/abstract/modular";
import { secp256k1 } from "@noble/curves/secp256k1";
import { CURVE_N, scalarFromBytes, scalarToBytes } from "./shamir.ts";

/**
 * Spark's EXACT FROST user position — reverse-engineered from source and
 * validated byte-for-byte against the shipped WASM oracle.
 *
 * This is what makes the committee's threshold emulation wire-compatible:
 * the committee produces the SAME user partial the single-party SDK would,
 * from shares, with no leaf secret ever assembled.
 *
 * Sources of truth:
 *  - spark-proto/signer/spark-frost (the Rust bridge + signing.rs), and
 *  - lightsparkdev/frost @ 997427e (frost-core, frost-secp256k1-tr).
 *
 * The Spark leaf-key model (from the operator source):
 *   leaf_VK = owner_share + operator_group_share   (a running sum)
 *   the owner's FROST share IS the full leaf key; the user signs in a
 *   singleton group (λ_u = 1) with identifier = Identifier::derive("user").
 *   A re-key tweaks the operator keyshare by the difference of the old and
 *   new owner shares, keeping leaf_VK constant for the leaf's lifetime.
 *
 * The user partial (single-user scheme, role=User):
 *   z_u = d' + ρ_u·e' + s·c        (λ_u = 1)
 * where
 *   s   = even-Y chain: s₁ = ±x (negated iff the UNTWEAKED group key has odd
 *         y), then s_final = ±s₁ (negated again iff the TWEAKED key has odd
 *         y). The tweak term deliberately rides with the statechain group,
 *         not the user's share.
 *   ρ_i = H1(VK_used ‖ H4(msg) ‖ H5(commitment_list) ‖ id_i) for EVERY
 *         participant (operators + user), with VK_used = even-Y form of the
 *         tweaked group key; commitment_list = concat over participants
 *         sorted by identifier, of id(32B BE) ‖ D(33B) ‖ E(33B).
 *   R   = Σ (D_i + ρ_i·E_i); the nonces are negated (d' = -d, e' = -e) iff R
 *         has odd y.
 *   c   = H2(x(R) ‖ x(VK_used) ‖ msg) — BIP-340 challenge over X coordinates.
 *
 * Hash suite (FROST-secp256k1-SHA256-TR-v1):
 *   H1   = hash_to_scalar(["FROST-secp256k1-SHA256-TR-v1", "rho"], m) — RFC
 *          9380 hash_to_field, expand_message_xmd/SHA-256, L = 48.
 *   H2   = tagged_hash("BIP0340/challenge", preimage), taken mod n.
 *   H4   = SHA256(CTX ‖ "msg" ‖ m);  H5 = SHA256(CTX ‖ "com" ‖ m).
 *   HID  = hash_to_scalar([CTX, "id"], s) — the identifier derivation.
 */

const CTX = "FROST-secp256k1-SHA256-TR-v1";
/** RFC 9380 hash_to_field octet length for secp256k1 scalars. */
const L = 48;

function taggedHash(tag: string, ...parts: Uint8Array[]): Uint8Array {
  const tagHash = sha256(new TextEncoder().encode(tag));
  return sha256(concat(tagHash, tagHash, ...parts));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * RFC 9380 expand_message_xmd — but matching the **elliptic-curve 0.13**
 * crate's `hash2field` implementation that the shipped WASM actually runs:
 *
 *  - `b_0 = H(Z_pad ‖ msg ‖ I2OSP(len,2) ‖ 0x00 ‖ DST ‖ I2OSP(len(DST),1))`
 *  - `b_1 = H(b_0 ‖ 0x01 ‖ DST ‖ len(DST))` — the crate hashes b_0 directly
 *    here (no XOR; a deviation from the RFC) — and the OKM **starts at b_1**,
 *    skipping b_0 entirely (the expander is initialized at index 1).
 *  - `b_i = H(strxor(b_0, b_{i-1}) ‖ I2OSP(i,1) ‖ DST ‖ len(DST))`.
 */
export function expandMessageXmd(msg: Uint8Array, dst: Uint8Array, lenInBytes: number): Uint8Array {
  const bInBytes = 32; // SHA-256 output size
  const ell = Math.ceil(lenInBytes / bInBytes);
  const dstLenByte = new Uint8Array([dst.length]);
  const libStr = new Uint8Array(2);
  new DataView(libStr.buffer).setUint16(0, lenInBytes, false);
  const zPad = new Uint8Array(64); // SHA-256 block size of zeros

  const b0 = sha256(concat(zPad, msg, libStr, new Uint8Array([0]), dst, dstLenByte));

  const blocks: Uint8Array[] = [];
  // b_1 = H(b_0 ‖ 0x01 ‖ DST ‖ len(DST)) — no XOR (crate behavior).
  blocks.push(sha256(concat(b0, new Uint8Array([1]), dst, dstLenByte)));
  for (let i = 2; i <= ell; i++) {
    // strxor(b_0, b_{i-1})
    const xored = new Uint8Array(b0.length);
    for (let j = 0; j < b0.length; j++) xored[j] = b0[j] ^ blocks[i - 2][j];
    blocks.push(sha256(concat(xored, new Uint8Array([i]), dst, dstLenByte)));
  }
  const uniform = concat(...blocks).slice(0, lenInBytes);
  return uniform;
}

/** hash_to_scalar: hash_to_field(count=1) reduced mod the group order.
 *
 * NOTE: `hash_to_field` uses `T::Length` = 48 for the k256 Scalar (see
 * `impl FromOkm for Scalar` in k256's hash2curve), and `from_okm` is the
 * plain OS2IP of the 48-byte OKM reduced mod n. */
export function hashToScalar(domain: string[], msg: Uint8Array): bigint {
  const dst = concat(...domain.map((d) => new TextEncoder().encode(d)));
  const uniform = expandMessageXmd(msg, dst, L);
  let v = 0n;
  for (const byte of uniform) v = (v << 8n) | BigInt(byte);
  return mod(v, CURVE_N);
}

/** FROST H1: the per-participant binding factor hash. */
export function frostH1(m: Uint8Array): bigint {
  return hashToScalar([CTX, "rho"], m);
}

/** FROST H4: the fixed-length message hash for binding-factor preimages. */
export function frostH4(m: Uint8Array): Uint8Array {
  return sha256(concat(new TextEncoder().encode(CTX), new TextEncoder().encode("msg"), m));
}

/** FROST H5: the fixed-length commitment-list hash. */
export function frostH5(m: Uint8Array): Uint8Array {
  return sha256(concat(new TextEncoder().encode(CTX), new TextEncoder().encode("com"), m));
}

/** FROST H2/H3 family identifier derivation (HID): Identifier::derive. */
export function deriveIdentifier(s: string): bigint {
  return hashToScalar([CTX, "id"], new TextEncoder().encode(s));
}

/** The Spark USER participant identifier: Identifier::derive("user"). */
export function sparkUserIdentifier(): bigint {
  return deriveIdentifier("user");
}

/**
 * The ciphersuite's TapTweak scalar for a group key: tagged_hash("TapTweak",
 * xOnly(VK)), taken mod n (hasher_to_scalar).
 */
export function tapTweakScalar(vk: Uint8Array): bigint {
  return scalarFromBytes(taggedHash("TapTweak", vk.slice(1, 33)));
}

function point(bytes: Uint8Array) {
  return secp256k1.ProjectivePoint.fromHex(bytesToHex(bytes));
}

/**
 * The PUBLIC side of the user position: ρ_u, the BIP-340 challenge, and the
 * aggregate-nonce parity — everything computable WITHOUT any secret. This is
 * what the committee distributes to its members so each can compute their
 * partial piece (see committee-frost.ts).
 */
export function computeSparkUserPartialPublic(params: {
  verifyingKey: Uint8Array;
  message: Uint8Array;
  statechainCommitments: Record<string, { hiding: Uint8Array; binding: Uint8Array }>;
  selfCommitment: { hiding: Uint8Array; binding: Uint8Array };
  adaptorPubKey?: Uint8Array;
}): SparkFrostPublicParams {
  const { verifyingKey, message, statechainCommitments, selfCommitment, adaptorPubKey } = params;

  // ── key material: the role=User even-Y / tweak chain ──
  const vk = point(verifyingKey);
  const untweakedOdd = vk.toRawBytes(true)[0] === 3;
  const vk1 = untweakedOdd ? vk.negate() : vk;
  const t = tapTweakScalar(verifyingKey);
  const vkTweaked = vk1.add(secp256k1.ProjectivePoint.BASE.multiply(t));
  const tweakedOdd = vkTweaked.toRawBytes(true)[0] === 3;
  const vkUsed = tweakedOdd ? vkTweaked.negate() : vkTweaked;
  const vkUsedBytes = vkUsed.toRawBytes(true);

  // ── the participant commitment set: operators + the user ──
  const idUser = sparkUserIdentifier();
  type Entry = { id: bigint; idBytes: Uint8Array; hiding: Uint8Array; binding: Uint8Array };
  const entries: Entry[] = Object.entries(statechainCommitments).map(([hexId, commitment]) => {
    let id = 0n;
    for (const byte of hexToBytes(hexId)) id = (id << 8n) | BigInt(byte);
    return {
      id,
      idBytes: hexToBytes(hexId),
      hiding: commitment.hiding,
      binding: commitment.binding,
    };
  });
  entries.push({
    id: idUser,
    idBytes: scalarToBytes(idUser),
    hiding: selfCommitment.hiding,
    binding: selfCommitment.binding,
  });
  // BTreeMap<Identifier> ordering: ascending numeric scalar.
  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // ── binding factors for EVERY participant ──
  const commitmentList: Uint8Array[] = [];
  const rhos = new Map<bigint, bigint>();
  const h4 = frostH4(message);
  for (const entry of entries) {
    commitmentList.push(entry.idBytes, entry.hiding, entry.binding);
  }
  const h5 = frostH5(concat(...commitmentList));
  for (const entry of entries) {
    const preimage = concat(vkUsedBytes, h4, h5, entry.idBytes);
    rhos.set(entry.id, frostH1(preimage));
  }

  // ── the group commitment R = Σ (D_i + ρ_i·E_i) (+ adaptor, if any) ──
  let R = secp256k1.ProjectivePoint.ZERO;
  for (const entry of entries) {
    const rho = rhos.get(entry.id)!;
    R = R
      .add(point(entry.hiding))
      .add(point(entry.binding).multiply(rho));
  }
  if (adaptorPubKey) R = R.add(point(adaptorPubKey));
  const rBytes = R.toRawBytes(true);

  // ── the challenge: BIP-340 over X coordinates ──
  const c = scalarFromBytes(
    taggedHash("BIP0340/challenge", rBytes.slice(1, 33), vkUsedBytes.slice(1, 33), message),
  );

  const rhosHex = new Map<string, bigint>();
  for (const entry of entries) rhosHex.set(bytesToHex(entry.idBytes), rhos.get(entry.id)!);
  return {
    vkUsed: vkUsedBytes,
    rhoU: rhos.get(idUser)!,
    c,
    rParityOdd: rBytes[0] === 3,
    idUser: idUser,
    rhos: rhosHex,
  };
}

export interface SparkFrostPublicParams {
  /** The even-Y form of the tweaked group verifying key (33B). */
  vkUsed: Uint8Array;
  /** The user position's binding factor. */
  rhoU: bigint;
  /** The BIP-340 challenge over x(R) ‖ x(VK_used) ‖ msg. */
  c: bigint;
  /** True when the aggregate nonce R has odd y (nonces must be negated). */
  rParityOdd: boolean;
  /** The user participant identifier (Identifier::derive("user")). */
  idUser: bigint;
  /** EVERY participant's binding factor, keyed by identifier hex — the R
   *  commitment is rebuildable from these + the nonce commitments. */
  rhos: Map<string, bigint>;
}

/**
 * Computes the Spark user position's partial signature, byte-identical to
 * the single-party SDK's `signFrostShare`.
 *
 * `statechainCommitments` maps operator identifier hex → {hiding, binding}
 * (33-byte compressed commitments, exactly what the FrostJob carries). The
 * leaf secret `x` is the user's FROST share (their leaf-key share). Returns
 * the 32-byte partial.
 */
export function computeSparkUserPartial(params: {
  x: Uint8Array;
  verifyingKey: Uint8Array;
  message: Uint8Array;
  statechainCommitments: Record<string, { hiding: Uint8Array; binding: Uint8Array }>;
  selfCommitment: { hiding: Uint8Array; binding: Uint8Array };
  nonces: { d: Uint8Array; e: Uint8Array };
  adaptorPubKey?: Uint8Array;
}): Uint8Array {
  const { nonces } = params;
  const publicParams = computeSparkUserPartialPublic(params);

  // ── nonce negation iff R has odd y ──
  const odd = publicParams.rParityOdd;
  const d = odd ? mod(-scalarFromBytes(nonces.d), CURVE_N) : scalarFromBytes(nonces.d);
  const e = odd ? mod(-scalarFromBytes(nonces.e), CURVE_N) : scalarFromBytes(nonces.e);

  // ── z_u = d' + ρ_u·e' + λ_u(=1)·s·c ──
  const z = mod(d + publicParams.rhoU * e + scalarFromBytes(evenYAdjustedShare(params)) * publicParams.c, CURVE_N);
  return scalarToBytes(z);
}

/** The role=User even-Y / tweak chain applied to the raw leaf secret. */
function evenYAdjustedShare(params: {
  x: Uint8Array;
  verifyingKey: Uint8Array;
}): Uint8Array {
  const vk = point(params.verifyingKey);
  const untweakedOdd = vk.toRawBytes(true)[0] === 3;
  const s1 = untweakedOdd ? mod(-scalarFromBytes(params.x), CURVE_N) : scalarFromBytes(params.x);
  const vk1 = untweakedOdd ? vk.negate() : vk;
  const vkTweaked = vk1.add(secp256k1.ProjectivePoint.BASE.multiply(tapTweakScalar(params.verifyingKey)));
  const tweakedOdd = vkTweaked.toRawBytes(true)[0] === 3;
  return tweakedOdd ? scalarToBytes(mod(-s1, CURVE_N)) : scalarToBytes(s1);
}

/**
 * The ECIES-from-shared-point adapter for the claims chain's final member:
 * Spark's ECIES (`ecies` 0.2.x) with the shared point already in hand.
 *
 * Wire format: ephemeral_pk (65B uncompressed) ‖ nonce (16B) ‖ tag (16B) ‖
 * ciphertext. KDF: HKDF-SHA256, salt none, info empty, over
 *   ikm = ephemeral_pk(65B) ‖ 0x04 ‖ S_x ‖ S_y   (130 bytes)
 * where S is the ECDH shared point this member accumulated in the chain.
 */
export async function decryptFromSharedPoint(sharedPoint: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array> {
  if (ciphertext.length < 97) throw new Error("Ciphertext shorter than the ECIES overhead");
  const ephemeralPk = ciphertext.slice(0, 65);
  if (ephemeralPk[0] !== 4) throw new Error("ECIES ephemeral key must be uncompressed");
  // The shared point may arrive compressed (the chain accumulator); the KDF
  // needs the uncompressed 65-byte encoding.
  const uncompressed =
    sharedPoint.length === 65
      ? sharedPoint
      : secp256k1.ProjectivePoint.fromHex(bytesToHex(sharedPoint)).toRawBytes(false);
  if (uncompressed.length !== 65 || uncompressed[0] !== 4) {
    throw new Error("Shared point must encode as an uncompressed SEC1 point");
  }
  const ikm = concat(ephemeralPk, uncompressed);
  const key = hkdf(sha256, ikm, new Uint8Array(0), new Uint8Array(0), 32);
  return await aesGcm(key, ciphertext.slice(65, 81), ciphertext.slice(81, 97), ciphertext.slice(97));
}

async function aesGcm(key: Uint8Array, nonce: Uint8Array, tag: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey("raw", key as BufferSource, "AES-GCM", false, ["decrypt"]);
  const combined = concat(data, tag) as BufferSource;
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: nonce as BufferSource },
    cryptoKey,
    combined,
  );
  return new Uint8Array(plaintext);
}

function hexToBytes(hexStr: string): Uint8Array {
  const out = new Uint8Array(hexStr.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hexStr.slice(i * 2, i * 2 + 2), 16);
  return out;
}
