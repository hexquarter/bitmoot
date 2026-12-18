import { toast } from "sonner";
import { getOrgWallet, paymentToOrgTransfer, type OrgTransfer } from "./spark.ts";
import type { BreezSdk, SdkEvent } from "@breeztech/breez-sdk-spark/web";

/**
 * Live incoming payments from the org wallet, powered by the Breez SDK's
 * event stream — no polling on the Spark side. One subscription is shared
 * by the whole app: pages register handlers for live balance/activity
 * updates, and the toast fires here so a payment lands visibly wherever
 * the admin happens to be.
 */

const handlers = new Set<(transfer: OrgTransfer) => void>();
/** Seen payment ids — the SDK can replay succeeded events on reconnect. */
const seen = new Set<string>();
let attachedWallet: BreezSdk | null = null;
let listenerId: string | null = null;

/** Register a handler for incoming payments. Returns its unsubscribe. The
 *  handler runs for every receive the wallet settles while the subscription
 *  is live; re-register when the wallet reconnects (walletReady flips). */
export function onOrgPayment(handler: (transfer: OrgTransfer) => void): () => void {
  handlers.add(handler);
  void attach();
  return () => {
    handlers.delete(handler);
  };
}

/** Make sure the SDK event stream is attached — called by the app shell so
 *  toasts fire on every page while the org wallet is unlocked, not just on
 *  treasury/payments. */
export function ensureOrgPaymentStream(): void {
  void attach();
}

async function attach(): Promise<void> {
  const wallet = getOrgWallet();
  if (!wallet || wallet === attachedWallet) return;
  if (attachedWallet && listenerId != null) {
    void attachedWallet.removeEventListener(listenerId).catch(() => undefined);
  }
  attachedWallet = wallet;
  try {
    listenerId = await wallet.addEventListener({ onEvent });
  } catch {
    attachedWallet = null;
    listenerId = null;
  }
}

async function onEvent(e: SdkEvent): Promise<void> {
  if (e.type !== "paymentSucceeded") return;
  const payment = e.payment;
  if (payment.paymentType !== "receive") return;
  if (seen.has(payment.id)) return;
  seen.add(payment.id);
  if (seen.size > 200) {
    // Bounded memory: once full, drop the oldest half.
    const stale = [...seen].slice(0, 100);
    for (const id of stale) seen.delete(id);
  }

  const transfer = paymentToOrgTransfer(payment);
  if (transfer.status !== "completed" && transfer.status !== "pending") return;
  toast.success(
    transfer.token === "USDB"
      ? `Treasury received ${transfer.usdbAmount ?? "?"} USDB`
      : `Treasury received ${Number(transfer.amount).toLocaleString("en-US")} sats`,
  );
  for (const handler of handlers) {
    try {
      handler(transfer);
    } catch (err) {
      console.error("[wallet-events] handler failed", err);
    }
  }
}
