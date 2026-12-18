import type { BreezSdk, OnchainConfirmationSpeed, Payment } from "@breeztech/breez-sdk-spark/web";
import { feeCommittedByInvoice, netOfFeeSats, netOfFeeUsdb } from "./fees-math.ts";
import { isOrgAdmin } from "./org.ts";
import { getSettings } from "./settings.ts";

/**
 * Org wallet service backed by Breez SDK Nodeless (Spark + Lightning).
 *
 * Council orgs (default for new orgs) connect through the M-of-N council
 * signer: every fund-moving operation needs live quorum over Nostr. Legacy
 * orgs keep the seed path (same wallet seed decrypted from the NIP-44
 * wallet share). The storage directory is derived per org, so members and
 * orgs never mix local wallet state.
 */

/** USDB token identifier on Spark mainnet (6 decimals). */
export const USDB_TOKEN_ID = "btkn1xgrvjwey5ngcagvap2dzzvsy4uk8ua9x69k82dwvt5e7ef9drm9qztux87";
export const USDB_DECIMALS = 6;

/** All members must use this account number for the org wallet. */
export function orgAccountNumber(network: "MAINNET" | "REGTEST"): number {
  return network === "MAINNET" ? 1 : 0;
}

type BreezModule = typeof import("@breeztech/breez-sdk-spark/web");

let breezPromise: Promise<BreezModule> | null = null;
let cachedWallet: BreezSdk | null = null;
let cachedKey = "";

/** Load the WASM SDK only when the treasury is opened, not on app startup. */
function loadBreez(): Promise<BreezModule> {
  if (!breezPromise) {
    breezPromise = import("@breeztech/breez-sdk-spark/web").then(async (breez) => {
      await breez.default();
      return breez;
    });
  }
  return breezPromise;
}

export function getOrgWallet(): BreezSdk | null {
  return cachedWallet;
}

/** Wallet writes are admin-only even if a member somehow holds the seed. */
function requireWalletAdmin(): void {
  if (!isOrgAdmin()) {
    throw new Error("Only organization administrators can manage the org wallet");
  }
}

export async function disconnectOrgWallet(): Promise<void> {
  const wallet = cachedWallet;
  cachedWallet = null;
  cachedKey = "";
  if (wallet) {
    try {
      await wallet.disconnect();
    } catch {
      // Ignore shutdown errors; the local cache is already cleared.
    }
  }
}

/**
 * Connect (or return the cached) Breez wallet for the current org. The wallet
 * is derived from its own seed — deliberately separate from the org identity
 * seed — so it can be rotated without touching the org's npub or history.
 */
export interface CouncilConnectOptions {
  /** The M-of-N council signer bound to this device's session. */
  sparkSigner: unknown;
  /** The Breez-layer signer over the session's identity material. */
  breezSigner: unknown;
  /** Storage namespace for the council wallet. */
  storageDir: string;
}

/**
 * Connects a COUNCIL org wallet: no seed exists on this device — signing is
 * delegated to the committee signer, whose fund-moving operations open
 * M-of-N quorum rounds over Nostr.
 */
export async function connectCouncilOrgWallet(
  orgPubkey: string,
  options: CouncilConnectOptions,
): Promise<BreezSdk> {
  const { network } = getSettings();
  const breezApiKey = import.meta.env.VITE_BREEZ_API_KEY?.trim();
  const key = `council:${network}:${orgPubkey}`;
  if (cachedWallet && cachedKey === key) return cachedWallet;

  const breez = await loadBreez();
  const config = breez.defaultConfig(network === "MAINNET" ? "mainnet" : "regtest");
  if (breezApiKey) config.apiKey = breezApiKey;

  const builder = breez.SdkBuilder.newWithSigner(
    config,
    options.breezSigner as never,
    options.sparkSigner as never,
  );
  cachedWallet = await (await builder.withDefaultStorage(options.storageDir)).build();
  cachedKey = key;
  return cachedWallet;
}

export async function connectOrgWallet(orgPubkey: string, walletSeed: string): Promise<BreezSdk> {
  const { network } = getSettings();
  const breezApiKey = import.meta.env.VITE_BREEZ_API_KEY?.trim();
  const key = `${network}:${orgPubkey}:${walletSeed}`;
  if (cachedWallet && cachedKey === key) return cachedWallet;

  const breez = await loadBreez();
  const config = breez.defaultConfig(network === "MAINNET" ? "mainnet" : "regtest");
  if (breezApiKey) config.apiKey = breezApiKey;

  const builder = breez.SdkBuilder.new(config, { type: "mnemonic", mnemonic: walletSeed }).withAccountNumber(
    orgAccountNumber(network),
  );
  const withStorage = await builder.withDefaultStorage(`bitmoot-${orgPubkey.slice(0, 16)}`);
  cachedWallet = await withStorage.build();
  cachedKey = key;
  return cachedWallet;
}

/**
 * Best-effort local wallet storage cleanup for an org: disconnects the
 * cached wallet and deletes the SDK's local databases (IndexedDB on web,
 * directories under the storage root in Node). Keys are gone anyway after
 * removal — this clears the leftover state.
 */
export async function deleteOrgWalletStorage(orgPubkey: string): Promise<void> {
  await disconnectOrgWallet();
  const prefixes = [`bitmoot-${orgPubkey.slice(0, 16)}`, `bitmoot-council-${orgPubkey.slice(0, 16)}`];
  try {
    if (typeof indexedDB !== "undefined" && indexedDB.databases) {
      const databases = await indexedDB.databases();
      for (const db of databases) {
        const name = db.name ?? "";
        if (prefixes.some((p) => name.startsWith(p))) {
          await new Promise<void>((resolve) => {
            const req = indexedDB.deleteDatabase(name);
            req.onsuccess = () => resolve();
            req.onerror = () => resolve();
            req.onblocked = () => resolve();
          });
        }
      }
    }
  } catch {
    /* best effort: the keys are already gone, leftover state is inert */
  }
}

export interface OrgBalances {
  sats: bigint;
  satsOwned: bigint;
  satsIncoming: bigint;
  usdb: bigint;
}

export async function getOrgBalances(wallet: BreezSdk): Promise<OrgBalances> {
  const info = await wallet.getInfo({});
  const sats = BigInt(info.balanceSats);
  const usdb = info.tokenBalances.get(USDB_TOKEN_ID)?.balance ?? 0n;
  return { sats, satsOwned: sats, satsIncoming: 0n, usdb };
}

export async function getOrgSparkAddress(wallet: BreezSdk): Promise<string> {
  const res = await wallet.receivePayment({ paymentMethod: { type: "sparkAddress" } });
  return res.paymentRequest;
}

export async function getOrgStaticDepositAddress(wallet: BreezSdk): Promise<string> {
  const res = await wallet.receivePayment({
    paymentMethod: { type: "bitcoinAddress", newAddress: false },
  });
  return res.paymentRequest;
}

export interface OrgLightningAddress {
  address: string;
  username: string;
}

/** The org wallet's Lightning address (LUD-16, interoperable with any wallet), if registered. */
export async function getOrgLightningAddress(wallet: BreezSdk): Promise<OrgLightningAddress | null> {
  const info = await wallet.getLightningAddress();
  if (!info) return null;
  return { address: info.lightningAddress, username: info.username };
}

/** Suggest a username for the org's Lightning address from the org name. */
export function suggestLightningUsername(orgName: string): string {
  const slug = orgName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return slug || "treasury";
}

/** Register a Lightning address for the org wallet. Admin-only. */
export async function registerOrgLightningAddress(
  wallet: BreezSdk,
  username: string,
): Promise<OrgLightningAddress> {
  requireWalletAdmin();
  const clean = username.toLowerCase().replace(/[^a-z0-9-]+/g, "").slice(0, 32);
  if (!clean) throw new Error("Choose a username for the lightning address");
  const info = await wallet.registerLightningAddress({
    username: clean,
    description: "BitMoot treasury",
  });
  return { address: info.lightningAddress, username: info.username };
}

/**
 * Deletes the org's Lightning address association (LUD-16). Used when an org
 * is dissolved or deliberately detaches its address — after this the address
 * stops resolving for the wallet.
 */
export async function deleteOrgLightningAddress(wallet: BreezSdk): Promise<void> {
  await wallet.deleteLightningAddress();
}

export async function createOrgLightningInvoice(
  wallet: BreezSdk,
  amountSats: number,
  memo?: string,
): Promise<{ invoice: string; id: string; expiresAt?: string }> {
  requireWalletAdmin();
  const res = await wallet.receivePayment({
    paymentMethod: {
      type: "bolt11Invoice",
      description: memo?.trim() || "BitMoot treasury",
      amountSats: Math.max(1, Math.round(amountSats)),
    },
  });
  return { invoice: res.paymentRequest, id: "", expiresAt: undefined };
}

export interface LightningPaymentResult {
  id: string;
  /** Best-effort resolved amount, used to compute the platform fee. */
  amountSats: number | null;
}

export async function payOrgLightningInvoice(
  wallet: BreezSdk,
  invoice: string,
  maxFeeSats?: number,
  amountSats?: number,
): Promise<LightningPaymentResult> {
  requireWalletAdmin();
  const prepared = await wallet.prepareSendPayment({
    paymentRequest: { type: "input", input: invoice.trim() },
    // Amountless BOLT-11 invoices need the amount approved in the proposal.
    ...(amountSats != null && amountSats > 0
      ? { amount: BigInt(Math.round(amountSats)) }
      : {}),
  });
  if (maxFeeSats !== undefined && prepared.paymentMethod.type === "bolt11Invoice") {
    const method = prepared.paymentMethod;
    const feeSats = method.lightningFeeSats + (method.sparkTransferFeeSats ?? 0);
    if (feeSats > maxFeeSats) throw new Error(`Estimated fee (${feeSats} sats) is above your limit`);
  }
  const result = await wallet.sendPayment({
    prepareResponse: prepared,
    options: { type: "bolt11Invoice", preferSpark: true },
  });

  let resolvedAmount: number | null = null;
  if (
    prepared.paymentMethod.type === "bolt11Invoice" &&
    prepared.paymentMethod.invoiceDetails.amountMsat != null
  ) {
    resolvedAmount = Math.round(prepared.paymentMethod.invoiceDetails.amountMsat / 1000);
  } else if (prepared.amount != null) {
    resolvedAmount = Number(prepared.amount);
  }
  return { id: result.payment.id, amountSats: resolvedAmount };
}

export async function sendUsdb(
  wallet: BreezSdk,
  receiverSparkAddress: string,
  amount: number,
): Promise<string> {
  requireWalletAdmin();
  const tokenAmount = BigInt(Math.round(amount * 10 ** USDB_DECIMALS));
  const prepared = await wallet.prepareSendPayment({
    paymentRequest: { type: "input", input: receiverSparkAddress.trim() },
    tokenIdentifier: USDB_TOKEN_ID,
    amount: tokenAmount,
  });
  const result = await wallet.sendPayment({
    prepareResponse: prepared,
    options: { type: "sparkAddress" },
  });
  return result.payment.id;
}

/**
 * Send sats to another Spark wallet (used by treasury rotation and
 * Spark-address payments).
 *
 * Partial-send guardrail: Spark leaf swaps for change route through an SSP,
 * which custody the in-flight swap. We surface the prepared quote so the
 * caller can confirm the fee/ssp implication before sending; funding exact
 * amounts avoids the swap entirely.
 */
export async function sendSatsToSparkAddress(
  wallet: BreezSdk,
  receiverSparkAddress: string,
  amountSats: number,
): Promise<string> {
  requireWalletAdmin();
  const prepared = await wallet.prepareSendPayment({
    paymentRequest: { type: "input", input: receiverSparkAddress.trim() },
    amount: BigInt(Math.round(amountSats)),
  });
  // Surface the prepared quote's fee to the caller's log: a large conversion
  // fee here is the visible signature of an SSP-mediated leaf swap.
  const feeSats = prepared.conversionEstimate?.fee;
  if (feeSats != null && feeSats > 0n) {
    console.info(
      `[spark] prepared send of ${amountSats} sats: fee ${feeSats} sats` +
        (feeSats > BigInt(Math.round(amountSats * 0.05)) ? " (>5% — likely an SSP leaf swap)" : ""),
    );
  }
  const result = await wallet.sendPayment({
    prepareResponse: prepared,
    options: { type: "sparkAddress" },
  });
  return result.payment.id;
}

export async function withdrawOnchain(
  wallet: BreezSdk,
  onchainAddress: string,
  amountSats: number,
  speed: OnchainConfirmationSpeed = "fast",
): Promise<string> {
  requireWalletAdmin();
  const prepared = await wallet.prepareSendPayment({
    paymentRequest: { type: "input", input: onchainAddress.trim() },
    amount: BigInt(Math.round(amountSats)),
  });
  const result = await wallet.sendPayment({
    prepareResponse: prepared,
    options: { type: "bitcoinAddress", confirmationSpeed: speed },
  });
  return result.payment.id;
}

/** UI-neutral transfer shape so pages don't depend on SDK types. */
export interface OrgTransfer {
  id: string;
  type: string;
  status: string;
  amount: bigint;
  direction: "INCOMING" | "OUTGOING";
  createdAt: number;
  /** "USDB" for stablecoin movements, "token" for other BTKN transfers. */
  token: string | null;
  /** The USDB-formatted amount for stablecoin movements. */
  usdbAmount: string | null;
  /** Destination when the payment record carries it (lightning invoice,
   *  on-chain withdraw address) — null for plain Spark/token transfers. */
  destination: string | null;
}

export async function getOrgTransfers(wallet: BreezSdk, limit = 25): Promise<OrgTransfer[]> {
  const res = await wallet.listPayments({ limit, sortAscending: false });
  return res.payments.map(paymentToOrgTransfer);
}

/** UI-neutral mapping of one SDK payment record. Exported for the live
 *  event stream, which delivers the same Payment objects. */
export function paymentToOrgTransfer(payment: Payment): OrgTransfer {
  const details = payment.details;
  const tokenDetails = details?.type === "token" ? details : null;
  const isUsdb = tokenDetails?.metadata?.identifier === USDB_TOKEN_ID;
  const destination =
    details?.type === "lightning" ? details.invoice
    : details?.type === "withdraw" ? details.destinationAddress
    : details?.type === "spark" ? details.invoiceDetails?.invoice ?? null
    : null;
  return {
    id: payment.id,
    type: payment.method,
    status: payment.status,
    amount: payment.amount,
    direction: payment.paymentType === "receive" ? "INCOMING" : "OUTGOING",
    createdAt: payment.timestamp,
    token: tokenDetails ? (isUsdb ? "USDB" : "token") : null,
    usdbAmount: isUsdb ? formatUsdb(payment.amount) : null,
    destination,
  };
}

/** Format a USDB bigint amount for display (6 decimals). */
export function formatUsdb(amount: bigint): string {
  const units = 10 ** USDB_DECIMALS;
  const whole = amount / BigInt(units);
  const frac = (amount % BigInt(units)).toString().padStart(USDB_DECIMALS, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/* ── on-device execution cross-check ─────────────────────────────────────
 * Every signer can settle the question "was THIS approved request paid?"
 * from their own device: the execution event binds the proposal to a Spark
 * payment id, and each signer's device holds the org wallet, so the actual
 * transfer is fetchable straight from the payment network — no relay or
 * admin in that path. This helper matches the two and asserts the claims
 * the transfer record actually carries. */

/** The pieces of a decrypted proposal the check asserts against. */
export interface PaymentExecutionClaims {
  method?: string;
  /** Invoice / Spark address / on-chain address approved by the proposal. */
  payee?: string;
  amountSats?: number;
  amountUsd?: number;
  /** The payment reference recorded in the Kind.Execution event. */
  executionReference?: string;
}

/** One assertion: `ok: false` fails the check, `ok: null` = not checkable. */
export interface ExecutionCheckLine {
  label: string;
  ok: boolean | null;
  note?: string;
}

export interface ExecutionCheck {
  /** The Spark payment id checked against the wallet history. */
  reference: string;
  /** The matching wallet transfer, when present in this device's history. */
  transfer: OrgTransfer | null;
  /** true when every checkable claim held (uncheckable ones don't fail it). */
  verified: boolean;
  checks: ExecutionCheckLine[];
}

/**
 * Matches the execution reference against this device's own wallet history
 * and asserts amount/direction/status/payee. Returns null when there is
 * nothing to check (no execution recorded). A Bitcoin-layer txid (vault
 * spend) is surfaced as not-checkable — its receipt lives on-chain.
 */
export async function verifyPaymentExecution(
  wallet: BreezSdk,
  claims: PaymentExecutionClaims,
): Promise<ExecutionCheck | null> {
  const reference = (claims.executionReference ?? "").trim();
  if (!reference) return null;

  const transfers = await getOrgTransfers(wallet, 100);
  let transfer = transfers.find((t) => t.id === reference) ?? null;
  if (!transfer) {
    // Older than the history window — the SDK can fetch a payment by id.
    try {
      const res = await wallet.getPayment({ paymentId: reference });
      transfer = paymentToOrgTransfer(res.payment);
    } catch {
      transfer = null; // genuinely unknown to this wallet
    }
  }
  const isBitcoinTxid = /^[0-9a-f]{64}$/i.test(reference);

  const checks: ExecutionCheckLine[] = [];

  if (transfer) {
    checks.push({ label: "in your wallet history", ok: true });
    checks.push({
      label: "outgoing",
      ok: transfer.direction === "OUTGOING",
      note: transfer.direction,
    });
    checks.push(amountCheck(claims, transfer));
    checks.push(statusCheck(transfer));
    checks.push(payeeCheck(claims, transfer));
  } else if (isBitcoinTxid) {
    // Vault spends record a Bitcoin txid, not a Spark payment id — that
    // receipt is verified on-chain (explorer), not against the wallet.
    checks.push({
      label: "on-chain transaction",
      ok: null,
      note: "Bitcoin-layer spend — verify via the explorer link",
    });
  } else {
    checks.push({
      label: "in your wallet history",
      ok: false,
      note: "not found — pending settlement, or a reference that isn't this wallet's",
    });
    checks.push({ label: "settled", ok: null, note: "no transfer to check yet" });
  }

  const verified = !checks.some((c) => c.ok === false);
  return { reference, transfer, verified, checks };
}

function amountCheck(claims: PaymentExecutionClaims, transfer: OrgTransfer): ExecutionCheckLine {
  const label = "amount matches the proposal";
  if (claims.method === "usdb") {
    if (claims.amountUsd == null) return { label, ok: null, note: "amount not recorded in the proposal" };
    // The fee is deducted from the approved amount: the recipient transfer
    // is the proposal amount NET of the fee (the fee goes out separately to
    // the platform address). Same units formula the sender used (sendUsdb).
    const expected = BigInt(Math.round(netOfFeeUsdb(claims.amountUsd) * 10 ** USDB_DECIMALS));
    return {
      label: "amount matches the proposal (net of fee)",
      ok: transfer.amount === expected,
      note: formatUsdb(transfer.amount),
    };
  }
  if (claims.method === "lightning" && claims.amountSats == null) {
    return { label, ok: null, note: "amount was fixed by the invoice itself" };
  }
  if (claims.amountSats == null) return { label, ok: null, note: "amount not recorded in the proposal" };
  // A fixed BOLT-11 invoice commits its own amount — it cannot be
  // short-paid, so it is checked at full face value. Every other rail
  // carries the proposal amount net of the protocol fee.
  const expected = feeCommittedByInvoice(claims.payee ?? "")
    ? BigInt(Math.round(claims.amountSats))
    : BigInt(Math.round(netOfFeeSats(claims.amountSats)));
  return {
    label: expected === BigInt(Math.round(claims.amountSats)) ? label : "amount matches the proposal (net of fee)",
    ok: transfer.amount === expected,
    note: `${Number(transfer.amount).toLocaleString("en-US")} sats`,
  };
}

function statusCheck(transfer: OrgTransfer): ExecutionCheckLine {
  if (transfer.status === "completed") return { label: "settled", ok: true };
  return {
    label: "settled",
    ok: false,
    note: transfer.status === "pending" ? "still pending on the network" : `status: ${transfer.status}`,
  };
}

function payeeCheck(claims: PaymentExecutionClaims, transfer: OrgTransfer): ExecutionCheckLine {
  const label = "payee matches";
  const expected = (claims.payee ?? "").trim();
  if (!expected) return { label, ok: null, note: "no payee recorded in the proposal" };
  if (!transfer.destination) {
    // Spark-address and token transfers don't carry the destination in the
    // payment record — the payment-id match is the receipt there.
    return { label, ok: null, note: "not carried in the transfer record — matched by payment id" };
  }
  return {
    label,
    ok: transfer.destination.trim().toLowerCase() === expected.toLowerCase(),
  };
}
