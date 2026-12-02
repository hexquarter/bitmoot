import { HDKey } from "@scure/bip32";
import { sha256 } from "@noble/hashes/sha2.js";
import { secp256k1 } from "@noble/curves/secp256k1";

/**
 * Council wallet key handling.
 *
 * The wallet seed is never held whole by any member. It is XOR-shared: the
 * seed is the XOR of every member's share, so any single share (or any
 * proper subset) reveals nothing, and reconstructing requires every share.
 *
 * Spark's own key derivation is then reproduced exactly (see the Rust
 * `signing_path` / `static_deposit_path` in breez/spark-sdk): every key the
 * wallet uses derives from the account master `m/8797555'/{account}'` by
 * BIP32, with the leaf signing key under `1'/{H(leafId)}'` and static
 * deposits under `3'/{index}'`.
 */

/** Hardened purpose path shared by every key in the account. */
export const SPARK_PURPOSE = 8797555;

export interface CouncilNetworkConfig {
  /** "regtest" | "mainnet" — same strings the Breez SDK uses. */
  network: string;
  /** Regtest defaults to account 0, mainnet to 1 (Spark's per-network default). */
  accountNumber: number;
}

export function councilAccountNumber(network: string): number {
  return network === "mainnet" ? 1 : 0;
}

/** XOR-share `secret` into `n` shares; the XOR of all shares is the secret. */
export function xorSplit(secret: Uint8Array, n: number): Uint8Array[] {
  if (n < 2) throw new Error("A seed needs at least two shares");
  const shares: Uint8Array[] = [];
  for (let i = 0; i < n - 1; i++) {
    shares.push(crypto.getRandomValues(new Uint8Array(secret.length)));
  }
  const last = new Uint8Array(secret.length);
  for (let i = 0; i < secret.length; i++) {
    let x = secret[i];
    for (const share of shares) x ^= share[i];
    last[i] = x;
  }
  shares.push(last);
  return shares;
}

/** Combines XOR shares back into the secret. Returns null for a short set. */
export function xorCombine(shares: Uint8Array[]): Uint8Array | null {
  if (!shares.length) return null;
  const length = shares[0].length;
  if (shares.some((s) => s.length !== length)) return null;
  const out = new Uint8Array(length);
  for (const share of shares) {
    for (let i = 0; i < length; i++) out[i] ^= share[i];
  }
  return out;
}

/** The BIP32 path fragment under the account master for a child purpose + index. */
function childPath(purpose: number, index?: number): string {
  const hardened = (v: number) => `${v}'`;
  return index === undefined
    ? hardened(purpose)
    : `${hardened(purpose)}/${hardened(index)}`;
}

/**
 * The hardened child index Spark derives a leaf signing key at: sha256 of the
 * leaf id string, first 4 bytes big-endian, mod 2^31 (Rust `signing_path`).
 */
export function signingChildIndex(leafId: string): number {
  const hash = sha256(new TextEncoder().encode(leafId));
  const view = new DataView(hash.buffer, hash.byteOffset, hash.byteLength);
  return view.getUint32(0, false) % 0x80000000;
}

/**
 * Derives a secret key from the wallet seed at one of the account's fixed
 * purposes: 0' identity, 1' leaf signing, 2' deposit, 3' static deposit.
 * The seed is provided transiently by the caller (quorum-reconstructed).
 */
export function deriveAccountSecret(
  seed: Uint8Array,
  config: CouncilNetworkConfig,
  purpose: 0 | 1 | 2 | 3,
  index?: number,
): Uint8Array {
  const hd = HDKey.fromMasterSeed(seed);
  const path = `m/${SPARK_PURPOSE}'/${config.accountNumber}'/${childPath(purpose, index)}`;
  const child = hd.derive(path);
  if (!child.privateKey) throw new Error(`Derivation failed at ${path}`);
  return child.privateKey;
}

/** Public key (33-byte compressed) for a derived account secret. */
export function pubkeyOf(secret: Uint8Array): Uint8Array {
  return secp256k1.getPublicKey(secret, true);
}

/**
 * BIP-341 taproot tweak of a secret key (BIP86 style, no merkle root), as
 * used by `signLeafRefundSpend` and the refund key-path spends.
 */
export function taprootTweakSecret(secret: Uint8Array): Uint8Array {
  const xOnly = pubkeyOf(secret).slice(1, 33);
  // taggedHash("TapTweak", xOnly(P) || merkleRoot); BIP86 = empty merkle root
  const tagged = taggedHash("TapTweak", xOnly);
  const tweaked = bytesToScalar(secret) + bytesToScalar(tagged);
  return scalarToBytes(tweaked);
}

import { mod } from "@noble/curves/abstract/modular";
import { bytesToNumberBE, numberToBytesBE } from "@noble/curves/utils";

export function bytesToScalar(bytes: Uint8Array): bigint {
  return mod(bytesToNumberBE(bytes), secp256k1.CURVE.n);
}

export function scalarToBytes(value: bigint): Uint8Array {
  return numberToBytesBE(mod(value, secp256k1.CURVE.n), 32);
}

/** (a + b) mod n, taking canonical 32-byte inputs and output. */
export function addScalars(a: Uint8Array, b: Uint8Array): Uint8Array {
  return scalarToBytes(bytesToScalar(a) + bytesToScalar(b));
}

/** (a - b) mod n. */
export function subScalars(a: Uint8Array, b: Uint8Array): Uint8Array {
  return scalarToBytes(bytesToScalar(a) - bytesToScalar(b));
}

/** BIP-340 tagged hash helper over the raw tag name. */
function taggedHash(tag: string, ...messages: Uint8Array[]): Uint8Array {
  const tagHash = sha256(new TextEncoder().encode(tag));
  return sha256(concat(tagHash, tagHash, ...messages));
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

export { concat };
