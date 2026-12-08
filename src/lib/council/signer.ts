import { schnorr, secp256k1 } from "@noble/curves/secp256k1";
import { bytesToHex } from "@noble/curves/utils";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  addScalars,
  deriveAccountSecret,
  pubkeyOf,
  signingChildIndex,
  subScalars,
  taprootTweakSecret,
  type CouncilNetworkConfig,
} from "./keys.ts";
import { shamirCombine } from "./shamir.ts";
import type { CouncilState, CouncilTransport, QuorumContext } from "./committee.ts";
import { combineScalarShares, sharedChildPubkey, type SharedKey } from "./threshold-derive.ts";
import {
  encodeClaimLeafKeyTweaks,
  encodeSecretShare,
  encodeSendLeafKeyTweaks,
  TaggedHasher,
  transferIdBytes,
  type WireSendLeafKeyTweak,
} from "./proto.ts";
import {
  aggregateFrost,
  commitmentFromNonce,
  decryptEcies,
  encryptEcies,
  findShare,
  randomNonce,
  signFrostShare,
  splitSecretWithProofs,
  type SigningCommitment,
  type SigningNonce,
} from "./sparkfrost.ts";

/**
 * CommitteeSparkSigner — a Breez `ExternalSparkSigner` where every wallet key
 * is guarded by the council: the seed is Shamir-shared M-of-N, so any key
 * derivation, any FROST share, and any transfer preparation requires live
 * quorum. The reconstructed seed exists only inside a round and is discarded
 * immediately after.
 *
 * Flow-level logic mirrors the Rust `SparkSignerAdapter` (breez/spark-sdk),
 * so the operators see byte-identical packages to a single-party wallet.
 */

// ─── Breez external signer shapes (structural; arrays may arrive as number[]) ──

type BytesLike = Uint8Array | number[];

function bytes(value: BytesLike): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function numArray(value: Uint8Array): number[] {
  return Array.from(value);
}

interface ExternalTreeNodeId {
  id: string;
}

interface ExternalIdentifier {
  bytes: BytesLike;
}

interface ExternalFrostCommitments {
  hiding: BytesLike;
  binding: BytesLike;
}

interface ExternalFrostJob {
  derivation:
    | { type: "signingLeaf"; leafId: ExternalTreeNodeId }
    | { type: "staticDeposit"; index: number }
    | { type: "htlcPreimage" }
    | { type: "identity" };
  sighash: BytesLike;
  verifyingKey: BytesLike;
  operatorCommitments: { identifier: ExternalIdentifier; commitment: ExternalFrostCommitments }[];
  adaptorPublicKey?: BytesLike;
  adaptorV2: boolean;
}

interface ExternalOperatorRecipient {
  id: number;
  identifier: ExternalIdentifier;
  publicKey: BytesLike;
}

interface ExternalPrepareTransferRequest {
  transferId: string;
  receiverPublicKey: BytesLike;
  leaves: {
    nodeId: ExternalTreeNodeId;
    newLeafId: ExternalTreeNodeId;
    signingKey: { derivedFrom: ExternalTreeNodeId };
  }[];
  operatorRecipients: ExternalOperatorRecipient[];
  threshold: number;
}

interface ExternalPrepareClaimRequest {
  transferId: string;
  senderIdentityPublicKey: BytesLike;
  leaves: {
    nodeId: ExternalTreeNodeId;
    senderSignature: number[];
    leafKeyCiphertext: number[];
  }[];
  operatorRecipients: ExternalOperatorRecipient[];
  threshold: number;
}

interface ExternalPrepareLightningReceiveRequest {
  operatorRecipients: ExternalOperatorRecipient[];
  threshold: number;
}

interface ExternalPrepareStaticDepositRequest {
  index: number;
  sspPublicKey: BytesLike;
  frostJobs: ExternalFrostJob[];
}

interface ExternalSignStaticDepositRefundRequest {
  index: number;
  sighash: BytesLike;
  verifyingKey: BytesLike;
  nonceCommitment: ExternalFrostCommitments;
  statechainCommitments: { identifier: ExternalIdentifier; commitment: ExternalFrostCommitments }[];
  statechainSignatures: { identifier: ExternalIdentifier; signature: { bytes: BytesLike } }[];
  statechainPublicKeys: { identifier: ExternalIdentifier; publicKey: BytesLike }[];
}

interface ExternalStartStaticDepositRefundRequest {
  index: number;
  userStatement: BytesLike;
}

interface ExternalSignWatchtowerExitRecoveryRequest {
  leafId: ExternalTreeNodeId;
  sighash: BytesLike;
  verifyingKey: BytesLike;
  nonceCommitment: ExternalFrostCommitments;
  statechainCommitments: { identifier: ExternalIdentifier; commitment: ExternalFrostCommitments }[];
  statechainSignatures: { identifier: ExternalIdentifier; signature: { bytes: BytesLike } }[];
  statechainPublicKeys: { identifier: ExternalIdentifier; publicKey: BytesLike }[];
}

interface ExternalStartWatchtowerExitRecoveryRequest {
  leafId: ExternalTreeNodeId;
  userStatement: BytesLike;
}

interface ExternalPrepareStaticDepositClaimRequest {
  index: number;
  userStatement: BytesLike;
}

interface ExternalSignSparkInvoiceRequest {
  kind: "sats" | "tokens";
  invoiceHash: BytesLike;
}

interface ExternalPrepareTokenTransactionRequest {
  kind: string;
  digest: BytesLike;
}

function unhexBytes(hexStr: string): Uint8Array {
  const out = new Uint8Array(hexStr.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hexStr.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export interface CommitteeSignerOptions {
  config: CouncilNetworkConfig;
  transport: CouncilTransport;
  /**
   * The identity key holder (v1 keeper wallets). OPTIONAL on v2 (DKG)
   * wallets — there the identity key is Shamir-shared and every identity
   * operation is a committee round: ECDSA auth via threshold ECDSA, Schnorr
   * via committee-FROST, claims via partial ECDH point pieces.
   */
  identitySecret?: Uint8Array;
  /**
   * The identity PUBLIC key for no-keeper (DKG) wallets — purpose 0's
   * published key. Required when identitySecret is absent.
   */
  identityPubkey?: Uint8Array;
  /** M of N — the threshold each round enforces. */
  threshold: number;
  /**
   * Threshold-Schnorr for token movements: when present, token transactions
   * are signed by an M-of-N round over the identity shares instead of this
   * device's key alone.
   */
  identityRound?: (message: Uint8Array, context: QuorumContext) => Promise<Uint8Array>;
  identityContext?: () => QuorumContext;
  /**
   * v2 wallets (DKG / purpose keys): the published purpose keys from the
   * CouncilConfig. When present, leaf and static-deposit PUBLIC keys are
   * derived locally by additive derivation (threshold-derive.ts) — no
   * quorum round at all. Secret-key operations (FROST jobs) still require
   * the committee-FROST path (byte-compat validation on the operator stack).
   */
  purposes?: NonNullable<CouncilState["purposes"]>;
}

export class CommitteeSparkSigner {
  private readonly config: CouncilNetworkConfig;
  private readonly transport: CouncilTransport;
  private readonly identitySecret?: Uint8Array;
  private readonly identityPubkey?: Uint8Array;
  private readonly threshold: number;
  private readonly identityRound?: (message: Uint8Array, context: QuorumContext) => Promise<Uint8Array>;
  private readonly identityContext?: () => QuorumContext;
  /** v2: published purpose keys (pubkey/commitments/chainCode), by purpose. */
  private readonly purposeKeys = new Map<number, SharedKey>();
  /** Public keys are public: once quorum derives one, caching is safe. */
  private leafPubkeys = new Map<string, Uint8Array>();
  private staticDepositPubkeys = new Map<number, Uint8Array>();
  /** Nonces issued by commit-first rounds, keyed by commitment hex. */
  private pendingNonces = new Map<string, SigningNonce>();

  constructor(options: CommitteeSignerOptions) {
    this.config = options.config;
    this.transport = options.transport;
    this.identitySecret = options.identitySecret;
    this.identityPubkey = options.identityPubkey;
    this.threshold = options.threshold;
    this.identityRound = options.identityRound;
    this.identityContext = options.identityContext;
    if (options.purposes) {
      const asSharedKey = (published: { commitments: string[]; pubkey: string; chainCode: string }): SharedKey => ({
        commitments: { c: published.commitments.map(unhexBytes) },
        pubkey: unhexBytes(published.pubkey),
        chainCode: unhexBytes(published.chainCode),
      });
      const identity = options.purposes[0];
      const signing = options.purposes[1];
      const staticDeposit = options.purposes[3];
      if (identity) {
        this.purposeKeys.set(0, asSharedKey(identity));
        if (!this.identityPubkey) this.identityPubkey = unhexBytes(identity.pubkey);
      }
      if (signing) this.purposeKeys.set(1, asSharedKey(signing));
      if (staticDeposit) this.purposeKeys.set(3, asSharedKey(staticDeposit));
    }
    if (!this.identitySecret && !this.identityPubkey) {
      throw new Error("CommitteeSparkSigner needs identitySecret (v1) or identityPubkey (v2/DKG)");
    }
  }

  // ─── quorum helpers ─────────────────────────────────────────────────────

  /**
   * Reconstructs the wallet seed inside this round and derives one account
   * key from it. The seed never persists past the call.
   */
  private async quorumDerive(
    purpose: 0 | 1 | 2 | 3,
    index: number | undefined,
    context: QuorumContext,
  ): Promise<Uint8Array> {
    const shares = await this.transport.collectShares({
      context,
      need: this.threshold,
    });
    const combined = shamirCombine(shares);
    try {
      return deriveAccountSecret(combined, this.config, purpose, index);
    } finally {
      combined.fill(0);
    }
  }

  private quorumContext(op: string, detail?: string): QuorumContext {
    return { op, detail };
  }

  private async leafSecret(leafId: string, detail?: string): Promise<Uint8Array> {
    if (this.purposeKeys.has(1)) {
      // v2 (DKG): the child's sharing is the parent's shifted by the public
      // tweak, so every member derives their child share LOCALLY (no round);
      // the coordinator Lagrange-combines them. One leaf secret, transient,
      // never the identity key.
      if (!this.transport.collectPurposeChildShares) {
        throw new Error("Transport does not support purpose-child share collection");
      }
      const index = signingChildIndex(leafId);
      const shares = await this.transport.collectPurposeChildShares({
        context: this.quorumContext("derive_leaf_key", detail ?? leafId),
        need: this.threshold,
        purpose: 1,
        childIndex: index,
      });
      const parent = this.purposeKeys.get(1)!;
      const secret = combineScalarShares(shares);
      const child = sharedChildPubkey(parent, index);
      if (bytesToHex(pubkeyOf(secret)) !== bytesToHex(child.pubkey)) {
        throw new Error("Assembled leaf secret fails verification against the published child key");
      }
      return secret;
    }
    return this.quorumDerive(
      1,
      signingChildIndex(leafId),
      this.quorumContext("derive_leaf_key", detail ?? leafId),
    );
  }

  private async staticDepositSecret(index: number, detail?: string): Promise<Uint8Array> {
    if (this.purposeKeys.has(3)) {
      if (!this.transport.collectPurposeChildShares) {
        throw new Error("Transport does not support purpose-child share collection");
      }
      const shares = await this.transport.collectPurposeChildShares({
        context: this.quorumContext("derive_static_deposit_key", detail ?? String(index)),
        need: this.threshold,
        purpose: 3,
        childIndex: index,
      });
      const parent = this.purposeKeys.get(3)!;
      const secret = combineScalarShares(shares);
      const child = sharedChildPubkey(parent, index);
      if (bytesToHex(pubkeyOf(secret)) !== bytesToHex(child.pubkey)) {
        throw new Error("Assembled static-deposit secret fails verification against the published child key");
      }
      return secret;
    }
    return this.quorumDerive(
      3,
      index,
      this.quorumContext("derive_static_deposit_key", detail ?? String(index)),
    );
  }

  private pendingKey(nonceCommitment: ExternalFrostCommitments): string {
    // The WASM bridge deserializes with serde camelCase: the fields are
    // hidingCommitment/bindingCommitment despite the shipped d.ts.
    const hiding = (nonceCommitment as { hidingCommitment?: BytesLike }).hidingCommitment ??
      (nonceCommitment as { hiding?: BytesLike }).hiding;
    const binding = (nonceCommitment as { bindingCommitment?: BytesLike }).bindingCommitment ??
      (nonceCommitment as { binding?: BytesLike }).binding;
    if (!hiding || !binding) throw new Error("Nonce commitment missing its scalars");
    return `${bytesToHex(bytes(hiding))}:${bytesToHex(bytes(binding))}`;
  }

  // ─── identity (keeper — or, on v2 wallets, the committee) ────────────────

  getIdentityPublicKey(): Promise<{ bytes: number[] }> {
    return Promise.resolve({
      bytes: numArray(
        this.identitySecret ? pubkeyOf(this.identitySecret) : this.identityPubkey!,
      ),
    });
  }

  /**
   * ECDSA over sha256(message) with the identity key. On v2 (DKG) wallets
   * this is a THRESHOLD round: members exchange Paillier-masked partials and
   * the signature is combined — the identity key never exists on any device.
   * The external signer bridge carries 64-byte compact signatures; the SDK
   * serializes DER itself wherever the protocol needs it.
   */
  private async identityEcdsa(message: Uint8Array): Promise<Uint8Array> {
    const digest = sha256(message);
    if (this.identitySecret) {
      const signature = secp256k1.sign(digest, this.identitySecret, {
        prehash: false,
      });
      return signature.toCompactRawBytes();
    }
    if (!this.transport.runEcdsaRound) {
      throw new Error("Transport does not support threshold ECDSA rounds");
    }
    return this.transport.runEcdsaRound(
      {
        context: this.quorumContext("sign_ecdsa_auth"),
        need: this.threshold,
      },
      digest,
    );
  }

  signAuthenticationChallenge(challenge: Uint8Array): Promise<{ bytes: number[] }> {
    return this.identityEcdsa(challenge).then((signature) => ({ bytes: numArray(signature) }));
  }

  signMessage(message: Uint8Array): Promise<{ bytes: number[] }> {
    return this.identityEcdsa(message).then((signature) => ({ bytes: numArray(signature) }));
  }

  // ─── key queries ────────────────────────────────────────────────────────

  async getPublicKeyForLeaf(leafId: ExternalTreeNodeId): Promise<{ bytes: number[] }> {
    const cached = this.leafPubkeys.get(leafId.id);
    if (cached) return { bytes: numArray(cached) };
    // v2: the child pubkey is pure public math — no round at all.
    const parent = this.purposeKeys.get(1);
    if (parent) {
      const child = sharedChildPubkey(parent, signingChildIndex(leafId.id));
      this.leafPubkeys.set(leafId.id, child.pubkey);
      return { bytes: numArray(child.pubkey) };
    }
    const secret = await this.leafSecret(leafId.id);
    const pubkey = pubkeyOf(secret);
    this.leafPubkeys.set(leafId.id, pubkey);
    return { bytes: numArray(pubkey) };
  }

  async getStaticDepositPublicKey(index: number): Promise<{ bytes: number[] }> {
    const cached = this.staticDepositPubkeys.get(index);
    if (cached) return { bytes: numArray(cached) };
    // v2: the child pubkey is pure public math — no round at all.
    const parent = this.purposeKeys.get(3);
    if (parent) {
      const child = sharedChildPubkey(parent, index);
      this.staticDepositPubkeys.set(index, child.pubkey);
      return { bytes: numArray(child.pubkey) };
    }
    const secret = await this.staticDepositSecret(index);
    const pubkey = pubkeyOf(secret);
    this.staticDepositPubkeys.set(index, pubkey);
    return { bytes: numArray(pubkey) };
  }

  isRemote(): boolean {
    return false;
  }

  supportsAdaptorV2(): boolean {
    // The local operator build predates adaptor v2 (its binding factors don't
    // cover the adaptor key); reporting false keeps swaps on v1.
    return false;
  }

  // ─── Schnorr spends of leaf refund outputs ──────────────────────────────

  async signLeafRefundSpend(
    leafId: ExternalTreeNodeId,
    sighash: Uint8Array,
  ): Promise<{ bytes: number[] }> {
    const secret = await this.leafSecret(leafId.id);
    const tweaked = taprootTweakSecret(secret);
    return { bytes: numArray(schnorr.sign(sighash, tweaked)) };
  }

  // ─── FROST ──────────────────────────────────────────────────────────────

  private commitmentsMap(
    pairs: { identifier: ExternalIdentifier; commitment: ExternalFrostCommitments }[],
  ): Record<string, SigningCommitment> {
    const map: Record<string, SigningCommitment> = {};
    for (const pair of pairs) {
      map[bytesToHex(bytes(pair.identifier.bytes))] = {
        hiding: bytes(pair.commitment.hiding),
        binding: bytes(pair.commitment.binding),
      };
    }
    return map;
  }

  private signaturesMap(
    pairs: { identifier: ExternalIdentifier; signature: { bytes: BytesLike } }[],
  ): Record<string, Uint8Array> {
    const map: Record<string, Uint8Array> = {};
    for (const pair of pairs) {
      map[bytesToHex(bytes(pair.identifier.bytes))] = bytes(pair.signature.bytes);
    }
    return map;
  }

  private publicKeysMap(
    pairs: { identifier: ExternalIdentifier; publicKey: BytesLike }[],
  ): Record<string, Uint8Array> {
    const map: Record<string, Uint8Array> = {};
    for (const pair of pairs) {
      map[bytesToHex(bytes(pair.identifier.bytes))] = bytes(pair.publicKey);
    }
    return map;
  }

  private async signOneJob(
    job: ExternalFrostJob,
  ): Promise<{
    commitment: { hidingCommitment: number[]; bindingCommitment: number[] };
    signatureShare: { bytes: number[] };
  }> {
    let secret: Uint8Array;
    if (job.derivation.type === "signingLeaf") {
      secret = await this.leafSecret(job.derivation.leafId.id);
    } else if (job.derivation.type === "staticDeposit") {
      secret = await this.staticDepositSecret(job.derivation.index);
    } else {
      // The Rust adapter refuses these the same way.
      throw new Error(`FROST derivation ${job.derivation.type} not supported`);
    }

    const nonce = randomNonce();
    const commitment = commitmentFromNonce(nonce);
    const signatureShare = await signFrostShare({      message: bytes(job.sighash),
      secretKey: secret,
      publicKey: pubkeyOf(secret),
      verifyingKey: bytes(job.verifyingKey),
      nonce,
      selfCommitment: commitment,
      statechainCommitments: this.commitmentsMap(job.operatorCommitments),
      adaptorPubKey: job.adaptorPublicKey ? bytes(job.adaptorPublicKey) : undefined,
      adaptorV2: job.adaptorV2,
    });
    return {
      commitment: {
        hidingCommitment: numArray(commitment.hiding),
        bindingCommitment: numArray(commitment.binding),
      },
      signatureShare: { bytes: numArray(signatureShare) },
    };
  }

  async signFrost(jobs: ExternalFrostJob[]): Promise<
    {
      commitment: { hidingCommitment: number[]; bindingCommitment: number[] };
      signatureShare: { bytes: number[] };
    }[]
  > {
    const results = [];
    for (const job of jobs) {
      results.push(await this.signOneJob(job));
    }
    return results;
  }

  // ─── commit-first rounds (static deposit refund / watchtower recovery) ──

  private async startCommitFirst(
    secretPromise: Promise<Uint8Array>,
    userStatement: Uint8Array,
  ): Promise<{
    signingPublicKey: { bytes: number[] };
    nonceCommitment: { hidingCommitment: number[]; bindingCommitment: number[] };
    userSignature: { bytes: number[] };
  }> {
    const secret = await secretPromise;
    const nonce = randomNonce();
    const commitment = commitmentFromNonce(nonce);
    this.pendingNonces.set(
      this.pendingKey({ hiding: commitment.hiding, binding: commitment.binding }),
      nonce,
    );
    return {
      signingPublicKey: { bytes: numArray(pubkeyOf(secret)) },
      nonceCommitment: {
        hidingCommitment: numArray(commitment.hiding),
        bindingCommitment: numArray(commitment.binding),
      },
      userSignature: { bytes: numArray(await this.identityEcdsa(userStatement)) },
    };
  }

  async startStaticDepositRefund(
    request: ExternalStartStaticDepositRefundRequest,
  ): Promise<{
    signingPublicKey: { bytes: number[] };
    nonceCommitment: { hidingCommitment: number[]; bindingCommitment: number[] };
    userSignature: { bytes: number[] };
  }> {
    return this.startCommitFirst(
      this.staticDepositSecret(request.index),
      bytes(request.userStatement),
    );
  }

  private async finishCommitFirst(
    secret: Uint8Array,
    sighash: Uint8Array,
    verifyingKey: Uint8Array,
    nonceCommitment: ExternalFrostCommitments,
    statechain: {
      commitments: { identifier: ExternalIdentifier; commitment: ExternalFrostCommitments }[];
      signatures: { identifier: ExternalIdentifier; signature: { bytes: BytesLike } }[];
      publicKeys: { identifier: ExternalIdentifier; publicKey: BytesLike }[];
    },
  ): Promise<{ bytes: number[] }> {
    const key = this.pendingKey(nonceCommitment);
    const nonce = this.pendingNonces.get(key);
    this.pendingNonces.delete(key);
    if (!nonce) throw new Error("No pending nonce for this commitment");
    const commitment = commitmentFromNonce(nonce);
    const userSignature = await signFrostShare({
      message: sighash,
      secretKey: secret,
      publicKey: pubkeyOf(secret),
      verifyingKey,
      nonce,
      selfCommitment: commitment,
      statechainCommitments: this.commitmentsMap(statechain.commitments),
    });
    const final = await aggregateFrost({
      message: sighash,
      verifyingKey,
      selfCommitment: commitment,
      selfSignature: userSignature,
      selfPublicKey: pubkeyOf(secret),
      statechainCommitments: this.commitmentsMap(statechain.commitments),
      statechainSignatures: this.signaturesMap(statechain.signatures),
      statechainPublicKeys: this.publicKeysMap(statechain.publicKeys),
    });
    return { bytes: numArray(final) };
  }

  async signStaticDepositRefund(
    request: ExternalSignStaticDepositRefundRequest,
  ): Promise<{ bytes: number[] }> {
    const secret = await this.staticDepositSecret(request.index);
    return this.finishCommitFirst(
      secret,
      bytes(request.sighash),
      bytes(request.verifyingKey),
      request.nonceCommitment,
      {
        commitments: request.statechainCommitments,
        signatures: request.statechainSignatures,
        publicKeys: request.statechainPublicKeys,
      },
    );
  }

  async startWatchtowerExitRecovery(
    request: ExternalStartWatchtowerExitRecoveryRequest,
  ): Promise<{
    signingPublicKey: { bytes: number[] };
    nonceCommitment: { hidingCommitment: number[]; bindingCommitment: number[] };
    userSignature: { bytes: number[] };
  }> {
    return this.startCommitFirst(
      this.leafSecret(request.leafId.id),
      bytes(request.userStatement),
    );
  }

  async signWatchtowerExitRecovery(
    request: ExternalSignWatchtowerExitRecoveryRequest,
  ): Promise<{ bytes: number[] }> {
    const secret = await this.leafSecret(request.leafId.id);
    return this.finishCommitFirst(
      secret,
      bytes(request.sighash),
      bytes(request.verifyingKey),
      request.nonceCommitment,
      {
        commitments: request.statechainCommitments,
        signatures: request.statechainSignatures,
        publicKeys: request.statechainPublicKeys,
      },
    );
  }

  // ─── static deposit claim (SSP co-signing) ──────────────────────────────

  async prepareStaticDepositClaim(
    request: ExternalPrepareStaticDepositClaimRequest,
  ): Promise<{ depositSecretKey: { bytes: number[] }; userSignature: { bytes: number[] } }> {
    const secret = await this.staticDepositSecret(request.index, "static_deposit_claim");
    return {
      depositSecretKey: { bytes: numArray(secret) },
      userSignature: { bytes: numArray(await this.identityEcdsa(bytes(request.userStatement))) },
    };
  }

  // ─── invoices and tokens (identity-key Schnorr) ─────────────────────────

  async signSparkInvoice(request: ExternalSignSparkInvoiceRequest): Promise<{ bytes: number[] }> {
    if (this.identitySecret) {
      return { bytes: numArray(schnorr.sign(bytes(request.invoiceHash), this.identitySecret)) };
    }
    // v2 (DKG): the identity Schnorr signature comes from the committee
    // FROST round — threshold nonces, partial pieces, combined signature.
    if (this.identityRound && this.identityContext) {
      const signature = await this.identityRound(bytes(request.invoiceHash), this.identityContext());
      return { bytes: numArray(signature) };
    }
    throw new Error("No identity secret and no committee FROST round for invoice signing");
  }

  async prepareTokenTransaction(
    request: ExternalPrepareTokenTransactionRequest,
  ): Promise<{ bytes: number[] }> {
    // Token movements are M-of-N: the digest is signed by a threshold round
    // over the identity shares when the council config carries one.
    if (this.identityRound && this.identityContext) {
      const signature = await this.identityRound(
        bytes(request.digest),
        this.identityContext(),
      );
      return { bytes: numArray(signature) };
    }
    if (!this.identitySecret) {
      throw new Error("No identity secret and no committee FROST round for token transactions");
    }
    return { bytes: numArray(schnorr.sign(bytes(request.digest), this.identitySecret)) };
  }

  // ─── transfer preparation (the key-tweak packages) ──────────────────────

  async prepareTransfer(
    request: ExternalPrepareTransferRequest,
  ): Promise<{
    operatorPackages: { operatorIdentifier: { bytes: number[] }; encryptedPackage: number[] }[];
    newLeafKeys: { nodeId: { id: string }; newSigningPublicKey: number[] }[];
    transferUserSignature: { bytes: number[] };
  }> {
    const context = this.quorumContext(
      "prepare_transfer",
      `${request.transferId} -> ${numArray(bytes(request.receiverPublicKey)).slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("")}…`,
    );

    const perOperator = new Map<string, WireSendLeafKeyTweak[]>();
    const newLeafKeys: { nodeId: { id: string }; newSigningPublicKey: number[] }[] = [];

    for (const leaf of request.leaves) {
      // Quorum: reconstruct the old leaf key from the seed shares...
      const oldSecret = await this.leafSecret(leaf.signingKey.derivedFrom.id, context.detail);
      // ...and generate the new leaf key jointly from member contributions.
      const contributions = await this.transport.collectRandomScalars({ context, need: this.threshold }, 3);
      let newSecret = contributions[0];
      for (let i = 1; i < contributions.length; i++) {
        newSecret = addScalars(newSecret, contributions[i]);
      }
      const newPubkey = pubkeyOf(newSecret);
      newLeafKeys.push({ nodeId: leaf.nodeId, newSigningPublicKey: numArray(newPubkey) });

      // tweak = old - new, Feldman-split for the operators (share i = operator id + 1)
      const tweak = subScalars(oldSecret, newSecret);
      const shares = await splitSecretWithProofs(
        tweak,
        request.threshold,
        request.operatorRecipients.length,
      );

      const pubkeySharesTweak: Record<string, Uint8Array> = {};
      for (const recipient of request.operatorRecipients) {
        const share = findShare(shares, recipient.id);
        pubkeySharesTweak[bytesToHex(bytes(recipient.identifier.bytes))] = pubkeyOf(share.share);
      }

      // The new leaf key, ECIES-encrypted for the receiver to claim with.
      const secretCipher = await encryptEcies(newSecret, bytes(request.receiverPublicKey));

      // Per-leaf signature: Sha256(leaf_id || transfer_id || secret_cipher), compact.
      const leafPayload = concatBytes(
        new TextEncoder().encode(leaf.nodeId.id),
        new TextEncoder().encode(request.transferId),
        secretCipher,
      );
      for (const recipient of request.operatorRecipients) {
        const share = findShare(shares, recipient.id);
        const entry: WireSendLeafKeyTweak = {
          leafId: leaf.nodeId.id,
          secretShareTweak: { secretShare: share.share, proofs: share.proofs },
          pubkeySharesTweak,
          secretCipher,
          signature: await this.identityEcdsa(leafPayload),
        };
        const list = perOperator.get(bytesToHex(bytes(recipient.identifier.bytes))) ?? [];
        list.push(entry);
        perOperator.set(bytesToHex(bytes(recipient.identifier.bytes)), list);
      }
    }

    // One ECIES-encrypted package per operator (uncompressed key, as the Rust does).
    const keyTweakPackage: Record<string, Uint8Array> = {};
    const operatorPackages: { operatorIdentifier: { bytes: number[] }; encryptedPackage: number[] }[] = [];
    for (const recipient of request.operatorRecipients) {
      const identifierHex = bytesToHex(bytes(recipient.identifier.bytes));
      const leaves = perOperator.get(identifierHex) ?? [];
      const protoBytes = encodeSendLeafKeyTweaks(leaves);
      const encrypted = await encryptEcies(
        protoBytes,
        secpUncompressed(bytes(recipient.publicKey)),
      );
      keyTweakPackage[identifierHex] = encrypted;
      operatorPackages.push({
        operatorIdentifier: { bytes: numArray(bytes(recipient.identifier.bytes)) },
        encryptedPackage: numArray(encrypted),
      });
    }

    // Transfer-package payload: tag || transfer_id || tweak map.
    const signingPayload = new TaggedHasher(["spark", "transfer", "signing payload"])
      .addBytes(transferIdBytes(request.transferId))
      .addMapStringToBytes(keyTweakPackage)
      .signableMessage();
    const transferUserSignature = { bytes: numArray(await this.identityEcdsa(signingPayload)) };

    return {
      operatorPackages,
      newLeafKeys,
      transferUserSignature,
    };
  }

  // ─── claim preparation (incoming transfers) ─────────────────────────────

  async prepareClaim(request: ExternalPrepareClaimRequest): Promise<{
    operatorPackages: { operatorIdentifier: { bytes: number[] }; encryptedPackage: number[] }[];
  }> {
    const perOperator = new Map<string, { leafId: string; secretShare: Uint8Array; proofs: Uint8Array[]; pubkeySharesTweak: Record<string, Uint8Array> }[]>();

    for (const leaf of request.leaves) {
      // The incoming leaf key, ECIES-encrypted to our identity key by the sender.
      // v2 (DKG): the incoming leaf's ECIES payload is decrypted by the
      // committee — additive ECDH point pieces combine into the shared
      // point; the identity key is never reconstructed. The plaintext (the
      // incoming leaf's secret) is transient on this device and immediately
      // re-keyed into the claim's tweak packages.
      const incomingSecret = this.identitySecret
        ? await decryptEcies(new Uint8Array(leaf.leafKeyCiphertext), this.identitySecret)
        : await this.transport.runEciesDecrypt!(
            {
              context: this.quorumContext("claim_decrypt", request.transferId),
              need: this.threshold,
              ciphertext: new Uint8Array(leaf.leafKeyCiphertext),
            },
          );
      // The claimed leaf re-keys to the wallet's derived key for its id (quorum).
      const newSecret = await this.leafSecret(leaf.nodeId.id, request.transferId);

      const tweak = subScalars(incomingSecret, newSecret);
      const shares = await splitSecretWithProofs(
        tweak,
        request.threshold,
        request.operatorRecipients.length,
      );

      const pubkeySharesTweak: Record<string, Uint8Array> = {};
      for (const recipient of request.operatorRecipients) {
        const share = findShare(shares, recipient.id);
        pubkeySharesTweak[bytesToHex(bytes(recipient.identifier.bytes))] = pubkeyOf(share.share);
      }

      for (const recipient of request.operatorRecipients) {
        const share = findShare(shares, recipient.id);
        const identifierHex = bytesToHex(bytes(recipient.identifier.bytes));
        const list = perOperator.get(identifierHex) ?? [];
        list.push({
          leafId: leaf.nodeId.id,
          secretShare: share.share,
          proofs: share.proofs,
          pubkeySharesTweak,
        });
        perOperator.set(identifierHex, list);
      }
    }

    const operatorPackages: { operatorIdentifier: { bytes: number[] }; encryptedPackage: number[] }[] = [];
    for (const recipient of request.operatorRecipients) {
      const identifierHex = bytesToHex(bytes(recipient.identifier.bytes));
      const leaves = perOperator.get(identifierHex) ?? [];
      const protoBytes = encodeClaimLeafKeyTweaks(
        leaves.map((l) => ({
          leafId: l.leafId,
          secretShareTweak: { secretShare: l.secretShare, proofs: l.proofs },
          pubkeySharesTweak: l.pubkeySharesTweak,
        })),
      );
      const encrypted = await encryptEcies(
        protoBytes,
        secpUncompressed(bytes(recipient.publicKey)),
      );
      operatorPackages.push({
        operatorIdentifier: { bytes: numArray(bytes(recipient.identifier.bytes)) },
        encryptedPackage: numArray(encrypted),
      });
    }
    return { operatorPackages };
  }

  // ─── lightning receive (preimage shares) ────────────────────────────────

  async prepareLightningReceive(request: ExternalPrepareLightningReceiveRequest): Promise<{
    paymentHash: number[];
    operatorPreimagePackages: { operatorIdentifier: { bytes: number[] }; encryptedPackage: number[] }[];
  }> {
    // Receiving is not spendable value: the preimage is drawn here and only
    // its hash leaves. (In production this runs on the invoice creator.)
    const preimage = crypto.getRandomValues(new Uint8Array(32));
    const paymentHash = sha256(preimage);

    const shares = await splitSecretWithProofs(
      preimage,
      request.threshold,
      request.operatorRecipients.length,
    );

    const operatorPreimagePackages: { operatorIdentifier: { bytes: number[] }; encryptedPackage: number[] }[] = [];
    for (const recipient of request.operatorRecipients) {
      const share = findShare(shares, recipient.id);
      const protoBytes = encodeSecretShare({ secretShare: share.share, proofs: share.proofs });
      const encrypted = await encryptEcies(
        protoBytes,
        secpUncompressed(bytes(recipient.publicKey)),
      );
      operatorPreimagePackages.push({
        operatorIdentifier: { bytes: numArray(bytes(recipient.identifier.bytes)) },
        encryptedPackage: numArray(encrypted),
      });
    }
    return { paymentHash: numArray(paymentHash), operatorPreimagePackages };
  }

  // ─── static deposit creation ────────────────────────────────────────────

  async prepareStaticDeposit(request: ExternalPrepareStaticDepositRequest): Promise<{
    exportedSecret: number[];
    frostShares: { commitment: { hidingCommitment: number[]; bindingCommitment: number[] }; signatureShare: { bytes: number[] } }[];
  }> {
    const secret = await this.staticDepositSecret(request.index, "static_deposit");
    const exportedSecret = await encryptEcies(secret, bytes(request.sspPublicKey));
    const frostShares = await this.signFrost(request.frostJobs);
    return { exportedSecret: numArray(exportedSecret), frostShares };
  }
}

// ─── helpers ────────────────────────────────────────────────────────────────

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function secpUncompressed(publicKey: Uint8Array): Uint8Array {
  // ECIES packages for operators use the uncompressed SEC1 encoding
  // (matching `encrypt_for_operator` in the Rust adapter).
  if (publicKey.length === 65) return publicKey;
  return secp256k1.Point.fromHex(bytesToHex(publicKey)).toRawBytes(false);
}
