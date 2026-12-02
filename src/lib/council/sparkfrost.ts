/**
 * Access to Spark's own cryptography (compiled from the same Rust code the
 * SDK and operators run): FROST sign/aggregate, ECIES, and Feldman VSS.
 *
 * The `@buildonspark/spark-sdk` package initializes its WASM bindings on
 * import per environment (node / browser), so a single import gives us
 * byte-exact compatibility with what the Signing Operators expect.
 */
import { getSparkFrost } from "@buildonspark/spark-sdk";
import { pubkeyOf } from "./keys.ts";

/** The SDK's Spark crypto bindings, typed via its accessor. */
export type SparkFrost = ReturnType<typeof getSparkFrost>;

let frost: SparkFrost | null = null;

export function sparkFrost(): SparkFrost {
  if (!frost) frost = getSparkFrost();
  return frost;
}

export interface SigningCommitment {
  hiding: Uint8Array;
  binding: Uint8Array;
}

export interface SigningNonce {
  hiding: Uint8Array;
  binding: Uint8Array;
}

export interface VerifiableSecretShare {
  threshold: number;
  index: number;
  share: Uint8Array;
  /** Compressed public keys: [0] = pubkey(secret), [1..] = polynomial coefficients. */
  proofs: Uint8Array[];
}

export function randomNonce(): SigningNonce {
  const binding = crypto.getRandomValues(new Uint8Array(32));
  const hiding = crypto.getRandomValues(new Uint8Array(32));
  return { binding, hiding };
}

/** Commitment for a nonce: the public keys of its two scalars (33B compressed). */
export function commitmentFromNonce(nonce: SigningNonce): SigningCommitment {
  return {
    hiding: pubkeyOf(nonce.hiding),
    binding: pubkeyOf(nonce.binding),
  };
}

/**
 * Produces the user-side FROST signature share for one signing job.
 * `statechainCommitments` maps the operator identifier hex to its commitment.
 */
export async function signFrostShare(params: {
  message: Uint8Array;
  secretKey: Uint8Array;
  publicKey: Uint8Array;
  verifyingKey: Uint8Array;
  nonce: SigningNonce;
  selfCommitment: SigningCommitment;
  statechainCommitments: Record<string, SigningCommitment>;
  adaptorPubKey?: Uint8Array;
  adaptorV2?: boolean;
}): Promise<Uint8Array> {
  const f = sparkFrost();
  return f.signFrost({
    message: params.message,
    keyPackage: {
      secretKey: params.secretKey,
      publicKey: params.publicKey,
      verifyingKey: params.verifyingKey,
    },
    nonce: params.nonce,
    selfCommitment: params.selfCommitment,
    statechainCommitments: params.statechainCommitments,
    adaptorPubKey: params.adaptorPubKey,
    adaptorV2: params.adaptorV2 ?? false,
  });
}

/**
 * Aggregates user + statechain FROST shares into the final 64-byte Schnorr
 * signature (taproot, empty merkle root).
 */
export async function aggregateFrost(params: {
  message: Uint8Array;
  verifyingKey: Uint8Array;
  selfCommitment: SigningCommitment;
  selfSignature: Uint8Array;
  selfPublicKey: Uint8Array;
  statechainCommitments: Record<string, SigningCommitment>;
  statechainSignatures: Record<string, Uint8Array>;
  statechainPublicKeys: Record<string, Uint8Array>;
  adaptorPubKey?: Uint8Array;
  adaptorV2?: boolean;
}): Promise<Uint8Array> {
  const f = sparkFrost();
  return f.aggregateFrost(params);
}

/** Feldman VSS split: `numShares` shares, index i = i + 1. */
export async function splitSecretWithProofs(
  secret: Uint8Array,
  threshold: number,
  numShares: number,
): Promise<VerifiableSecretShare[]> {
  const f = sparkFrost();
  return f.splitSecretWithProofs(secret, threshold, numShares);
}

/** The share belonging to operator id (share index is `operatorId + 1`). */
export function findShare(
  shares: VerifiableSecretShare[],
  operatorId: number,
): VerifiableSecretShare {
  const target = operatorId + 1;
  const found = shares.find((s) => s.index === target);
  if (!found) throw new Error(`No Feldman share for operator ${operatorId}`);
  return found;
}

export async function encryptEcies(
  message: Uint8Array,
  publicKey: Uint8Array,
): Promise<Uint8Array> {
  return sparkFrost().encryptEcies(message, publicKey);
}

export async function decryptEcies(
  ciphertext: Uint8Array,
  privateKey: Uint8Array,
): Promise<Uint8Array> {
  return sparkFrost().decryptEcies(ciphertext, privateKey);
}
