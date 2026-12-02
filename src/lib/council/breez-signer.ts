import { secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";

/**
 * The Breez-layer signer for a council session (LNURL-auth, sync, ECIES,
 * message signing). It derives children of the wallet's identity tree from
 * the session's in-memory identity secret plus the PUBLIC chain code
 * published in the CouncilConfig — no seed exists on the device.
 *
 * The Spark-side committee signer (fund movements) runs alongside; the two
 * share the same identity key, so the wallet's Spark address is unchanged.
 */

const HARDENED = 0x80000000;

interface PathSegment {
  index: number;
  hardened: boolean;
}

function parsePath(path: string): PathSegment[] {
  return path
    .split("/")
    .filter((p) => p && p !== "m")
    .map((p) => ({
      index: parseInt(p.replace(/'/g, ""), 10),
      hardened: p.endsWith("'") || p.endsWith("h"),
    }));
}
void 0;

/**
 * BIP-32 CKDpriv from a parent (key, chainCode). Hardened children hash the
 * parent secret; non-hardened hash the parent public key. Matches the
 * derivation the default signers perform over the identity tree.
 */
function deriveChild(
  key: Uint8Array,
  chainCode: Uint8Array,
  segment: PathSegment,
): { key: Uint8Array; chainCode: Uint8Array } {
  let data: Uint8Array;
  if (segment.hardened) {
    data = new Uint8Array(1 + 32 + 4);
    data[0] = 0;
    data.set(key, 1);
  } else {
    const pub = secp256k1.getPublicKey(key, true);
    data = new Uint8Array(33 + 4);
    data.set(pub, 0);
  }
  new DataView(data.buffer).setUint32(data.length - 4, segment.index + (segment.hardened ? HARDENED : 0), false);
  const I = hmac(sha256, chainCode, data);
  const tweak = scalarFromBytesBe(I.slice(0, 32));
  const child = modN(scalarFromBytesBe(key) + tweak);
  return { key: scalarToBytesBe(child), chainCode: I.slice(32, 64) };
}

function scalarFromBytesBe(bytes: Uint8Array): bigint {
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  return v;
}

const CURVE_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

function modN(v: bigint): bigint {
  const n = CURVE_N;
  return ((v % n) + n) % n;
}

function scalarToBytesBe(v: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let x = v;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

/** Derives the (key, chainCode) pair at a BIP32 path under the identity root. */
export function deriveIdentityPath(
  identitySecret: Uint8Array,
  identityChainCode: Uint8Array,
  path: string,
): { key: Uint8Array; chainCode: Uint8Array } {
  let current = { key: identitySecret, chainCode: identityChainCode };
  for (const segment of parsePath(path)) {
    current = deriveChild(current.key, current.chainCode, segment);
  }
  return current;
}

export interface CouncilBreezSignerOptions {
  identitySecret: Uint8Array;
  identityChainCode: Uint8Array;
  /** Relay-scoped signer shims (the session's Nostr signer is unused here). */
}

/**
 * Implements the ExternalBreezSigner surface against the session's identity
 * material. All byte arrays follow the Breez bridge conventions
 * (`{bytes: number[]}` wrappers where the interface says so).
 */
export function createCouncilBreezSigner(options: CouncilBreezSignerOptions) {
  const { identitySecret, identityChainCode } = options;

  const derive = (path: string): Uint8Array => deriveIdentityPath(identitySecret, identityChainCode, path).key;

  const ecdsaCompact = (message: Uint8Array, path: string): Uint8Array => {
    const digest = sha256(message);
    return secp256k1.sign(digest, derive(path), { prehash: false }).toCompactRawBytes();
  };

  const ecdsaRecoverable = (message: Uint8Array, path: string): number[] => {
    const digest = sha256(message);
    const sig = secp256k1.sign(digest, derive(path), { prehash: false });
    return Array.from(new Uint8Array([31 + sig.recovery, ...sig.toCompactRawBytes()]));
  };

  return {
    derivePublicKey: (path: string) =>
      Promise.resolve({ bytes: Array.from(secp256k1.getPublicKey(derive(path), true)) }),
    signEcdsa: (message: { bytes: number[] }, path: string) =>
      Promise.resolve({ bytes: Array.from(ecdsaCompact(new Uint8Array(message.bytes), path)) }),
    signEcdsaRecoverable: (message: { bytes: number[] }, path: string) =>
      Promise.resolve({ bytes: ecdsaRecoverable(new Uint8Array(message.bytes), path) }),
    encryptEcies: (message: Uint8Array, path: string) => {
      void message;
      void path;
      // Real-time sync is disabled for council sessions (the sync payloads
      // need local ECIES under the seed tree; the app polls syncWallet).
      return Promise.reject(new Error("ECIES is not available on council sessions"));
    },
    decryptEcies: (message: Uint8Array, path: string) => {
      void message;
      void path;
      return Promise.reject(new Error("ECIES is not available on council sessions"));
    },
    signHashSchnorr: (hash: Uint8Array, path: string) => {
      void hash;
      void path;
      // Only used by LNURL flows the council wallet does not serve yet.
      return Promise.reject(new Error("Schnorr signing is not available on council sessions"));
    },
    hmacSha256: (message: Uint8Array, path: string) =>
      Promise.resolve({ bytes: Array.from(hmac(sha256, derive(path), message)) }),
  } satisfies Record<string, (...args: never[]) => unknown>;
}


