/**
 * Spark wire formats the committee signer must produce:
 *
 * - protobuf encoding of the per-operator key-tweak packages
 *   (`SendLeafKeyTweaks` / `ClaimLeafKeyTweaks` / `SecretShare`, field numbers
 *   from spark.proto), and
 * - BIP-340-style `TaggedHasher` (the Rust `crate::utils::tagged_hasher`).
 */

// ─── protobuf primitives ───────────────────────────────────────────────────

const WIRE_LEN = 2;

function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  // Values here stay below 2^31 (lengths, tags).
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v) byte |= 0x80;
    out.push(byte);
  } while (v);
  return out;
}

function encodeTag(field: number, wire: number): number[] {
  return encodeVarint((field << 3) | wire);
}

function encodeLengthDelimited(field: number, payload: Uint8Array): number[] {
  return [...encodeTag(field, WIRE_LEN), ...encodeVarint(payload.length), ...payload];
}

export function encodeString(field: number, value: string): number[] {
  return encodeLengthDelimited(field, new TextEncoder().encode(value));
}

export function encodeBytes(field: number, value: Uint8Array): number[] {
  return encodeLengthDelimited(field, value);
}

export function encodeMessage(field: number, message: number[]): number[] {
  return encodeLengthDelimited(field, new Uint8Array(message));
}

function encodeMapEntry(key: string, value: Uint8Array): number[] {
  // map<K, V> = repeated message { key = 1, value = 2 }
  return [
    ...encodeTag(1, WIRE_LEN), ...encodeVarint(new TextEncoder().encode(key).length),
    ...new TextEncoder().encode(key),
    ...encodeTag(2, WIRE_LEN), ...encodeVarint(value.length), ...value,
  ];
}

function encodeMap(field: number, map: Record<string, Uint8Array>): number[] {
  const out: number[] = [];
  for (const key of Object.keys(map).sort()) {
    // Prost map entries serialize in arbitrary order; sorted for determinism.
    out.push(...encodeLengthDelimited(field, new Uint8Array(encodeMapEntry(key, map[key]))));
  }
  return out;
}

// ─── spark.proto messages ──────────────────────────────────────────────────

export interface WireSecretShare {
  secretShare: Uint8Array;
  /** Compressed public keys: [0] pubkey(secret), [1..] polynomial coefficients. */
  proofs: Uint8Array[];
}

/**
 * message SecretShare { bytes secret_share = 1; repeated bytes proofs = 2; }
 */
export function encodeSecretShare(share: WireSecretShare): Uint8Array {
  const out: number[] = [];
  out.push(...encodeBytes(1, share.secretShare));
  for (const proof of share.proofs) out.push(...encodeBytes(2, proof));
  return new Uint8Array(out);
}

export interface WireSendLeafKeyTweak {
  leafId: string;
  secretShareTweak: WireSecretShare;
  /** operator identifier hex -> share public key */
  pubkeySharesTweak: Record<string, Uint8Array>;
  secretCipher: Uint8Array;
  signature: Uint8Array;
  refundSignature?: Uint8Array;
  directRefundSignature?: Uint8Array;
  directFromCpfpRefundSignature?: Uint8Array;
}

/**
 * message SendLeafKeyTweak {
 *   string leaf_id = 1; SecretShare secret_share_tweak = 2;
 *   map<string, bytes> pubkey_shares_tweak = 3; bytes secret_cipher = 4;
 *   oneof sig { bytes signature = 5; ... }
 *   bytes refund_signature = 6; bytes direct_refund_signature = 7;
 *   bytes direct_from_cpfp_refund_signature = 8;
 * }
 */
function encodeSendLeafKeyTweak(tweak: WireSendLeafKeyTweak): number[] {
  const out: number[] = [];
  out.push(...encodeString(1, tweak.leafId));
  out.push(...encodeMessage(2, [...encodeSecretShare(tweak.secretShareTweak)]));
  out.push(...encodeMap(3, tweak.pubkeySharesTweak));
  out.push(...encodeBytes(4, tweak.secretCipher));
  out.push(...encodeBytes(5, tweak.signature));
  out.push(...encodeBytes(6, tweak.refundSignature ?? new Uint8Array(0)));
  out.push(...encodeBytes(7, tweak.directRefundSignature ?? new Uint8Array(0)));
  out.push(...encodeBytes(8, tweak.directFromCpfpRefundSignature ?? new Uint8Array(0)));
  return out;
}

/** message SendLeafKeyTweaks { repeated SendLeafKeyTweak leaves_to_send = 1; } */
export function encodeSendLeafKeyTweaks(
  tweaks: WireSendLeafKeyTweak[],
): Uint8Array {
  const out: number[] = [];
  for (const tweak of tweaks) out.push(...encodeMessage(1, encodeSendLeafKeyTweak(tweak)));
  return new Uint8Array(out);
}

export interface WireClaimLeafKeyTweak {
  leafId: string;
  secretShareTweak: WireSecretShare;
  pubkeySharesTweak: Record<string, Uint8Array>;
}

/**
 * message ClaimLeafKeyTweak {
 *   string leaf_id = 1; SecretShare secret_share_tweak = 2;
 *   map<string, bytes> pubkey_shares_tweak = 3;
 * }
 */
function encodeClaimLeafKeyTweak(tweak: WireClaimLeafKeyTweak): number[] {
  const out: number[] = [];
  out.push(...encodeString(1, tweak.leafId));
  out.push(...encodeMessage(2, [...encodeSecretShare(tweak.secretShareTweak)]));
  out.push(...encodeMap(3, tweak.pubkeySharesTweak));
  return out;
}

/** message ClaimLeafKeyTweaks { repeated ClaimLeafKeyTweak leaves_to_receive = 1; } */
export function encodeClaimLeafKeyTweaks(
  tweaks: WireClaimLeafKeyTweak[],
): Uint8Array {
  const out: number[] = [];
  for (const tweak of tweaks) out.push(...encodeMessage(1, encodeClaimLeafKeyTweak(tweak)));
  return new Uint8Array(out);
}

// ─── TaggedHasher ──────────────────────────────────────────────────────────

import { sha256 } from "@noble/hashes/sha2.js";

/**
 * BIP-340 tagged hashing with 8-byte big-endian length-prefixed values, ported
 * from the Rust `TaggedHasher` so the transfer signing payload hashes
 * identically to what the operators verify.
 */
export class TaggedHasher {
  private tagHash: Uint8Array;
  private values: number[] = [];

  constructor(tag: string[]) {
    const engine = new Sha256Engine();
    for (const component of tag) {
      const bytes = new TextEncoder().encode(component);
      engine.write(lengthPrefix(bytes.length));
      engine.write(bytes);
    }
    this.tagHash = engine.digest();
  }

  addBytes(bytes: Uint8Array): this {
    this.writeLengthPrefixed(bytes);
    return this;
  }

  addString(value: string): this {
    return this.addBytes(new TextEncoder().encode(value));
  }

  addU64(value: number): this {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, BigInt(value), false);
    this.writeLengthPrefixed(bytes);
    return this;
  }

  addMapStringToBytes(map: Record<string, Uint8Array>): this {
    this.addU64(Object.keys(map).length);
    for (const key of Object.keys(map).sort()) {
      this.addString(key);
      this.addBytes(map[key]);
    }
    return this;
  }

  signableMessage(): Uint8Array {
    return new Uint8Array([...this.tagHash, ...this.tagHash, ...this.values]);
  }

  hash(): Uint8Array {
    return sha256(this.signableMessage());
  }

  private writeLengthPrefixed(bytes: Uint8Array): void {
    this.values.push(...lengthPrefix(bytes.length), ...bytes);
  }
}

function lengthPrefix(length: number): number[] {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(length), false);
  return [...bytes];
}

class Sha256Engine {
  private parts: Uint8Array[] = [];
  write(bytes: number[] | Uint8Array): void {
    this.parts.push(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  }
  digest(): Uint8Array {
    let total = 0;
    for (const part of this.parts) total += part.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of this.parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return sha256(out);
  }
}

/** transfer id UUID -> the 16 raw bytes its hex form encodes. */
export function transferIdBytes(transferId: string): Uint8Array {
  const hex = transferId.replace(/-/g, "");
  if (hex.length !== 32) throw new Error(`Bad transfer id: ${transferId}`);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
