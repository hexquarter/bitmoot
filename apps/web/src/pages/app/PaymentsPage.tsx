import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import {
  Zap, Bitcoin, Send, Copy, Lock, Unlock, Coins, Receipt, CheckCircle2, ArrowRight,
} from "lucide-react";
import { executeApprovedPayment } from "../../lib/autoPay";
import { payPlatformFee, platformFeeDisplay, feeCommittedByInvoice, netOfFeeUsdb } from "../../lib/fees";
import {
  approvedPaymentProposals, exceedsOperationalCap, orgWalletSeed, paymentMatchesProposal, proposalPaymentMethod,
  recordPaymentExecution, requireApprovedPayment, unlockTreasury, useOrg,
  type PaymentMethod, type ProposalView,
} from "../../lib/org";
import { connectActiveOrgWallet, isCouncilOrg, isCouncilWalletOrg } from "../../lib/council/session";
import {
  createOrgLightningInvoice, getOrgBalances, getOrgTransfers,
  payOrgLightningInvoice, payOrgLightningNet, sendUsdb, withdrawOnchainNet, formatUsdb,
  type OrgBalances, type OrgTransfer,
} from "../../lib/spark";
import { useBtcUsd, satsToUsd } from "../../lib/pricestr";
import { fmtSats, fmtBtc, timeAgo, transferRail } from "../../lib/format";
import { OrgWalletNote } from "../../components/OrgWalletNote";
import { onOrgPayment } from "../../lib/wallet-events";
import { captureEvent } from "../../lib/analytics";

const paymentLabels: Record<PaymentMethod, string> = {
  lightning: "Lightning",
  usdb: "USDB",
  onchain: "On-chain",
};

function proposalAmountLabel(proposal: ProposalView): string {
  if (proposalPaymentMethod(proposal) === "usdb") {
    return proposal.amountUsd != null ? `${Number(proposal.amountUsd).toLocaleString("en-US")} USD` : "amount in address";
  }
  return proposal.amountSats != null ? `${Number(proposal.amountSats).toLocaleString("en-US")} sats` : "amount in invoice";
}

function LockedPayment({ method }: { method: PaymentMethod }) {
  return (
    <div className="rounded-md border border-border bg-bg-elev-2/30 px-5 py-8 text-center">
      <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-primary-dim text-primary">
        <Lock className="h-4 w-4" />
      </div>
      <div className="mt-3 text-sm font-medium">Payments are locked</div>
      <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
        Create a {paymentLabels[method]} payment proposal and collect the required votes. This form unlocks automatically when the proposal passes.
      </p>
      <Link
        to="/app/proposals"
        className="mt-4 inline-flex h-9 items-center gap-2 rounded-md border border-border px-4 text-xs text-primary hover:border-border-bright"
      >
        Review proposals <ArrowRight className="h-3.5 w-3.5" />
      </Link>
    </div>
  );
}

function StatusPill({ status }: { status: string }) {
  const label = status === "completed" ? "SETTLED" : status.toUpperCase();
  const cls =
    status === "completed"
      ? "border-[var(--green)]/40 bg-[var(--green)]/10 text-[var(--green)]"
      : status === "pending"
        ? "border-[var(--yellow)]/40 bg-[var(--yellow)]/10 text-[var(--yellow)]"
        : "border-destructive/40 bg-destructive/10 text-destructive";
  return (
    <span className={"rounded border px-2 py-0.5 font-mono text-[10px] tracking-wider " + cls}>
      {label}
    </span>
  );
}

function TransferHistory({ transfers }: { transfers: OrgTransfer[] }) {
  const btcUsd = useBtcUsd();
  const usd = (sats: bigint) => satsToUsd(sats, btcUsd);
  const railIcon =
    {
      onchain: <Bitcoin className="h-4 w-4 text-primary" />,
      lightning: <Zap className="h-4 w-4 text-[var(--yellow)]" />,
      token: <Coins className="h-4 w-4 text-primary" />,
      spark: <Coins className="h-4 w-4 text-primary" />,
    } as const;
  return (
    <div className="rounded-lg border border-border bg-bg-elev-1/50 overflow-hidden">
      <div className="px-5 py-4 border-b border-border flex items-center justify-between">
        <div className="font-medium flex items-center gap-2"><Receipt className="h-4 w-4 text-muted-foreground" /> Payment history</div>
        <div className="text-[11px] font-mono text-muted-foreground">spark wallet transfers</div>
      </div>
      <div className="divide-y divide-border">
        {transfers.length === 0 && (
          <div className="px-5 py-6 text-sm text-muted-foreground">No transfers yet.</div>
        )}
        {transfers.slice(0, 15).map((t) => {
          const isOut = t.direction === "OUTGOING";
          const rail = transferRail(t.type);
          return (
            <div key={t.id} className="px-5 py-3.5 flex items-center gap-4 hover:bg-bg-elev-2/40 transition">
              <div className="h-9 w-9 shrink-0 rounded-full border border-border bg-bg-elev-2/60 flex items-center justify-center">
                {railIcon[rail]}
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium truncate">
                  {t.destination ? shortDestination(t.destination) : isOut ? "Payment sent" : "Payment received"}
                </div>
                <div className="text-[11px] text-muted-foreground font-mono truncate">
                  {rail === "token" ? "usdb" : rail} · {timeAgo(t.createdAt)} · {t.id.slice(0, 8)}
                </div>
              </div>
              <div className="text-right shrink-0">
                <div className={"text-sm font-mono font-medium " + (isOut ? "" : "text-[var(--green)]")}>
                  {t.token === "USDB"
                    ? `${isOut ? "−" : "+"}${t.usdbAmount ?? "0"} USDB`
                    : t.amount > 0n
                      ? `${isOut ? "−" : "+"}${(Number(t.amount) / 1e8).toFixed(4)} BTC`
                      : "—"}
                </div>
                {t.token !== "USDB" && t.amount > 0n && usd(t.amount) && (
                  <div className="text-[10px] text-muted-foreground font-mono">{usd(t.amount)}</div>
                )}
              </div>
              <StatusPill status={t.status} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function shortDestination(destination: string): string {
  const cleaned = destination.split("?")[0];
  return cleaned.length > 24 ? `${cleaned.slice(0, 14)}…${cleaned.slice(-6)}` : cleaned;
}

type Mode = "lightning" | "usdb" | "onchain";

function RailStat({
  label,
  icon,
  headline,
  sub,
}: {
  label: string;
  icon: React.ReactNode;
  headline: string;
  sub: string;
}) {
  return (
    <div className="rounded-lg border border-border bg-bg-elev-1/50 p-4 space-y-2">
      <div className="flex items-center gap-2 text-[10px] font-mono uppercase tracking-wider text-muted-foreground">
        {icon} {label}
      </div>
      <div className="text-2xl font-mono font-semibold tracking-tight">{headline}</div>
      <div className="text-[11px] font-mono text-muted-foreground">{sub}</div>
    </div>
  );
}

export function PaymentsPage() {
  const org = useOrg();
  const canManage = org.myRole === "admin";
  // Payment history is viewable by every member of a council org: each
  // member's device holds the wallet, so settlement is independently
  // verifiable — no admin in that read path. Legacy orgs keep the
  // admin-only unlock semantics (the wallet seed lives behind the unlock).
  const canViewHistory = canManage || isCouncilOrg();
  const [balances, setBalances] = useState<OrgBalances | null>(null);
  const [transfers, setTransfers] = useState<OrgTransfer[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const [mode, setMode] = useState<Mode>("lightning");
  // lightning pay
  const [invoice, setInvoice] = useState("");
  const [maxFee, setMaxFee] = useState("");
  // lightning receive
  const [recvAmount, setRecvAmount] = useState("");
  const [recvMemo, setRecvMemo] = useState("");
  const [recvInvoice, setRecvInvoice] = useState<string | null>(null);
  // usdb
  const [usdbAddress, setUsdbAddress] = useState("");
  const [usdbAmount, setUsdbAmount] = useState("");
  // on-chain
  const [btcAddress, setBtcAddress] = useState("");
  const [btcAmount, setBtcAmount] = useState("");
  const [selectedProposalId, setSelectedProposalId] = useState("");

  // Rail activity over the last 30 days, for the stat cards. `nowSec`
  // resolves after mount; until then nothing is filtered.
  const [nowSec, setNowSec] = useState<number | null>(null);
  useEffect(() => {
    void Promise.resolve().then(() => setNowSec(Math.floor(Date.now() / 1000)));
  }, []);
  const btcUsd = useBtcUsd();
  const usd = (sats: bigint) => satsToUsd(sats, btcUsd);
  const cutoff = nowSec != null ? nowSec - 30 * 24 * 60 * 60 : Number.POSITIVE_INFINITY;
  const recent = transfers.filter((t) => !t.createdAt || t.createdAt >= cutoff);
  const outOn = (rail: string) =>
    recent.filter((t) => t.direction === "OUTGOING" && transferRail(t.type) === rail);
  const sumSats = (list: OrgTransfer[]) =>
    list.reduce((acc, t) => (t.token === "USDB" ? acc : acc + t.amount), 0n);
  const sumOut = { sats: sumSats(outOn("onchain")), count: outOn("onchain").length };
  const sumIn = { sats: sumSats(recent.filter((t) => t.direction === "INCOMING" && transferRail(t.type) === "lightning")), count: recent.filter((t) => t.direction === "INCOMING" && transferRail(t.type) === "lightning").length };
  const lightningOut = outOn("lightning");
  const sumOutLightning = { sats: sumSats(lightningOut), count: lightningOut.length };
  const usdbOutList = recent.filter((t) => t.direction === "OUTGOING" && t.token === "USDB");
  const usdbOut = usdbOutList.reduce((acc, t) => acc + t.amount, 0n);
  const usdbCount = usdbOutList.length;

  // All outbound payments are authorized by a passed Nostr proposal.
  const approvedProposals = approvedPaymentProposals();
  const approvedForMode = approvedProposals.filter((p) => proposalPaymentMethod(p) === mode);
  const selectedApproved =
    approvedForMode.find((p) => p.id === selectedProposalId) ?? approvedForMode[0] ?? null;
  const feeLabel = selectedApproved
    ? platformFeeDisplay(
        proposalPaymentMethod(selectedApproved),
        selectedApproved.amountSats,
        selectedApproved.amountUsd,
      )
    : null;

  // Start from the exact recipient and amount the council approved. Deferred
  // so relay-driven state updates don't trigger a synchronous render cascade.
  useEffect(() => {
    if (!selectedApproved) return;
    void Promise.resolve().then(() => {
      const recipient = selectedApproved.payee ?? selectedApproved.onchainAddress ?? "";
      if (mode === "lightning") {
        setInvoice(recipient);
        setMaxFee("");
      } else if (mode === "usdb") {
        setUsdbAddress(recipient);
        setUsdbAmount(selectedApproved.amountUsd != null ? String(selectedApproved.amountUsd) : "");
      } else {
        setBtcAddress(recipient);
        setBtcAmount(selectedApproved.amountSats != null ? String(selectedApproved.amountSats) : "");
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedApproved?.id, mode]);

  const refresh = useCallback(async () => {
    if (!canViewHistory) return;
    try {
      const wallet = await connectActiveOrgWallet();
      const [b, txs] = await Promise.all([
        canManage ? getOrgBalances(wallet) : Promise.resolve(null),
        getOrgTransfers(wallet).catch(() => []),
      ]);
      setBalances(b);
      setTransfers(txs);
    } catch (e) {
      // A member of a locked treasury simply has no history to show yet —
      // surface the failure only to admins, for whom it means action.
      if (canManage) toast.error(e instanceof Error ? e.message : String(e));
    }
  }, [canViewHistory, canManage]);

  useEffect(() => {
    // Deferred to a microtask: state updates land outside the effect commit.
    if (org.walletReady) void Promise.resolve().then(refresh);
  }, [org.walletReady, refresh]);

  // Live balance: any settled receive on the wallet refreshes balances and
  // the activity list in place (the toast itself comes from wallet-events).
  useEffect(() => {
    if (!org.walletReady || !canViewHistory) return;
    return onOrgPayment(() => void refresh());
  }, [org.walletReady, canViewHistory, refresh]);
  // Council members: the wallet auto-unlocks on connect (they hold a
  // share), so fetch the history even without an admin's unlock.
  useEffect(() => {
    if (!canManage && canViewHistory) void Promise.resolve().then(refresh);
  }, [canManage, canViewHistory, refresh]);

  const unlock = async () => {
    if (!canManage) return;
    setBusy("unlock");
    try {
      // A founding member who hasn't contributed yet holds no share, so
      // isCouncilOrg() is false — but unlocking must still take the council
      // path: it contributes to the ceremony (and finalizes when complete).
      if (await isCouncilWalletOrg()) {
        const { requireSigner } = await import("../../lib/auth");
        const { unlockCouncilTreasury, openCouncilSession } = await import("../../lib/council/session");
        const s = requireSigner();
        await unlockCouncilTreasury(s);
        await openCouncilSession(s);
        toast.success("Council wallet unlocked — M-of-N session open");
      } else {
        await unlockTreasury();
        toast.success("Treasury unlocked");
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const run = async (key: string, label: string, fn: () => Promise<unknown>) => {
    if (!canManage) return;
    if (!isCouncilOrg() && !orgWalletSeed()) return toast.error("Unlock the treasury first");
    setBusy(key);
    try {
      await fn();
      if (key === "recv") captureEvent("invoice_created");
      toast.success(label);
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  /** Outbound money movement requires a passed proposal and records the payment on Nostr.
   *  The pay() callback returns the payment reference plus what was actually
   *  sent to the recipient, recorded in the execution event so every member
   *  can verify the real transfer. */
  const runApprovedPayment = async (
    key: string,
    label: string,
    recipient: string,
    amount: number | undefined,
    pay: () => Promise<{ reference: string; sentSats?: number; sentUsdb?: number }>,
  ) => {
    if (!canManage) return;
    if (!selectedApproved) return toast.error("A passed payment proposal is required");
    if (!paymentMatchesProposal(selectedApproved, { recipient, amount })) {
      return toast.error("Recipient or amount no longer matches the approved proposal");
    }
    if (!isCouncilOrg() && !orgWalletSeed()) return toast.error("Unlock the treasury first");
    // Hot-wallet cap: large payments settle through the reserve vault instead.
    if (exceedsOperationalCap(mode === "usdb" ? null : selectedApproved.amountSats ?? amount ?? null)) {
      return toast.error(
        "Above the operational cap — settle this through the reserve vault (create an on-chain proposal)",
      );
    }

    setBusy(key);
    try {
      const authorized = requireApprovedPayment(mode, recipient, amount);
      if (authorized.id !== selectedApproved.id) {
        throw new Error("This payment is covered by a different approved proposal");
      }
      const { reference, sentSats, sentUsdb } = await pay();
      try {
        const wallet = await connectActiveOrgWallet();
        await payPlatformFee(
          wallet,
          mode,
          mode === "usdb" ? null : selectedApproved.amountSats ?? amount,
          mode === "usdb" ? amount : null,
        );
      } catch (error) {
        toast.error(
          `Payment sent, but the platform fee failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await recordPaymentExecution(authorized, reference, { sats: sentSats, usdb: sentUsdb });
      captureEvent("payment_executed", { payment_method: mode });
      toast.success(label);
      if (mode === "lightning") setInvoice("");
      else if (mode === "usdb") {
        setUsdbAddress("");
        setUsdbAmount("");
      } else {
        setBtcAddress("");
        setBtcAmount("");
      }
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  /** One-click fallback: submit the approved proposal exactly as voted on. */
  const makePayment = async () => {
    if (!selectedApproved) return;
    setBusy("make");
    try {
      const reference = await executeApprovedPayment(selectedApproved, org.vaultComplete);
      captureEvent("payment_executed", {
        payment_method: proposalPaymentMethod(selectedApproved),
      });
      toast.success(`Payment sent · ${reference.slice(0, 16)}…`);
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const payInvoice = () =>
    selectedApproved &&
    runApprovedPayment("pay", "Invoice paid", invoice.trim(), undefined, async () => {
      const wallet = await connectActiveOrgWallet();
      if (feeCommittedByInvoice(invoice.trim())) {
        // A fixed BOLT-11 invoice commits its own amount — paid as invoiced;
        // the fee is charged on top.
        const paid = await payOrgLightningInvoice(
          wallet,
          invoice.trim(),
          maxFee ? Number(maxFee) : undefined,
          selectedApproved?.amountSats ?? undefined,
        );
        return { reference: paid.id, sentSats: paid.amountSats ?? selectedApproved?.amountSats ?? undefined };
      }
      // A Lightning address lets us set the amount — the recipient gets the
      // approved amount net of the platform fee and the rail's own fee.
      if (selectedApproved?.amountSats == null) throw new Error("The approved proposal has no amount");
      const paid = await payOrgLightningNet(wallet, invoice.trim(), selectedApproved.amountSats);
      return { reference: paid.id, sentSats: paid.sentSats };
    });

  const createInvoice = () =>
    run("recv", "Invoice created", async () => {
      const wallet = await connectActiveOrgWallet();
      const res = await createOrgLightningInvoice(
        wallet,
        Number(recvAmount),
        recvMemo.trim() || undefined,
      );
      setRecvInvoice(res.invoice);
    });

  const sendUsdbTx = () =>
    selectedApproved &&
    runApprovedPayment("usdb", "USDB sent", usdbAddress.trim(), Number(usdbAmount), async () => {
      const wallet = await connectActiveOrgWallet();
      if (selectedApproved?.amountUsd == null) throw new Error("The approved proposal has no USDB amount");
      // Fee deducted from the approved amount — recipient gets the net.
      const net = netOfFeeUsdb(selectedApproved.amountUsd);
      const reference = await sendUsdb(wallet, usdbAddress.trim(), net);
      return { reference, sentUsdb: net };
    });

  const withdraw = () =>
    selectedApproved &&
    runApprovedPayment("onchain", "Withdrawal requested", btcAddress.trim(), Number(btcAmount), async () => {
      const wallet = await connectActiveOrgWallet();
      if (selectedApproved?.amountSats == null) throw new Error("The approved proposal has no amount");
      // Fee and miner fee deducted from the approved amount — recipient gets
      // the net.
      const result = await withdrawOnchainNet(wallet, btcAddress.trim(), selectedApproved.amountSats);
      return { reference: result.id, sentSats: result.sentSats };
    });

  const inputCls =
    "w-full h-10 rounded-md border border-border bg-bg-elev-2/50 px-3 text-sm font-mono focus:outline-none focus:border-primary/60 transition";

  return (
    <div className="space-y-6 max-w-7xl">
      <div className="flex items-end justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl md:text-3xl font-serif italic">Payments</h1>
          <p className="mt-1 text-sm text-muted-foreground">Pay contributors instantly with Lightning, large amounts on-chain.</p>
        </div>
        {canManage && org.walletReady && (
          <button
            onClick={() => document.getElementById("new-payment")?.scrollIntoView({ behavior: "smooth", block: "center" })}
            className="h-10 px-4 rounded-md bg-primary text-primary-foreground font-medium text-sm flex items-center gap-2 hover:opacity-90 transition"
          >
            <Send className="h-4 w-4" /> New payment
          </button>
        )}
        {canManage && !org.walletReady && (
          <button
            onClick={unlock}
            disabled={busy === "unlock"}
            className="h-10 px-4 rounded-md bg-primary text-primary-foreground font-medium text-sm flex items-center gap-2 hover:opacity-90 transition"
          >
            <Unlock className="h-4 w-4" /> {busy === "unlock" ? "Decrypting…" : "Unlock treasury"}
          </button>
        )}
      </div>

      {/* Redundant once the wallet is synced — balances and addresses are live on the page. */}
      {!org.walletReady && <OrgWalletNote org={org} />}

      {canManage && (
        <div
          className={
            "rounded-lg border p-5 flex flex-wrap items-center justify-between gap-4 " +
            (selectedApproved
              ? "border-[var(--green)]/30 bg-[var(--green)]/10"
              : "border-[var(--yellow)]/30 bg-[var(--yellow)]/10")
          }
        >
          <div className="flex min-w-0 items-start gap-3">
            {selectedApproved ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--green)]" />
            ) : (
              <Lock className="mt-0.5 h-4 w-4 shrink-0 text-[var(--yellow)]" />
            )}
            <div className="min-w-0">
              <div className="text-sm font-medium">
                {selectedApproved ? `${paymentLabels[mode]} payment approved` : "Payments are locked"}
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {selectedApproved
                  ? `Authorized by “${selectedApproved.title}” · ${proposalAmountLabel(selectedApproved)}. Submitted automatically when the proposal passes${feeLabel ? ` · ${feeLabel}` : ""} — use the button below if it did not go through.`
                  : `A passed ${paymentLabels[mode]} proposal is required before funds can move.`}
              </div>
              {approvedForMode.length > 0 && (
                <select
                  value={selectedApproved?.id ?? ""}
                  onChange={(e) => setSelectedProposalId(e.target.value)}
                  className="mt-3 h-9 max-w-full rounded-md border border-border bg-bg-elev-2/60 px-3 text-xs text-foreground focus:outline-none focus:border-primary/60"
                >
                  {approvedForMode.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title} · {proposalAmountLabel(p)}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2">
            {selectedApproved && (
              <button
                type="button"
                onClick={makePayment}
                disabled={busy === "make"}
                className="h-9 px-4 rounded-md bg-primary text-primary-foreground text-xs font-medium flex items-center gap-2 hover:opacity-90 transition disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" /> {busy === "make" ? "Sending…" : "Make the payment"}
              </button>
            )}
            <Link
              to="/app/proposals"
              className="h-9 px-4 rounded-md border border-border text-xs text-primary hover:border-border-bright transition flex items-center gap-2"
            >
              Review proposals <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>
        </div>
      )}

      {!canManage && (
        <div className="rounded-lg border border-border bg-bg-elev-1/50 p-5 text-sm text-muted-foreground flex items-start gap-3">
          <Lock className="h-4 w-4 mt-0.5 text-primary shrink-0" />
          <div>
            Payments are read-only for members. Every payment needs an approved proposal; admins can execute it
            only after it passes.
          </div>
        </div>
      )}

      {!canManage && canViewHistory && transfers.length > 0 && (
        <TransferHistory transfers={transfers} />
      )}

      {org.dissolved && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/[0.06] p-5 text-sm text-muted-foreground">
          <span className="text-destructive font-medium">This organization is dissolved.</span> No payments can be
          proposed, approved or executed. The record remains on the relays.
        </div>
      )}

      {canManage && !org.walletReady && (
        <div className="rounded-lg border border-border bg-bg-elev-1/50 p-5 text-sm text-muted-foreground flex items-start gap-3">
          <Lock className="h-4 w-4 mt-0.5 text-primary shrink-0" />
          <div>
            The treasury is locked. Unlock it to view balances; payments also need a passed proposal.
          </div>
        </div>
      )}

      {canManage && org.walletReady && (
        <>
          {/* Rail activity, last 30 days — the mock's stat cards. */}
          <div className="grid md:grid-cols-3 gap-4">
            <RailStat
              label="On-chain (30d)"
              icon={<Bitcoin className="h-3.5 w-3.5 text-primary" />}
              headline={usd(sumOut.sats) ?? `${fmtSats(sumOut.sats)} sats`}
              sub={`${sumOut.count} transaction${sumOut.count === 1 ? "" : "s"}${sumOut.sats > 0n ? ` · ₿ ${fmtBtc(sumOut.sats)}` : ""}`}
            />
            <RailStat
              label="Lightning (30d)"
              icon={<Zap className="h-3.5 w-3.5 text-[var(--yellow)]" />}
              headline={usd(sumIn.sats + sumOutLightning.sats) ?? `${fmtSats(sumIn.sats + sumOutLightning.sats)} sats`}
              sub={`${sumIn.count + sumOutLightning.count} zap${sumIn.count + sumOutLightning.count === 1 ? "" : "s"} · ₿ ${fmtBtc(sumIn.sats + sumOutLightning.sats)}`}
            />
            <RailStat
              label="USDB (30d)"
              icon={<Coins className="h-3.5 w-3.5 text-primary" />}
              headline={`$${formatUsdb(usdbOut)}`}
              sub={`${usdbCount} payment${usdbCount === 1 ? "" : "s"}${balances ? ` · balance ${formatUsdb(balances.usdb)} USDB` : ""}`}
            />
          </div>

          <TransferHistory transfers={transfers} />

          <div id="new-payment" className="rounded-lg border border-border bg-bg-elev-1/50 overflow-hidden scroll-mt-24">
            <div className="flex items-center gap-1 px-2 pt-2 border-b border-border flex-wrap">
              {(
                [
                  ["lightning", "Lightning", Zap],
                  ["usdb", "USDB send", Coins],
                  ["onchain", "On-chain withdraw", Bitcoin],
                ] as const
              ).map(([key, label, Icon]) => (
                <button
                  key={key}
                  onClick={() => setMode(key)}
                  className={
                    "h-9 px-4 rounded-t-md text-xs font-mono uppercase tracking-wider flex items-center gap-2 border-b-2 -mb-px transition " +
                    (mode === key
                      ? "border-primary text-foreground bg-bg-elev-2/60"
                      : "border-transparent text-muted-foreground hover:text-foreground")
                  }
                >
                  <Icon className="h-3.5 w-3.5" /> {label}
                </button>
              ))}
            </div>

            <div className="p-5 space-y-4">
              {mode === "lightning" && (
                <>
                  {selectedApproved ? (
                    <div>
                      <label className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">Pay a BOLT-11 invoice</label>
                      <div className="mt-1.5 flex gap-2">
                        <input value={invoice} onChange={(e) => setInvoice(e.target.value)} placeholder="lnbc…" className={inputCls} />
                        <button
                          onClick={payInvoice}
                          disabled={busy === "pay" || !invoice.trim()}
                          className="h-10 px-4 shrink-0 rounded-md bg-primary text-primary-foreground text-sm font-medium flex items-center gap-2 hover:opacity-90 transition disabled:opacity-50"
                        >
                          <Send className="h-4 w-4" /> {busy === "pay" ? "Paying…" : "Pay"}
                        </button>
                      </div>
                      <div className="mt-2">
                        <input value={maxFee} onChange={(e) => setMaxFee(e.target.value)} placeholder="max fee (sats, optional)" className={inputCls} />
                      </div>
                      <p className="mt-2 text-[11px] text-muted-foreground-2">
                        The invoice was filled from the approved proposal. Changing it will block the payment.
                      </p>
                    </div>
                  ) : (
                    <LockedPayment method="lightning" />
                  )}

                  <div className="pt-4 border-t border-border">
                    <label className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">Create an invoice (receive)</label>
                    <div className="mt-1.5 flex gap-2 flex-wrap">
                      <input value={recvAmount} onChange={(e) => setRecvAmount(e.target.value)} placeholder="amount (sats)" className={inputCls + " flex-1 min-w-32"} />
                      <input value={recvMemo} onChange={(e) => setRecvMemo(e.target.value)} placeholder="memo (optional)" className={inputCls + " flex-1 min-w-32"} />
                      <button
                        onClick={createInvoice}
                        disabled={busy === "recv" || !recvAmount.trim()}
                        className="h-10 px-4 shrink-0 rounded-md border border-border text-sm hover:border-border-bright transition disabled:opacity-50"
                      >
                        {busy === "recv" ? "Creating…" : "Create invoice"}
                      </button>
                    </div>
                    {recvInvoice && (
                      <div className="mt-3 rounded-md border border-border bg-bg-elev-2/50 p-3">
                        <div className="font-mono text-[11px] break-all select-all">{recvInvoice}</div>
                        <button
                          onClick={() => {
                            navigator.clipboard?.writeText(recvInvoice);
                            toast.success("Copied to clipboard");
                          }}
                          className="mt-2 text-xs text-primary hover:underline flex items-center gap-1"
                        >
                          <Copy className="h-3 w-3" /> Copy invoice
                        </button>
                      </div>
                    )}
                  </div>
                </>
              )}

              {mode === "usdb" && (
                selectedApproved ? (
                  <div className="space-y-3 max-w-xl">
                    <div>
                      <label className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">Recipient spark address</label>
                      <input value={usdbAddress} onChange={(e) => setUsdbAddress(e.target.value)} placeholder="sp1p… or tsp1p…" className={inputCls} />
                    </div>
                    <div>
                      <label className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">Amount (USD)</label>
                      <input value={usdbAmount} onChange={(e) => setUsdbAmount(e.target.value)} placeholder="420.00" inputMode="decimal" className={inputCls} />
                    </div>
                    <button
                      onClick={sendUsdbTx}
                      disabled={busy === "usdb" || !usdbAddress.trim() || !usdbAmount.trim()}
                      className="h-10 px-4 rounded-md bg-primary text-primary-foreground text-sm font-medium flex items-center gap-2 hover:opacity-90 transition disabled:opacity-50"
                    >
                      <Send className="h-4 w-4" /> {busy === "usdb" ? "Sending…" : "Send USDB"}
                    </button>
                    <p className="text-[11px] text-muted-foreground-2">
                      Recipient and amount come from the approved proposal. Changing them will block the payment.
                    </p>
                  </div>
                ) : (
                  <LockedPayment method="usdb" />
                )
              )}

              {mode === "onchain" && (
                selectedApproved ? (
                  <div className="space-y-3 max-w-xl">
                    <div>
                      <label className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">Bitcoin address</label>
                      <input value={btcAddress} onChange={(e) => setBtcAddress(e.target.value)} placeholder="bc1…" className={inputCls} />
                    </div>
                    <div>
                      <label className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">Amount (sats)</label>
                      <input value={btcAmount} onChange={(e) => setBtcAmount(e.target.value)} placeholder="100000" inputMode="numeric" className={inputCls} />
                    </div>
                    <button
                      onClick={withdraw}
                      disabled={busy === "onchain" || !btcAddress.trim() || !btcAmount.trim()}
                      className="h-10 px-4 rounded-md bg-primary text-primary-foreground text-sm font-medium flex items-center gap-2 hover:opacity-90 transition disabled:opacity-50"
                    >
                      <Send className="h-4 w-4" /> {busy === "onchain" ? "Requesting…" : "Withdraw on-chain"}
                    </button>
                    <p className="text-[11px] text-muted-foreground-2">
                      Recipient and amount come from the approved proposal. Changing them will block the payment.
                      Cooperative exit from Spark to L1 uses the default FAST speed; fees are quoted by the network.
                    </p>
                  </div>
                ) : (
                  <LockedPayment method="onchain" />
                )
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
