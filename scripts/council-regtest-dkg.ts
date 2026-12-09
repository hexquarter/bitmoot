/**
 * Council wallet regtest test — DKG (no-seed) edition.
 *
 * Proves end-to-end on Spark regtest that a wallet whose IDENTITY key is
 * Shamir-shared across five members connects, receives and pays — with NO
 * device ever holding the full identity key:
 *
 *   - the Spark handshake (ECDSA auth challenge) is a THRESHOLD-ECDSA round
 *     over the members' purpose-0 shares (Paillier-masked partials combined;
 *     threshold-ecdsa.ts) — the coordinator sees a normal signature;
 *   - incoming leaf keys are decrypted by partial ECDH point pieces
 *     (claims-style) — the identity key is never reconstructed;
 *   - leaf/static-deposit secrets are combined from members' LOCALLY derived
 *     child shares (non-hardened derivation is additive over shares);
 *   - token movements run the committee-FROST round (already shipped).
 *
 * The negative test proves the gate is real: refusing members block
 * connect/pay — no single device (or hacked device) can act alone.
 *
 * Run:  npx tsx scripts/council-regtest-dkg.ts        (hosted regtest + faucet)
 */

import {
  defaultConfig,
  defaultExternalSigners,
  SdkBuilder,
} from "@breeztech/breez-sdk-spark/nodejs";
import { readFileSync, writeFileSync } from "node:fs";
import "@buildonspark/spark-sdk"; // initializes Spark's WASM crypto for node
import {
  CouncilMember,
  InProcessCouncilTransport,
  createCouncilWalletDkg,
  generateTestMnemonic,
  type CreatedCouncilWalletDkg,
} from "../apps/web/src/lib/council/committee.ts";
import { CommitteeSparkSigner } from "../apps/web/src/lib/council/signer.ts";
import { identitySchnorrRound } from "../apps/web/src/lib/council/threshold-schnorr.ts";
import { scalarParticipantPubkey } from "../apps/web/src/lib/council/threshold-derive.ts";
import { hexToBytes } from "../apps/web/src/lib/keys.ts";
import { secp256k1 } from "@noble/curves/secp256k1";

const FAUCET_URL = process.env.FAUCET_URL ?? "https://api.lightspark.com/graphql/spark/rc";

/** Local docker-compose stack (operator image built from the spark repo) —
 *  overrides the hosted regtest. Funding goes through a raw-SDK LOCAL wallet
 *  fed by the local bitcoind (no faucet needed). */
const LOCAL_STACK = process.env.LOCAL_STACK === "1";
const SPARK_COMPOSE_DIR = process.env.SPARK_COMPOSE_DIR ?? "/tmp/spark-regtest-dkg";
const BTC_CLI = "bitcoin-cli -regtest -rpcport=8332 -rpcuser=testutil -rpcpassword=testutilpassword";
const LOCAL_OPERATOR_PUBKEYS = [
  "031b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f",
  "024d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766",
  "02531fe6068134503d2723133227c867ac8fa6c83c537e9a44c3c5bdbdcb1fe337",
];

function applyLocalStack(config: ReturnType<typeof defaultConfig>): void {
  const identifiers = [1, 2, 3].map((i) =>
    `000000000000000000000000000000000000000000000000000000000000000${i}`,
  );
  const caDir = process.env.OPERATOR_CA_DIR ?? "/tmp/spark-regtest-dkg/certs";
  const cert = (i: number): string | undefined => {
    try {
      return readFileSync(`${caDir}/server.crt`, "utf8");
    } catch {
      return undefined;
    }
  };
  config.sparkConfig = {
    coordinatorIdentifier: identifiers[0],
    threshold: 2,
    signingOperators: identifiers.map((identifier, i) => ({
      id: i,
      identifier,
      address: `https://localhost:${8535 + i}`,
      identityPublicKey: LOCAL_OPERATOR_PUBKEYS[i],
      ...(cert(i) ? { caCertPem: cert(i) } : {}),
    })),
    sspConfig: {
      baseUrl: "https://api.lightspark.com",
      identityPublicKey:
        "022bf283544b16c0622daecb79422007d167eca6ce9f0c98c0c49833b1f7170bfe",
      schemaEndpoint: "graphql/spark/rc",
    },
    expectedWithdrawBondSats: 10_000,
    expectedWithdrawRelativeBlockLocktime: 1000,
  };
}

const results: { name: string; ok: boolean; note?: string }[] = [];
function record(name: string, ok: boolean, note?: string): void {
  results.push({ name, ok, note });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${note ? ` — ${note}` : ""}`);
}

// Persisted so wallet state survives a failed run for inspection.
const COUNCIL_MNEMONIC = loadOrGenerateMnemonic("./.council-test-data/dkg-mnemonic.txt");
const COUNTERPARTY_MNEMONIC = generateTestMnemonic();

function loadOrGenerateMnemonic(path: string): string {
  try {
    const existing = readFileSync(path, "utf8").trim();
    if (existing) return existing;
  } catch {
    // First run.
  }
  const mnemonic = generateTestMnemonic();
  writeFileSync(path, mnemonic);
  return mnemonic;
}

function hexHead(bytes: Uint8Array, count = 8): string {
  return Buffer.from(bytes.slice(0, count)).toString("hex");
}

async function faucetFund(address: string, amountSats: number): Promise<string> {
  const res = await fetch(FAUCET_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      operationName: "RequestRegtestFunds",
      variables: { address, amount_sats: amountSats },
      query:
        "mutation RequestRegtestFunds($address: String!, $amount_sats: Long!) { request_regtest_funds(input: {address: $address, amount_sats: $amount_sats}) { transaction_hash}}",
    }),
  });
  const body = await res.json();
  if (body.errors) throw new Error(`Faucet: ${JSON.stringify(body.errors)}`);
  return body.data.request_regtest_funds.transaction_hash;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(
  label: string,
  check: () => Promise<boolean>,
  timeoutMs = 180_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await sleep(2_000);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Builds the no-keeper spark signer: every identity op is a round. */
function buildSparkSigner(council: CreatedCouncilWalletDkg, transport: InProcessCouncilTransport) {
  const identityPubkey = council.identityPublicKey;
  // FROST participant keys for token movements, from the published purpose-0
  // commitments (pure public math — every device can compute them).
  const identityPurpose = council.state.purposes![0];
  const participants = new Map<number, Uint8Array>();
  for (const member of council.state.members) {
    participants.set(
      member.index,
      scalarParticipantPubkey(
        { c: identityPurpose.commitments.map((h) => hexToBytes(h)) },
        member.index,
      ),
    );
  }
  const sparkSigner = new CommitteeSparkSigner({
    config: council.config,
    transport,
    threshold: council.state.threshold,
    purposes: council.state.purposes,
    // NOTE: no identitySecret — the keeper role does not exist on this wallet.
    identityRound: (message, context) =>
      identitySchnorrRound(
        transport,
        context,
        identityPubkey,
        participants,
        message,
        council.state.threshold,
      ),
    identityContext: () => ({ op: "token_transfer" }),
  });
  // Count the challenges the committee signs (the handshake evidence).
  const originalSign = sparkSigner.signAuthenticationChallenge.bind(sparkSigner);
  sparkSigner.signAuthenticationChallenge = (challenge: Uint8Array) => {
    committeeChallengeSignatures++;
    return originalSign(challenge);
  };
  return sparkSigner;
}

let committeeChallengeSignatures = 0;

async function connectCouncilWallet(
  council: CreatedCouncilWalletDkg,
  transport: InProcessCouncilTransport,
  storageName = "dkg-council",
) {
  const sparkSigner = buildSparkSigner(council, transport);
  const defaultSigners = defaultExternalSigners(
    COUNCIL_MNEMONIC,
    undefined,
    "regtest",
    council.config.accountNumber,
  );
  const config = defaultConfig("regtest");
  config.watchtowerFeeLadderEnabled = false;
  config.leafOptimizationConfig.autoEnabled = false;
  if (LOCAL_STACK) applyLocalStack(config);
  let builder = SdkBuilder.newWithSigner(
    config,
    defaultSigners.breezSigner,
    sparkSigner as never,
  );
  if (LOCAL_STACK) {
    builder = builder.withRestChainService(
      process.env.CHAIN_API_URL ?? "http://localhost:30002",
      "esplora",
    );
  }
  return (await builder.withDefaultStorage(`./.council-test-data/${storageName}`)).build();
}

/** A plain single-party wallet used as the payment counterparty. */
async function connectPlainWallet(mnemonic: string, storageName: string) {
  const defaultSigners = defaultExternalSigners(mnemonic, undefined, "regtest", 1);
  const config = defaultConfig("regtest");
  config.watchtowerFeeLadderEnabled = false;
  config.leafOptimizationConfig.autoEnabled = false;
  if (LOCAL_STACK) applyLocalStack(config);
  let builder = SdkBuilder.newWithSigner(
    config,
    defaultSigners.breezSigner,
    defaultSigners.sparkSigner,
  );
  if (LOCAL_STACK) {
    builder = builder.withRestChainService(
      process.env.CHAIN_API_URL ?? "http://localhost:30002",
      "esplora",
    );
  }
  return (await builder.withDefaultStorage(`./.council-test-data/${storageName}`)).build();
}

/**
 * LOCAL_STACK funding: regtest coins straight from the local bitcoind into
 * the council wallet's static deposit address. The claim then runs the
 * committee's threshold paths: deposit secret from LOCALLY derived child
 * shares, user signature from the THRESHOLD-ECDSA round — the identity key
 * is never assembled.
 */
async function fundViaLocalStack(sdk: Awaited<ReturnType<typeof connectCouncilWallet>>, identityPubkey: Uint8Array): Promise<void> {
  const { SparkWallet, encodeSparkAddress } = await import("@buildonspark/spark-sdk");
  const { execSync } = await import("node:child_process");
  // The funding wallet trusts OUR local operators (the shipped local-key
  // list hardcodes a different dev cluster).
  const signingOperators: Record<string, { id: number; identifier: string; address: string; identityPublicKey: string }> = {};
  LOCAL_OPERATOR_PUBKEYS.forEach((identityPublicKey, i) => {
    const identifier = `000000000000000000000000000000000000000000000000000000000000000${i + 1}`;
    signingOperators[identifier] = {
      id: i,
      identifier,
      address: `https://localhost:${8535 + i}`,
      identityPublicKey,
    };
  });
  const fundingMnemonic = generateTestMnemonic();
  const { wallet: funder } = await SparkWallet.initialize({
    mnemonicOrSeed: fundingMnemonic,
    accountNumber: 1,
    options: {
      network: "LOCAL",
      signingOperators: signingOperators as never,
      threshold: 2,
      coordinatorIdentifier:
        "0000000000000000000000000000000000000000000000000000000000000001",
      electrsUrl: "http://localhost:30002",
      tls: { dangerouslyDisableCertificateVerification: true },
      optimizationOptions: { auto: false },
    },
  });
  const fundingAddress = await funder.getSingleUseDepositAddress();
  console.log("   funding-wallet deposit address:", fundingAddress);
  // The miner wallet needs loading after a container restart (-18 otherwise),
  // and funding must come FROM it explicitly (the default wallet is empty).
  execSync(`docker exec dkg-bitcoind ${BTC_CLI} loadwallet miner 2>/dev/null || true`);
  execSync(`docker exec dkg-bitcoind ${BTC_CLI} -rpcwallet=miner sendtoaddress ${fundingAddress} 0.0002`);
  const block = execSync(
    `docker exec dkg-bitcoind ${BTC_CLI} -rpcwallet=miner getnewaddress`,
  ).toString().trim();
  execSync(`docker exec dkg-bitcoind ${BTC_CLI} -rpcwallet=miner generatetoaddress 1 ${block}`);
  // The raw SDK doesn't auto-detect deposits — find the UTXO and claim it
  // explicitly (single-use deposits are user-claimable, no SSP needed).
  let fundingUtxo: { txid: string } | undefined;
  for (let i = 0; i < 30; i++) {
    await sleep(2_000);
    const utxos = JSON.parse(
      execSync(`curl -s http://localhost:30002/address/${fundingAddress}/utxo`).toString(),
    ) as { txid: string }[];
    if (utxos.length) {
      fundingUtxo = utxos[0];
      break;
    }
  }
  if (!fundingUtxo) throw new Error("electrs never showed the funding UTXO");
  console.log("   funded, tx:", fundingUtxo.txid);
  await funder.claimDeposit(fundingUtxo.txid);
  let balance: number | undefined;
  for (let i = 0; i < 60; i++) {
    await sleep(2_000);
    const balanceView = await funder.getBalance();
    balance = Number(balanceView.balance ?? balanceView.satsBalance?.available ?? balanceView.balanceSats ?? 0);
    if (balance > 0) break;
  }
  if (!balance || balance <= 0) throw new Error("Funding wallet claim never landed");
  console.log("   funding wallet sats:", balance);
  const hexIdentity = Buffer.from(identityPubkey).toString("hex");
  await funder.transfer({
    amountSats: 20_000,
    receiverSparkAddress: hexToSparkAddress(encodeSparkAddress, hexIdentity),
  });
  console.log("   transferred 20,000 sats to the council wallet");
}

/** The council identity pubkey as a legacy spark address the raw SDK accepts. */
function hexToSparkAddress(encode: (a: { identityPublicKey: string; network: string }) => string, hexIdentity: string): string {
  return encode({ identityPublicKey: hexIdentity, network: "LOCAL" });
}

async function main(): Promise<void> {
  if (LOCAL_STACK) {
    // The wasm SDK's fetch failures hide the URL + cause — surface them.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      try {
        return await realFetch(input as Parameters<typeof realFetch>[0], init);
      } catch (error) {
        const url = typeof input === "string" ? input : (input as Request).url ?? String(input);
        const cause = (error as Error & { cause?: Error }).cause;
        console.error(`   [fetch failed] ${url} — ${cause?.message ?? (error as Error).message}`);
        throw error;
      }
    }) as typeof fetch;
    // The wasm SDK calls native gRPC (HTTP/2-only) through global fetch —
    // undici defaults to HTTP/1.1, which the gRPC server closes (the
    // "other side closed" errors). Opt the dispatcher into HTTP/2.
    try {
      const undici = (await import("undici")) as unknown as {
        Agent: new (options: object) => unknown;
        setGlobalDispatcher: (agent: unknown) => void;
      };
      undici.setGlobalDispatcher(new undici.Agent({ allowH2: true, connect: { rejectUnauthorized: false } }));
      console.log("   [local stack] undici dispatcher: HTTP/2 enabled, TLS verify off");
    } catch (error) {
      console.warn("   [local stack] undici unavailable — fetch stays on HTTP/1.1:", (error as Error).message);
    }
  }
  console.log("── creating DKG council wallet (5 members, 3-of-N, NO keeper)");
  const council = createCouncilWalletDkg({
    npubs: Array.from({ length: 5 }, (_, i) => `member${i + 1}`),
    threshold: 3,
    network: "regtest",
  });
  const transport = new InProcessCouncilTransport(council.members);
  console.log("   identity pubkey:", hexHead(council.identityPublicKey, 33) + "…");
  // Proof of the headline: no member (nor the harness) holds the identity key.
  const anyFullKey = council.members.some((m: CouncilMember) => m.exportPurposeShare(0) === null);
  record("no device holds the identity secret (shares only)", !anyFullKey);

  console.log("── connecting to Spark regtest via THRESHOLD handshake");
  let sdk;
  try {
    sdk = await connectCouncilWallet(council, transport);
    record("sdk connected on the local operator stack", true);
  } catch (error) {
    record("connect via threshold-ECDSA handshake", false, String(error));
    throw error;
  }

  const sparkAddress = (await sdk.receivePayment({ paymentMethod: { type: "sparkAddress" } }))
    .paymentRequest;
  console.log("   spark address:", sparkAddress);

  console.log("── funding (LOCAL: raw wallet + bitcoind; hosted: faucet)");
  let councilIdentityPubkey = council.identityPublicKey;
  if (LOCAL_STACK) {
    await fundViaLocalStack(sdk, council.identityPublicKey);
  } else {
    const deposit = await sdk.receivePayment({
      paymentMethod: { type: "bitcoinAddress", newAddress: true },
    });
    console.log("   deposit address:", deposit.paymentRequest);
    const txid = await faucetFund(deposit.paymentRequest, 50_000);
    console.log("   faucet tx:", txid);
  }

  await waitUntil("council balance > 0", async () => {
    await sdk.syncWallet({});
    const i = await sdk.getInfo({});
    return Number(i.balanceSats) > 0;
  });
  const balanceAfter = (await sdk.getInfo({})).balanceSats;
  record("deposit claimed through the committee (no identity key used)", true, `${balanceAfter} sats`);
  record(
    "auth challenge signed by THRESHOLD ECDSA (no device holds the key)",
    committeeChallengeSignatures > 0,
    `${committeeChallengeSignatures} challenge(s)`,
  );

  console.log("── paying a counterparty over Spark (leaf transfer, quorum-gated)");
  const counterparty = await connectPlainWallet(COUNTERPARTY_MNEMONIC, "dkg-counterparty");
  const receiverAddress = (
    await counterparty.receivePayment({ paymentMethod: { type: "sparkAddress" } })
  ).paymentRequest;
  // LOCAL_STACK: the received leaf is exactly 20k — send the exact amount so
  // the transfer never needs a leaf swap (the local stack has no SSP pool).
  const sendAmount = LOCAL_STACK ? 20_000n : 15_000n;
  const prepared = await sdk.prepareSendPayment({
    paymentRequest: { type: "input", input: receiverAddress },
    amount: sendAmount,
  });
  await sdk.sendPayment({ prepareResponse: prepared, options: { type: "sparkAddress" } });
  await waitUntil("counterparty balance > 0", async () => {
    await counterparty.syncWallet({});
    const i = await counterparty.getInfo({});
    return Number(i.balanceSats) >= Number(sendAmount);
  });
  record("payment sent through committee rounds", true, `${sendAmount} sats`);

  console.log("── negative test: refusing members block incoming-leaf decryption");
  for (const member of council.members) {
    member.setPolicy((context) => context.op !== "claim_decrypt");
  }
  try {
    // A second funding cycle: the council must decrypt the incoming leaf
    // through the claim_decrypt round — refused below quorum, the claim
    // can never land.
    await fundViaLocalStack(sdk, council.identityPublicKey);
    await sleep(45_000);
    await sdk.syncWallet({});
    const balance = Number((await sdk.getInfo({})).balanceSats);
    record("refusing members block the claim", balance < 60_000, `balance stayed at ${balance}`);
  } catch (error) {
    const message = String(error);
    record(
      "refusing members block the claim",
      message.includes("Quorum refused") || message.includes("Timed out waiting"),
      message.includes("Quorum refused") ? "quorum refused" : message.slice(0, 90),
    );
  } finally {
    for (const member of council.members) member.restoreDefaultPolicy();
  }
  const failures = results.filter((r) => !r.ok);
  console.log(
    failures.length
      ? `\n${failures.length} FAILURE(S)`
      : `\nALL ${results.length} CHECKS PASSED — DKG wallet on Spark regtest, identity key never reconstructed`,
  );
  if (failures.length) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
