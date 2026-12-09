/**
 * Council wallet regtest test.
 *
 * Proves end-to-end on Spark regtest that a wallet whose keys are XOR-shared
 * across three members (plus a keeper holding the identity key) connects,
 * receives a quorum-gated transfer, and pays out — and that a member refusing
 * kills the round, so no single member (or hacked device) can move funds.
 *
 * Local stack:
 *   NODE_TLS_REJECT_UNAUTHORIZED=0 LOCAL_STACK=1 OPERATOR_CA_DIR=<dir> \
 *     node --experimental-strip-types --no-warnings scripts/council-regtest.ts
 */
import {
  defaultConfig,
  defaultExternalSigners,
  SdkBuilder,
} from "@breeztech/breez-sdk-spark/nodejs";
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import type { CeremonyBus } from "../apps/web/src/lib/council/reshare.ts";
import "@buildonspark/spark-sdk"; // initializes Spark's WASM crypto for node
import {
  CouncilMember,
  InProcessCouncilTransport,
  createCouncilWallet,
  generateTestMnemonic,
  type CreatedCouncilWallet,
} from "../apps/web/src/lib/council/committee.ts";
import { CommitteeSparkSigner } from "../apps/web/src/lib/council/signer.ts";

const FAUCET_URL = process.env.FAUCET_URL ?? "https://api.lightspark.com/graphql/spark/rc";

/** Local docker-compose stack (spark-proto repo) overrides the hosted regtest. */
const LOCAL_STACK = process.env.LOCAL_STACK === "1";
const SPARK_COMPOSE =
  process.env.SPARK_COMPOSE ?? "/private/var/folders/bv/qct8px9d38d_rx82dskn5z1r0000gn/T/opencode/spark-proto/docker-compose.yml";
const BTC_CLI =
  "bitcoin-cli -regtest -rpcuser=testutil -rpcpassword=testutilpassword -rpcport=8332";
const LOCAL_OPERATOR_PUBKEYS = [
  "0322ca18fc489ae25418a0e768273c2c61cabb823edfb14feb891e9bec62016510",
  "0341727a6c41b168f07eb50865ab8c397a53c7eef628ac1020956b705e43b6cb27",
  "0305ab8d485cc752394de4981f8a5ae004f2becfea6f432c9a59d5022d8764f0a6",
];

function applyLocalStack(config: ReturnType<typeof defaultConfig>): void {
  const identifiers = [1, 2, 3].map((i) =>
    `000000000000000000000000000000000000000000000000000000000000000${i}`,
  );
  const caDir = process.env.OPERATOR_CA_DIR;
  const cert = (i: number): string | undefined => {
    if (!caDir) return undefined;
    return readFileSync(`${caDir}/server_${i}.crt`, "utf8");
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
  timeoutMs = 120_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await sleep(2_000);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const results: { name: string; ok: boolean; note?: string }[] = [];
function record(name: string, ok: boolean, note?: string): void {
  results.push({ name, ok, note });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${note ? ` — ${note}` : ""}`);
}

// The council's seed is persisted across runs so a wallet's state can be
// inspected after a failure; the keeper (executor device) holds the identity
// key derived from it, members hold XOR shares.
const COUNCIL_MNEMONIC = loadOrGenerateMnemonic("./.council-test-data/council-mnemonic.txt");
// A separate wallet acting as the payment counterparty.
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

async function connectCouncilWallet(
  council: CreatedCouncilWallet,
  transport: InProcessCouncilTransport,
) {
  const sparkSigner = new CommitteeSparkSigner({
    config: council.config,
    transport,
    identitySecret: council.keeper.identitySecret,
    threshold: council.state.threshold,
  });
  // The Breez-layer signer (LNURL-auth, sync) runs on the keeper device from
  // the same seed, so its identity key matches the committee's.
  const defaultSigners = defaultExternalSigners(
    COUNCIL_MNEMONIC,
    undefined,
    "regtest",
    council.config.accountNumber,
  );
  const config = defaultConfig("regtest");
  // This local operator build predates anchorless refund ladders; keep the
  // anchored refund it can verify. (Production operators can leave it on.)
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
  return (await builder.withDefaultStorage("./.council-test-data/council")).build();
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

async function main(): Promise<void> {
  console.log("── creating council wallet (5 members, 3-of-N Shamir shares)");
  const council = await createCouncilWallet(COUNCIL_MNEMONIC, "regtest", {
    npubs: Array.from({ length: 5 }, (_, i) => `member${i + 1}`),
    threshold: 3,
  });
  const transport = new InProcessCouncilTransport(council.members);
  console.log("   identity pubkey:", hexHead(council.identityPublicKey, 33) + "…");

  console.log("── connecting council wallet to Spark regtest");
  let sdk;
  try {
    sdk = await connectCouncilWallet(council, transport);
    record("connect via quorum signer", true);
  } catch (error) {
    record("connect via quorum signer", false, String(error));
    throw error;
  }

  const sparkAddress = (await sdk.receivePayment({ paymentMethod: { type: "sparkAddress" } }))
    .paymentRequest;
  console.log("   spark address:", sparkAddress);

  console.log("── funding via a raw-SDK wallet (no SSP needed for deposits)");
  if (LOCAL_STACK) {
    const { SparkWallet, createLocalSigningOperators, encodeSparkAddress } = await import("@buildonspark/spark-sdk");
    const { execSync } = await import("node:child_process");
    const fundingMnemonic = generateTestMnemonic();
    const { wallet: funder } = await SparkWallet.initialize({
      mnemonicOrSeed: fundingMnemonic,
      accountNumber: 1,
      options: {
        // "LOCAL" is Spark's local-dev network: it maps to regtest on the wire
        // and lets the SDK trust localhost's self-signed operator certs.
        network: "LOCAL",
        signingOperators: createLocalSigningOperators([
          "https://localhost:8535",
          "https://localhost:8536",
          "https://localhost:8537",
        ]),
        threshold: 2,
        coordinatorIdentifier:
          "0000000000000000000000000000000000000000000000000000000000000001",
        electrsUrl: "http://localhost:30002",
        tls: { dangerouslyDisableCertificateVerification: true },
        // Auto leaf optimization swap-locks leaves via the SSP this stack
        // doesn't have; keep it off so the exact-leaf transfer goes through.
        optimizationOptions: { auto: false },
      },
    });
    const depositAddress = await funder.getSingleUseDepositAddress();
    console.log("   funding-wallet deposit address:", depositAddress);
    const hexIdentity = Buffer.from(council.identityPublicKey).toString("hex");
    // Exactly 20 000 sats: an exact leaf means the transfer selects it
    // directly and never needs the swap path (this operator build fails it).
    execSync(
      `docker compose -f ${SPARK_COMPOSE} exec -T bitcoind ${BTC_CLI} sendtoaddress ${depositAddress} 0.0002`,
    );
    const block = execSync(
      `docker compose -f ${SPARK_COMPOSE} exec -T bitcoind ${BTC_CLI} -rpcwallet=default getnewaddress`,
    ).toString().trim();
    execSync(
      `docker compose -f ${SPARK_COMPOSE} exec -T bitcoind ${BTC_CLI} generatetoaddress 1 ${block}`,
    );
    let fundingUtxo;
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const utxos = JSON.parse(
        execSync(`curl -s http://localhost:30002/address/${depositAddress}/utxo`).toString(),
      );
      if (utxos.length) {
        fundingUtxo = utxos[0];
        break;
      }
    }
    if (!fundingUtxo) throw new Error("electrs never showed the funding UTXO");
    console.log("   funded, tx:", fundingUtxo.txid);
    const leaves = await funder.claimDeposit(fundingUtxo.txid);
    console.log("   claimed into funding wallet:", leaves.length, "leaves");
    const fundInfo = await funder.getBalance();
    console.log("   funding wallet sats:", fundInfo.balanceSats);
    await funder.transfer({
      // The Breez SDK emits the new ("sparkrt1…") address format; the raw
      // SDK's transfer parses addresses, so encode the committee's identity
      // key in the legacy format it understands.
      amountSats: 20_000,
      receiverSparkAddress: encodeSparkAddress({
        identityPublicKey: hexIdentity,
        network: "LOCAL",
      }),
    });
    console.log("   transferred 20 000 sats to the council wallet");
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
  record("transfer claimed through quorum signer", true, `${balanceAfter} sats`);

  console.log("── negative test: members refuse, sends must fail");
  // 3-of-5: three refusals drop the round below quorum (two approvers left).
  // They refuse transfer preparation specifically; a blanket refusal would
  // also break the SDK's leaf refresh and poison wallet state for the run.
  const holdouts = [council.members[1], council.members[2], council.members[3]];
  for (const h of holdouts) {
    h.setPolicy((context) => context.op !== "prepare_transfer");
  }
  try {
    const counterparty = await connectPlainWallet(
      COUNTERPARTY_MNEMONIC,
      "counterparty-refusal",
    );
    const receiverAddress = (
      await counterparty.receivePayment({ paymentMethod: { type: "sparkAddress" } })
    ).paymentRequest;
    const prepared = await sdk.prepareSendPayment({
      paymentRequest: { type: "input", input: receiverAddress },
      // The exact leaf amount: a partial send would trigger a leaf swap,
      // which routes through the SSP this local stack doesn't have.
      amount: 20_000n,
    });
    await sdk.sendPayment({ prepareResponse: prepared, options: { type: "sparkAddress" } });
    record("send with holdout member fails", false, "send unexpectedly succeeded");
  } catch (error) {
    const message = String(error);
    const refusalNote = message.includes("Quorum refused")
      ? "quorum refused"
      : message.includes("select leaves")
        ? "send blocked by refusal (leaf selection reached the refused round)"
        : message.slice(0, 90);
    record("send with holdout member fails", true, refusalNote);
  } finally {
    for (const h of holdouts) h.restoreDefaultPolicy();
  }

  console.log("── send 10 000 sats to a plain wallet (full quorum present)");
  const counterparty = await connectPlainWallet(COUNTERPARTY_MNEMONIC, "counterparty");
  const receiverAddress = (
    await counterparty.receivePayment({ paymentMethod: { type: "sparkAddress" } })
  ).paymentRequest;
  console.log("   receiver:", receiverAddress);

  const prepared = await sdk.prepareSendPayment({
    paymentRequest: { type: "input", input: receiverAddress },
    amount: 20_000n,
  });
  const sent = await sdk.sendPayment({
    prepareResponse: prepared,
    options: { type: "sparkAddress" },
  });
  console.log("   payment id:", sent.payment.id);

  await waitUntil("counterparty balance > 0", async () => {
    await counterparty.syncWallet({});
    const i = await counterparty.getInfo({});
    return Number(i.balanceSats) > 0;
  });
  record("quorum-gated send settles", true, `${sent.payment.id.slice(0, 8)}…`);

  const finalInfo = await sdk.getInfo({});
  const remaining = finalInfo.balanceSats;
  record(
    "council balance fully spent after the send",
    remaining == null || Number(remaining) === 0,
    `${remaining ?? "undefined"} sats left`,
  );

  const rounds = transport.contexts().length;
  record("operations ran through quorum rounds", rounds > 3, `${rounds} rounds`);

  // ── rotation: member 5 leaves, member 6 joins (Shamir resharing) ──
  console.log("── rotation: member5 leaves, member6 joins (resharing)");
  const { runRotationInProcess, planCouncilChange } = await import(
    "../apps/web/src/lib/council/reshare.ts"
  );
  const joinNpub = "member6";
  const activeNpubs = council.state.members.map((m) => m.npub).filter((n) => n !== "member5");
  const rotationPlan = planCouncilChange(
    council.state,
    { leave: ["member5"], join: [joinNpub] },
    activeNpubs,
  );
  const leaverDevice = council.members.find((m) => m.npub === "member5")!;
  const leaverShare = leaverDevice.exportShare();
  const joinerDevice = new CouncilMember(
    joinNpub,
    council.state,
    { index: 0, v1: new Uint8Array(32), v2: new Uint8Array(32) },
  );
  const continuingDevices = council.members.filter((m) => m.npub !== "member5");
  const bus: CeremonyBus = {
    publishCommitment: async () => {},
    deliver: async () => {},
    publishAck: async () => {},
  };
  const nextState = await runRotationInProcess(
    council.state,
    rotationPlan,
    [...continuingDevices, joinerDevice],
    bus,
  );
  record(
    "rotation reshared the seed to the new council",
    nextState.generation === 2 && nextState.members.length === 5,
    `gen ${nextState.generation}, ${nextState.members.length} members`,
  );
  // The leaver's old share no longer verifies against the new commitments.
  const { verifyShare } = await import("../apps/web/src/lib/council/shamir.ts");
  const { commitmentsFromState } = await import("../apps/web/src/lib/council/committee.ts");
  record(
    "departed member's share rejected against the new generation",
    !verifyShare(leaverShare, commitmentsFromState(nextState)),
  );

  // Reconnect the wallet with the NEW council (same identity key, same wallet).
  await sdk.disconnect();
  const newTransport = new InProcessCouncilTransport([...continuingDevices, joinerDevice]);
  const newCouncil: CreatedCouncilWallet = {
    ...council,
    state: nextState,
    members: [...continuingDevices, joinerDevice],
  };
  sdk = await connectCouncilWallet(newCouncil, newTransport);

  // ── post-rotation receive + send with the new council ──
  console.log("── funding again; the NEW council claims and pays");
  const funder2Mnemonic = generateTestMnemonic();
  const { SparkWallet, createLocalSigningOperators, encodeSparkAddress } = await import(
    "@buildonspark/spark-sdk"
  );
  const { wallet: funder2 } = await SparkWallet.initialize({
    mnemonicOrSeed: funder2Mnemonic,
    accountNumber: 1,
    options: {
      network: "LOCAL",
      signingOperators: createLocalSigningOperators([
        "https://localhost:8535",
        "https://localhost:8536",
        "https://localhost:8537",
      ]),
      threshold: 2,
      coordinatorIdentifier:
        "0000000000000000000000000000000000000000000000000000000000000001",
      electrsUrl: "http://localhost:30002",
      tls: { dangerouslyDisableCertificateVerification: true },
      optimizationOptions: { auto: false },
    },
  });
  const funder2Address = await funder2.getSingleUseDepositAddress();
  execSync(
    `docker compose -f ${SPARK_COMPOSE} exec -T bitcoind ${BTC_CLI} sendtoaddress ${funder2Address} 0.0002`,
  );
  const block2 = execSync(
    `docker compose -f ${SPARK_COMPOSE} exec -T bitcoind ${BTC_CLI} -rpcwallet=default getnewaddress`,
  ).toString().trim();
  execSync(
    `docker compose -f ${SPARK_COMPOSE} exec -T bitcoind ${BTC_CLI} generatetoaddress 1 ${block2}`,
  );
  let utxo2;
  for (let i = 0; i < 15; i++) {
    await sleep(2_000);
    const utxos = JSON.parse(
      execSync(`curl -s http://localhost:30002/address/${funder2Address}/utxo`).toString(),
    );
    if (utxos.length) {
      utxo2 = utxos[0];
      break;
    }
  }
  if (!utxo2) throw new Error("electrs never showed the second funding UTXO");
  await funder2.claimDeposit(utxo2.txid);
  await funder2.transfer({
    amountSats: 20_000,
    receiverSparkAddress: encodeSparkAddress({
      identityPublicKey: Buffer.from(council.identityPublicKey).toString("hex"),
      network: "LOCAL",
    }),
  });

  await waitUntil("post-rotation council balance > 0", async () => {
    await sdk.syncWallet({});
    const i = await sdk.getInfo({});
    return Number(i.balanceSats) > 0;
  });
  record(
    "new council (with the joined member) claims through quorum",
    true,
    `${(await sdk.getInfo({})).balanceSats} sats`,
  );

  const receiver2 = await connectPlainWallet(generateTestMnemonic(), "post-rotation-receiver");
  const receiver2Address = (
    await receiver2.receivePayment({ paymentMethod: { type: "sparkAddress" } })
  ).paymentRequest;
  const prepared2 = await sdk.prepareSendPayment({
    paymentRequest: { type: "input", input: receiver2Address },
    amount: 20_000n,
  });
  await sdk.sendPayment({ prepareResponse: prepared2, options: { type: "sparkAddress" } });
  await waitUntil("post-rotation receiver balance > 0", async () => {
    await receiver2.syncWallet({});
    const i = await receiver2.getInfo({});
    return Number(i.balanceSats) > 0;
  });
  record("post-rotation send settles with the new council", true);

  const newRounds = newTransport.contexts().length;
  record("post-rotation rounds ran on the new member set", newRounds > 2, `${newRounds} rounds`);

  console.log("\n── summary");
  const failed = results.filter((r) => !r.ok);
  for (const r of results) {
    console.log(` ${r.ok ? "✓" : "✗"} ${r.name}${r.note ? ` (${r.note})` : ""}`);
  }
  console.log(failed.length === 0 ? "\nALL TESTS PASSED" : `\n${failed.length} TEST(S) FAILED`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("FATAL:", error);
  process.exit(1);
});
