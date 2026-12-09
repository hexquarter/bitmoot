import { mod } from "@noble/curves/abstract/modular";

/**
 * A minimal Paillier cryptosystem over native BigInt — the workhorse of the
 * threshold-ECDSA multiplication step (threshold-ecdsa.ts).
 *
 * Why Paillier: ECDSA's signature needs k⁻¹·(h + r·x), and a multiplicative
 * interaction between secret-shared values cannot be avoided the way it can
 * for Schnorr/FROST (which is linear). Paillier lets party i hand party j an
 * ENCRYPTED piece of its secret; j multiplies it homomorphically by its own
 * secret and masks it — neither learns the other's value, and no combination
 * of the protocol's messages reconstructs the key. That is the same "partials
 * combine, key never exists in one place" property a PSBT has for Bitcoin.
 *
 * Security framing (documented trade-off): this implementation targets the
 * committee's semi-honest model — members run the shipped app and do not
 * deviate from the protocol. A deviating member can break its own signature
 * (the result fails public verification and the round retries) but every
 * value it can see or decrypt is masked by a fresh random only the other
 * party knows, so it learns nothing about anyone's share. The ZK range
 * proofs a fully malicious-secure GG20 deployment would add are deliberately
 * NOT implemented here.
 *
 * Message space: scalars are transported mod the Paillier modulus N (2048-bit
 * by default) — far larger than secp256k1's 256-bit scalars, so no wraparound.
 */

export interface PaillierPublicKey {
  /** RSA-style modulus n = p·q. */
  n: bigint;
  /** n² — the ciphertext space. */
  n2: bigint;
}

export interface PaillierKeyPair {
  publicKey: PaillierPublicKey;
  /** λ = lcm(p−1, q−1). */
  lambda: bigint;
  /** μ = λ⁻¹ mod n. */
  mu: bigint;
  /** p and q, kept for optional CRT speedups (never exported). */
  p: bigint;
  q: bigint;
}

const ONE = 1n;
const TWO = 2n;

/** Random integer in [0, max). Deterministic-free: crypto.getRandomValues. */
function randomBelow(max: bigint): bigint {
  const bits = max.toString(2).length;
  const bytes = new Uint8Array(Math.ceil(bits / 8) + 8);
  for (;;) {
    crypto.getRandomValues(bytes);
    let value = 0n;
    for (const b of bytes) value = (value << 8n) | BigInt(b);
    const candidate = value % max;
    if (candidate > 0n) return candidate;
  }
}

/** Miller–Rabin with `rounds` witnesses (deterministic candidates excluded —
 *  inputs are random, so probabilistic error is negligible at 12+ rounds). */
function isProbablePrime(candidate: bigint, rounds: number): boolean {
  if (candidate < TWO) return false;
  for (const small of [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n]) {
    if (candidate === small) return true;
    if (candidate % small === 0n) return false;
  }
  let d = candidate - ONE;
  let s = 0n;
  while (d % TWO === 0n) {
    d /= TWO;
    s += ONE;
  }
  const witness = (base: bigint): boolean => {
    let x = modPow(base, d, candidate);
    if (x === ONE || x === candidate - ONE) return true;
    for (let i = 1n; i < s; i++) {
      x = modPow(x, TWO, candidate);
      if (x === candidate - ONE) return true;
    }
    return false;
  };
  for (let i = 0; i < rounds; i++) {
    if (!witness(randomBelow(candidate - 3n) + TWO)) return false;
  }
  return true;
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = ONE;
  let b = ((base % modulus) + modulus) % modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & ONE) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= ONE;
  }
  return result;
}

/** Odd candidate of the requested bit length. */
function randomOddPrime(bits: number, rounds: number): bigint {
  for (;;) {
    const bytes = new Uint8Array(Math.ceil(bits / 8));
    crypto.getRandomValues(bytes);
    // Force the top two bits (guarantees the 2·p > √(2·n) sizing) and oddness.
    bytes[0] |= 0b1100_0000;
    bytes[bytes.length - 1] |= 1;
    let candidate = 0n;
    for (const b of bytes) candidate = (candidate << 8n) | BigInt(b);
    // Cheap small-prime sieve before the expensive Miller–Rabin loop.
    let cheapOk = true;
    for (const small of [3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n, 41n, 43n, 47n, 53n, 59n, 61n, 67n, 71n, 73n]) {
      if (candidate % small === 0n) {
        cheapOk = false;
        break;
      }
    }
    if (!cheapOk) continue;
    if (isProbablePrime(candidate, rounds)) return candidate;
  }
}

export function paillierModPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  return modPow(base, exponent, modulus);
}

/**
 * Generates a Paillier key pair. `bits` is the modulus size (p·q). 2048 is
 * the production default; tests may use 1024 for speed. Keygen takes a few
 * seconds at 2048 — callers cache the pair (per member, per session).
 */
export function paillierKeyGen(bits = 2048): PaillierKeyPair {
  const halfBits = Math.floor(bits / 2);
  const rounds = 12;
  for (;;) {
    const p = randomOddPrime(halfBits, rounds);
    const q = randomOddPrime(halfBits, rounds);
    if (p === q) continue;
    // Correctness needs gcd(λ, n) = 1 — automatic for λ = lcm(p−1, q−1),
    // since neither p nor q divides the other's minus-one. (A gcd(p−1, q−1)
    // condition would be unsatisfiable: both are even.)
    const n = p * q;
    // Size sanity only — the exact bit length varies ±1 with the top-bit
    // forcing; what matters is that n is comfortably above 2^512 even for
    // the smallest test modulus (masks must not wrap, see PRODUCT_BOUND).
    if (n.toString(2).length < bits - 2) continue;
    const n2 = n * n;
    const g = n + ONE; // the standard generator
    const lambda = lcm(p - ONE, q - ONE);
    // L(u) = (u − 1) / n for u in Z*_{n²}; μ = L(g^λ)⁻¹ mod n.
    const l = (big: bigint): bigint => (big - ONE) / n;
    const mu = modInverse(l(modPow(g, lambda, n2)), n);
    return { publicKey: { n, n2 }, lambda, mu, p, q };
  }
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

function lcm(a: bigint, b: bigint): bigint {
  return (a / gcd(a, b)) * b;
}

function modInverse(value: bigint, modulus: bigint): bigint {
  let [oldR, r] = [((value % modulus) + modulus) % modulus, modulus];
  let [oldS, s] = [ONE, 0n];
  while (r !== 0n) {
    const quotient = oldR / r;
    [oldR, r] = [r, oldR - quotient * r];
    [oldS, s] = [s, oldS - quotient * s];
  }
  if (oldR !== ONE) throw new Error("modInverse: value is not invertible");
  return ((oldS % modulus) + modulus) % modulus;
}

/** Serializes a public key for transport (hex of n). */
export function paillierPkToHex(pk: PaillierPublicKey): string {
  return pk.n.toString(16);
}

export function paillierPkFromHex(hex: string): PaillierPublicKey {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length < 16) {
    throw new Error("Invalid Paillier public key");
  }
  const n = BigInt("0x" + hex);
  return { n, n2: n * n };
}

/** The plaintext space: values are reduced into [0, n) before encryption. */
function wrap(value: bigint, pk: PaillierPublicKey): bigint {
  return ((value % pk.n) + pk.n) % pk.n;
}

export function paillierEncrypt(pk: PaillierPublicKey, message: bigint, randomness?: bigint): bigint {
  const m = wrap(message, pk);
  const r = randomness ?? randomBelow(pk.n);
  // c = g^m · r^n mod n²  with g = n + 1.  g^m expands binomially:
  // (1 + n)^m = 1 + m·n mod n² — no exponentiation needed for that factor.
  const gm = (ONE + modMulSmall(pk.n, m)) % pk.n2;
  const rn = modPow(r, pk.n, pk.n2);
  return (gm * rn) % pk.n2;
}

/** (1 + n)^m mod n² via the binomial shortcut, for 0 ≤ m < n. */
function modMulSmall(n: bigint, m: bigint): bigint {
  // (1+n)^m mod n² = 1 + m·n  (higher binomial terms carry n² and vanish)
  return (m % n) * n % (n * n);
}

export function paillierDecrypt(key: PaillierKeyPair, ciphertext: bigint): bigint {
  const { n, n2 } = key.publicKey;
  const c = ((ciphertext % n2) + n2) % n2;
  const l = (u: bigint): bigint => (u - ONE) / n;
  const x = l(modPow(c, key.lambda, n2));
  const m = (x * key.mu) % n;
  return ((m % n) + n) % n;
}

/** Homomorphic addition: E(a)·E(b) = E(a + b). */
export function paillierAdd(pk: PaillierPublicKey, c1: bigint, c2: bigint): bigint {
  return (c1 * c2) % pk.n2;
}

/** Homomorphic scalar multiplication: E(a)^k = E(k·a). Negative k works. */
export function paillierMul(pk: PaillierPublicKey, ciphertext: bigint, scalar: bigint): bigint {
  if (scalar < 0n) {
    // E(−a) = inverse of E(a) mod n².
    const inv = modInverse(ciphertext % pk.n2, pk.n2);
    return modPow(inv, -scalar, pk.n2);
  }
  return modPow(ciphertext, scalar, pk.n2);
}

/**
 * Homomorphic masking: E(a) + E(mask) with the mask encrypted under the SAME
 * key. Used by the responding party to randomize the product before sending
 * it back: only the encrypting party can decrypt, and the mask is the
 * responder's own one-time random.
 */
export function paillierMask(
  pk: PaillierPublicKey,
  ciphertext: bigint,
  scalar: bigint,
  mask: bigint,
  maskRandomness?: bigint,
): bigint {
  return paillierAdd(pk, paillierMul(pk, ciphertext, scalar), paillierEncrypt(pk, mask, maskRandomness));
}

/** The curve-order reducer every transport value passes through. */
export function reduceToCurveOrder(value: bigint, curveN: bigint): bigint {
  return mod(value, curveN);
}
