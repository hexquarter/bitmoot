import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import {
  ArrowUpRight, ArrowDownRight, Copy, ExternalLink, Shield, Zap, Lock, Unlock, RefreshCw, Flame, Send,
} from "lucide-react";
import { useOrg, unlockTreasury, sweepExcessToVault, updateTreasuryPolicy, advanceVaultMigration, proposeConfigChange } from "../../lib/org";
import { connectActiveOrgWallet, isCouncilWalletOrg } from "../../lib/council/session";
import type { CouncilState } from "../../lib/council/committee";
import {
  getOrgBalances, getOrgStaticDepositAddress, getOrgTransfers, getOrgSparkAddress,
  getOrgLightningAddress, registerOrgLightningAddress, suggestLightningUsername, formatUsdb,
  type OrgBalances, type OrgTransfer, type OrgLightningAddress,
} from "../../lib/spark";
import { onOrgPayment } from "../../lib/wallet-events";
import { fetchAddressBalance, fetchUtxos, explorerUiBase } from "../../lib/vault";
import { ReceivePanel } from "../../components/ReceivePanel";
import { useBtcUsd, satsToUsd } from "../../lib/pricestr";
import { OrgWalletNote } from "../../components/OrgWalletNote";
import { DkgCeremonyPanel, DkgCheckingCard, DkgRepairPanel } from "../../components/DkgCeremonyPanel";

/** The reserve vault is L1-only and has no event stream: poll its balance
 *  at a calm cadence (paused while the tab is hidden). */
const VAULT_POLL_MS = 30_000;

function fmtSats(n: bigint): string {
  return Number(n).toLocaleString("en-US");
}

/** ₿ display with trailing zeros trimmed — 284700000 sats → "2.847". */
function fmtBtc(n: bigint): string {
  return (Number(n) / 1e8).toFixed(4).replace(/\.?0+$/, "");
}

function timeAgo(epochSeconds: number): string {
  if (!epochSeconds) return "";
  const secs = Math.max(0, Math.floor(Date.now() / 1000) - epochSeconds);
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function copy(text: string) {
  navigator.clipboard?.writeText(text);
  toast.success("Copied to clipboard");
}

/** Quorum failures are retryable by nature: the round completes the moment
 *  the missing member's device unlocks. Retry a few times in place instead
 *  of dead-ending — with a fresh backoff so a stale cached wallet from a
 *  failed attempt is never reused. */
const QUORUM_FAILURE = /Quorum refused|council round|threshold|members must have the app open/i;
async function connectWithQuorumRetry(
  onProgress: (label: string) => void,
  attempts = 4,
): Promise<Awaited<ReturnType<typeof connectActiveOrgWallet>>> {
  for (let i = 1; ; i++) {
    try {
      // A failed build never populates the wallet cache, so a retry
      // genuinely reconnects; a cached wallet from a previous successful
      // connect is reused directly.
      return await connectActiveOrgWallet(onProgress);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (i >= attempts || !QUORUM_FAILURE.test(message)) throw e;
      onProgress(`Waiting for the other council member — retrying in 15s (attempt ${i + 1}/${attempts})`);
      await new Promise((r) => setTimeout(r, 15_000));
    }
  }
}

export function TreasuryPage() {
  const org = useOrg();
  const canManage = org.myRole === "admin";
  const [balances, setBalances] = useState<OrgBalances | null>(null);
  const [depositAddress, setDepositAddress] = useState<string | null>(null);
  const [sparkAddress, setSparkAddress] = useState<string | null>(null);
  const [lightningAddr, setLightningAddr] = useState<OrgLightningAddress | null>(null);
  const [lnUsername, setLnUsername] = useState("");
  const [transfers, setTransfers] = useState<OrgTransfer[]>([]);
  const [vaultBalance, setVaultBalance] = useState<bigint | null>(null);
  const [utxoCount, setUtxoCount] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [capInput, setCapInput] = useState("");
  const [showReceive, setShowReceive] = useState(false);
  const [dkgPending, setDkgPending] = useState(false);
  const [dkgChecking, setDkgChecking] = useState(true);
  const [walletExists, setWalletExists] = useState<boolean | undefined>(undefined);
  const [unlockStep, setUnlockStep] = useState<string | null>(null);
  /** Quorum-blocked connect: the async round is legitimately waiting for
   *  the other member — shown as a gate with a manual Connect, never as an
   *  endless spinner. */
  const [walletGate, setWalletGate] = useState<{ firstTime: boolean } | null>(null);
  const [thresholdInput, setThresholdInput] = useState("");
  /** BTC/USD from the signed PriceStr feed — null until a verified event arrives. */
  const btcUsd = useBtcUsd();
  const usd = (sats: bigint) => satsToUsd(sats, btcUsd);

  const hotCap = org.config?.hotCapSats;

  useEffect(() => {
    setCapInput(hotCap != null ? String(hotCap) : "");
  }, [hotCap]);

  const currentThreshold = org.config?.threshold;
  useEffect(() => {
    setThresholdInput(currentThreshold != null ? String(currentThreshold) : "");
  }, [currentThreshold]);

  const proposeThreshold = async () => {
    if (!canManage) return;
    const value = Number(thresholdInput.replace(/[,\s]/g, ""));
    setBusy("threshold");
    try {
      await proposeConfigChange(
        { action: "setThreshold", threshold: Number.isFinite(value) ? value : 0 },
        `Change vault threshold to ${Number.isFinite(value) ? value : 0}`,
      );
      toast.success("Threshold proposal published — applies automatically when it passes");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const sessionFlagKey = `bitmoot.walletsession.${org.orgPubkey ?? ""}`;
  const sessionEstablishedBefore = (): boolean => {
    try { return localStorage.getItem(sessionFlagKey) === "1"; } catch { return false; }
  };

  const refresh = useCallback(async (opts?: { auto?: boolean }) => {
    if (!canManage) return;
    setBusy("refresh");
    try {
      // Council orgs: connects through the M-of-N session (a round opens it
      // on demand). Legacy orgs: the seed path. The progress callback drives
      // the status line — after a page refresh this re-opens the session
      // silently, so the steps must stay visible.
      // AUTO (page load): a short retry — the round is ASYNC, so a solo
      // session legitimately pends until the other member next comes
      // online. Spinning forever on load is worse than handing the state
      // back with a Connect button.
      const wallet = await connectWithQuorumRetry(
        (label) => setUnlockStep(label),
        opts?.auto ? 2 : 4,
      );
      try { localStorage.setItem(sessionFlagKey, "1"); } catch { /* private mode */ }
      setWalletGate(null);
      const [b, deposit, spark, lnAddr, txs] = await Promise.all([
        getOrgBalances(wallet),
        getOrgStaticDepositAddress(wallet),
        getOrgSparkAddress(wallet).catch(() => null),
        getOrgLightningAddress(wallet).catch(() => null),
        getOrgTransfers(wallet).catch(() => []),
      ]);
      setBalances(b);
      setDepositAddress(deposit);
      setSparkAddress(spark);
      setLightningAddr(lnAddr);
      setLnUsername((current) => current || suggestLightningUsername(org.config?.name ?? ""));
      setTransfers(txs);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (/Round pending|Quorum refused|members must have/i.test(message)) {
        // Expected async state, not an error: hand back a clear gate.
        setWalletGate({ firstTime: !sessionEstablishedBefore() });
      } else {
        toast.error(message);
      }
    } finally {
      setBusy(null);
      setUnlockStep(null);
    }
  }, [canManage, org.config?.name, sessionFlagKey]);

  useEffect(() => {
    // Deferred to a microtask: state updates land outside the effect commit.
    // Council orgs: a held share is enough — the session opens on demand.
    if (org.walletReady && !walletGate) void Promise.resolve().then(() => refresh({ auto: true }));
  }, [org.walletReady, refresh, walletGate]);

  // Live incoming payments: the shared wallet-events subscription (Breez SDK
  // event stream) fires the toast; here we just pull the fresh balance and
  // activity list into the page.
  useEffect(() => {
    if (!org.walletReady || !canManage) return;
    return onOrgPayment(() => void refresh({ auto: true }));
  }, [org.walletReady, canManage, refresh]);

  // Pending founding ceremony? Show the DKG panel for creators and members
  // alike until the wallet exists. Both relay checks run in parallel; the
  // repair panel reuses the wallet result instead of re-querying.
  useEffect(() => {
    // Deferred to a microtask: state updates land outside the effect commit.
    void Promise.resolve().then(async () => {
      try {
        if (org.walletReady || !org.orgPubkey) {
          setDkgPending(false);
          setWalletExists(undefined);
          return;
        }
        const signer = (await import("../../lib/auth")).getAuth().signer;
        if (!signer) return;
        const session = await import("../../lib/council/session");
        const [pending, wallet] = await Promise.all([
          session.hasPendingDkgCeremony(signer.pubkey),
          session.hasCouncilWallet(org.orgPubkey),
        ]);
        // A published wallet config means the ceremony is DONE — old
        // announcement events stay on the relays forever and would otherwise
        // keep the ceremony panel (and its finalize retry) looping.
        setDkgPending(pending && !wallet);
        setWalletExists(wallet);
        console.info("[bitmoot] treasury dkg state:", { pending, wallet, walletReady: org.walletReady });
      } catch {
        setDkgPending(false);
        setWalletExists(undefined);
      } finally {
        setDkgChecking(false);
      }
    });
  }, [org.walletReady, org.orgPubkey]);

  const vaultAddress = org.vault?.address;
  useEffect(() => {
    if (!vaultAddress) return;
    // The L1 vault has no event stream — poll the on-chain balance API at a
    // calm cadence. The loop pauses while the tab is hidden so a forgotten
    // background tab doesn't hammer the endpoint, and a re-visible tab
    // refreshes immediately instead of waiting for the next tick.
    let stopped = false;
    const fetch = () => {
      if (stopped || document.hidden) return;
      fetchAddressBalance(vaultAddress)
        .then((b) => { if (!stopped) setVaultBalance(b); })
        .catch(() => { if (!stopped) setVaultBalance(null); });
      fetchUtxos(vaultAddress)
        .then((u) => { if (!stopped) setUtxoCount(u.length); })
        .catch(() => { if (!stopped) setUtxoCount(0); });
    };
    fetch();
    const interval = setInterval(fetch, VAULT_POLL_MS);
    const onVisibility = () => { if (!document.hidden) fetch(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [vaultAddress]);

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
        const signer = requireSigner();
        await unlockCouncilTreasury(signer, setUnlockStep);
        await openCouncilSession(signer, setUnlockStep);
        toast.success("Council wallet unlocked — M-of-N session open");
      } else {
        await unlockTreasury();
        toast.success("Treasury unlocked");
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      setUnlockStep(null);
    }
  };

  const saveCap = async () => {
    if (!canManage) return;
    const value = Number(capInput.replace(/[,\s]/g, ""));
    setBusy("cap");
    try {
      await updateTreasuryPolicy(Number.isFinite(value) ? value : 0);
      toast.success(hotCap != null ? "Operational cap updated" : "Operational cap set");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const sweep = async () => {
    if (!canManage) return;
    setBusy("sweep");
    try {
      const result = await sweepExcessToVault();
      if (result) {
        toast.success(`Swept ${fmtSats(BigInt(result.sweptSats))} sats to the reserve vault`);
        await refresh();
      } else {
        toast.info("Nothing to sweep — the hot wallet is within its cap");
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const registerLnAddress = async () => {
    if (!canManage) return toast.error("Unlock the treasury first");
    setBusy("lnaddr");
    try {
      const wallet = await connectActiveOrgWallet();
      const registered = await registerOrgLightningAddress(wallet, lnUsername);
      setLightningAddr(registered);
      toast.success(`Lightning address registered: ${registered.address}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const removeLnAddress = async () => {
    if (!canManage) return toast.error("Unlock the treasury first");
    setBusy("lnaddr-del");
    try {
      const wallet = await connectActiveOrgWallet();
      const { deleteOrgLightningAddress } = await import("../../lib/spark");
      await deleteOrgLightningAddress(wallet);
      setLightningAddr(null);
      toast.success("Lightning address removed — it no longer resolves for this wallet");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  /** The unified transaction list: last 30 days, newest first. `nowSec`
   *  resolves after mount — rendering filters nothing until it lands. */
  const [nowSec, setNowSec] = useState<number | null>(null);
  useEffect(() => {
    void Promise.resolve().then(() => setNowSec(Math.floor(Date.now() / 1000)));
  }, []);
  const recentTransfers = transfers.filter(
    (t) => !t.createdAt || nowSec == null || t.createdAt >= nowSec - 30 * 24 * 60 * 60,
  );
  const [councilInfo, setCouncilInfo] = useState<CouncilState | null>(null);
  useEffect(() => {
    let active = true;
    if (!org.councilWallet) {
      setCouncilInfo(null);
      return;
    }
    void (async () => {
      try {
        const { requireSigner } = await import("../../lib/auth");
        const { fetchCouncilState } = await import("../../lib/council/session");
        const state = await fetchCouncilState(requireSigner().pubkey, org.orgPubkey!);
        if (active) setCouncilInfo(state);
      } catch {
        if (active) setCouncilInfo(null);
      }
    })();
    return () => {
      active = false;
    };
  }, [org.councilWallet, org.orgPubkey, org.walletReady]);
  const total = (balances?.sats ?? 0n) + (vaultBalance ?? 0n);
  const excess = balances && hotCap != null ? balances.sats - BigInt(hotCap) : 0n;

  const retiredVaults = org.config?.retiredVaults ?? [];
  const retiredKey = retiredVaults.map((r) => r.address).join(",");
  const [retiredBalances, setRetiredBalances] = useState<Record<string, bigint | null>>({});
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(async () => {
      const out: Record<string, bigint | null> = {};
      for (const address of retiredKey ? retiredKey.split(",") : []) {
        try {
          out[address] = await fetchAddressBalance(address);
        } catch {
          out[address] = null;
        }
      }
      if (active) setRetiredBalances(out);
    });
    return () => {
      active = false;
    };
  }, [retiredKey]);

  const sweepRetired = async (address: string) => {    if (!canManage) return;
    setBusy(`retired:${address}`);
    try {
      const message = await advanceVaultMigration(address);
      toast.success(message);
      // Re-check balances after a possible broadcast
      try {
        setRetiredBalances((current) => ({ ...current, [address]: null }));
        const fresh = await fetchAddressBalance(address);
        setRetiredBalances((current) => ({ ...current, [address]: fresh }));
      } catch {
        /* keep previous */
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-6 max-w-7xl">
      <div className="flex items-end justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl md:text-3xl font-serif italic">Treasury</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Self-custodial. No bridges. {org.config?.threshold ?? "M"}-of-{org.config?.vaultSigners.length ?? "N"} multisig vault.
          </p>
        </div>
        {canManage ? (
          org.walletReady ? (
            <button
              onClick={() => void refresh()}
              disabled={busy === "refresh"}
              className="h-10 px-4 rounded-md border border-border bg-bg-elev-2/50 text-sm flex items-center gap-2 hover:border-border-bright transition"
            >
              <RefreshCw className={"h-4 w-4 " + (busy === "refresh" ? "animate-spin" : "")} /> Refresh
            </button>
          ) : (
            <button
              onClick={unlock}
              disabled={busy === "unlock"}
              className="h-10 px-4 rounded-md bg-primary text-primary-foreground font-medium text-sm flex items-center gap-2 hover:opacity-90 transition"
            >
              <Unlock className="h-4 w-4" /> {busy === "unlock" ? "Decrypting…" : "Unlock treasury"}
            </button>
          )
        ) : (
          <span className="rounded-md border border-border bg-bg-elev-2/50 px-3 py-2 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
            Read only
          </span>
        )}
      </div>

      {dkgPending && <DkgCeremonyPanel onReady={() => { setDkgPending(false); setWalletExists(true); }} />}

      {!dkgPending && canManage && !org.walletReady && org.orgPubkey && (
        dkgChecking ? (
          <DkgCheckingCard />
        ) : (
          <DkgRepairPanel pending={false} walletExists={walletExists} onStarted={() => setDkgPending(true)} />
        )
      )}

      {unlockStep && <DkgCheckingCard label={unlockStep} tag="COUNCIL WALLET" />}

      {!unlockStep && walletGate && (
        <div className="rounded-lg border border-[var(--yellow)]/30 bg-[var(--yellow)]/[0.05] p-5">
          <div className="text-sm font-medium flex items-center gap-2">
            <Lock className="h-4 w-4 text-[var(--yellow)]" /> Wallet session needs the council
          </div>
          <p className="mt-1.5 text-xs text-muted-foreground max-w-2xl">
            {walletGate.firstTime
              ? "This device has never opened the council wallet: the first handshake is a 2-of-2 round — both members need the app open once. After that, this device connects on its own."
              : "Your wallet session is re-establishing. Rounds are asynchronous — the round is open on the relays and completes the moment the other member next comes online, no coordination needed."}
          </p>
          <button
            onClick={() => { setWalletGate(null); void refresh(); }}
            disabled={busy === "refresh"}
            className="mt-3 h-9 px-4 rounded-md border border-border bg-bg-elev-2/50 text-sm flex items-center gap-2 hover:border-border-bright transition disabled:opacity-50"
          >
            <RefreshCw className={"h-3.5 w-3.5 " + (busy === "refresh" ? "animate-spin" : "")} />
            {busy === "refresh" ? "Connecting…" : "Connect now"}
          </button>
        </div>
      )}

      {/* The shared-wallet note matters before the wallet is synced — once
          the wallet is ready the hero card shows everything it repeated. */}
      {!dkgPending && !org.walletReady && <OrgWalletNote org={org} />}

      {!canManage && (
        <div className="rounded-lg border border-border bg-bg-elev-1/50 p-5 text-sm text-muted-foreground flex items-start gap-3">
          <Lock className="h-4 w-4 mt-0.5 text-primary shrink-0" />
          <div>
            Members see the shared wallet and vault publicly. Only administrators unlock the Breez wallet to view
            live balances and transfers. To move funds, submit a proposal instead.
          </div>
        </div>
      )}

      {org.dissolved && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/[0.06] p-5 text-sm text-muted-foreground">
          <span className="text-destructive font-medium">This organization is dissolved.</span> The record is
          read-only: no new proposals, votes or payments. The Lightning address no longer resolves. Balances below
          are historical. You can remove the org from this device in Settings.
        </div>
      )}

      {canManage && !org.walletReady && (
        <div className="rounded-lg border border-border bg-bg-elev-1/50 p-5 text-sm text-muted-foreground flex items-start gap-3">
          <Lock className="h-4 w-4 mt-0.5 text-primary shrink-0" />
          <div>
            {org.councilWallet
              ? "The council wallet is locked. Unlocking verifies your M-of-N share against the council commitments, starts your device listener, and opens a spending session with live quorum — the key material stays in memory only, never saved to disk."
              : "The treasury is locked. Unlocking fetches your encrypted key share from the network, connects the org wallet locally, and keeps the key in memory only — never saved to disk."}
          </div>
        </div>
      )}

      {/* ----------------------------------------------------------------
          Hero balance + vault details — the mock's two-card top row.
      ---------------------------------------------------------------- */}
      <div className="grid lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 rounded-lg border border-border bg-gradient-to-br from-bg-elev-1 to-bg-elev-2/30 p-6 relative overflow-hidden">
          <div className="absolute -top-20 -right-20 w-72 h-72 rounded-full bg-primary/10 blur-3xl" />
          <div className="relative space-y-5">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">
                Total balance
              </div>
              {councilInfo && (
                <span className="rounded border border-border bg-bg-elev-2/60 px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                  {councilInfo.threshold}-of-{councilInfo.members.length} quorum · gen {councilInfo.generation}
                </span>
              )}
            </div>
            {canManage && org.walletReady ? (
              <>
                <div className="flex items-baseline gap-3">
                  <span className="text-2xl text-primary font-serif">₿</span>
                  <span className="text-6xl font-mono font-semibold tracking-tight leading-none">
                    {fmtBtc(total)}
                  </span>
                </div>
                <div className="text-sm text-muted-foreground font-mono">
                  {usd(total) ? `= ${usd(total)} USD` : `${fmtSats(total)} sats`}
                  {balances ? ` · operational ${formatUsdb(balances.usdb)} USDB` : ""}
                </div>
              </>
            ) : (
              <div className="flex items-center gap-3 py-3">
                <Lock className="h-5 w-5 text-muted-foreground" />
                <span className="text-2xl font-mono text-muted-foreground">
                  {canManage ? "locked" : "admins only"}
                </span>
              </div>
            )}

            <div className="flex flex-wrap gap-2.5">
              <Link
                to="/app/payments"
                title="Send a payment from the operational wallet"
                className="h-10 px-5 rounded-md bg-primary text-primary-foreground text-sm font-medium flex items-center gap-2 hover:opacity-90 transition"
              >
                <Send className="h-4 w-4" /> Send
              </Link>
              <button
                onClick={() => setShowReceive((v) => !v)}
                className="h-10 px-5 rounded-md border border-border bg-bg-elev-2/60 text-sm flex items-center gap-2 hover:border-border-bright transition"
              >
                <ArrowDownRight className="h-4 w-4" /> Receive
              </button>
              <Link
                to="/app/payments"
                title="Lightning payments from the operational wallet"
                className="h-10 px-5 rounded-md border border-border bg-bg-elev-2/60 text-sm flex items-center gap-2 hover:border-border-bright transition"
              >
                <Zap className="h-4 w-4 text-[var(--yellow)]" /> Lightning
              </Link>
              {canManage && org.walletReady && (
                <button
                  onClick={() => void refresh()}
                  disabled={busy === "refresh"}
                  title="Refresh balances"
                  className="h-10 px-4 rounded-md border border-border bg-bg-elev-2/60 text-sm text-muted-foreground flex items-center gap-2 hover:border-border-bright transition disabled:opacity-50"
                >
                  <RefreshCw className={"h-4 w-4 " + (busy === "refresh" ? "animate-spin" : "")} />
                </button>
              )}
            </div>

            {showReceive && (
              <div className="rounded-xl border border-border bg-bg-elev-2/30 p-4 sm:p-5">
                {org.walletReady ? (
                  <>
                    <ReceivePanel
                      sparkAddress={sparkAddress}
                      depositAddress={depositAddress}
                      lightningAddr={lightningAddr}
                      lnUsername={lnUsername}
                      busy={busy}
                      canRegister={canManage}
                      onRegisterLn={registerLnAddress}
                      onRemoveLn={removeLnAddress}
                      onLnUsernameChange={setLnUsername}
                    />
                    <p className="mt-4 text-[10px] text-muted-foreground-2">
                      Deposits land in the operational wallet. To fund the reserve vault instead, use its address
                      in the vault card.
                    </p>
                  </>
                ) : (
                  <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                    <Lock className="h-3.5 w-3.5 shrink-0" /> Unlock the treasury to reveal the receive addresses.
                  </div>
                )}
              </div>
            )}

            {canManage && org.walletReady && (
              <div className="rounded-md border border-border bg-bg-elev-2/40 px-3 py-2.5 flex items-center gap-3 flex-wrap text-[11px] font-mono">
                <span className="text-muted-foreground">Operational</span>
                <span>{balances ? `${fmtSats(balances.sats)} sats` : "—"}</span>
                <span className="text-muted-foreground">·</span>
                <span>
                  cap{" "}
                  {org.walletReady ? (
                    <>
                      <input
                        value={capInput}
                        onChange={(e) => setCapInput(e.target.value)}
                        inputMode="numeric"
                        className="h-6 w-24 rounded border border-border bg-background px-2 font-mono text-[11px] focus:outline-none focus:border-primary/60"
                      />{" "}
                      <button
                        onClick={saveCap}
                        disabled={busy === "cap"}
                        className="text-primary hover:underline disabled:opacity-50"
                      >
                        {busy === "cap" ? "Saving…" : "save"}
                      </button>
                    </>
                  ) : hotCap != null ? (
                    `${fmtSats(BigInt(hotCap))} sats`
                  ) : (
                    "not set"
                  )}
                </span>
                {excess > 0n && (
                  <button
                    onClick={sweep}
                    disabled={busy === "sweep" || !org.vaultComplete}
                    title={!org.vaultComplete ? "Reserve vault is not ready yet" : "Sweep the excess to the reserve vault"}
                    className="text-primary hover:underline disabled:opacity-50"
                  >
                    {busy === "sweep" ? "Sweeping…" : `sweep ${fmtSats(excess)} sats to vault`}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Vault details */}
        <div className="rounded-lg border border-border bg-bg-elev-1/60 p-6 space-y-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Shield className="h-4 w-4 text-[var(--green)]" /> Vault details
          </div>
          <div className="font-mono text-[12px] space-y-2.5">
            <div className="flex justify-between gap-4"><span className="text-muted-foreground">Type</span><span>Multisig vault</span></div>
            <div className="flex justify-between gap-4"><span className="text-muted-foreground">Threshold</span><span>{org.config?.threshold ?? "–"}-of-{org.config?.vaultSigners.length ?? "–"}</span></div>
            <div className="flex justify-between gap-4"><span className="text-muted-foreground">UTXOs</span><span>{utxoCount}</span></div>
            <div className="flex justify-between gap-4"><span className="text-muted-foreground">Balance</span><span>{vaultBalance !== null ? `₿ ${(Number(vaultBalance) / 1e8).toFixed(4)}` : "—"}</span></div>
          </div>
          {org.vault && (
            <div className="rounded-md border border-border bg-bg-elev-2/50 px-3 py-2.5 flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <div className="text-[9px] font-mono uppercase tracking-wider text-muted-foreground-2">Address</div>
                <code className="font-mono text-[11px] truncate block">{org.vault.address}</code>
              </div>
              <button
                onClick={() => copy(org.vault!.address)}
                title="Copy vault address"
                className="text-muted-foreground hover:text-primary transition"
              >
                <Copy className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => window.open(explorerUiBase() + "/address/" + org.vault!.address, "_blank")}
                title="View on explorer"
                className="text-muted-foreground hover:text-primary transition"
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          <Link
            to="/app/proposals"
            title="Vault withdrawals start as an on-chain payment proposal; admins co-sign the PSBT"
            className="text-xs text-primary hover:underline flex items-center gap-1.5"
          >
            <Send className="h-3.5 w-3.5" /> Withdraw via proposal
          </Link>
          {canManage && org.vaultComplete && (
            <div className="flex items-center gap-2 border-t border-border pt-3">
              <input
                value={thresholdInput}
                onChange={(e) => setThresholdInput(e.target.value)}
                inputMode="numeric"
                title="New threshold"
                className="h-7 w-16 rounded border border-border bg-background px-2 font-mono text-[11px] focus:outline-none focus:border-primary/60"
              />
              <button
                onClick={proposeThreshold}
                disabled={busy === "threshold"}
                className="text-[11px] text-primary hover:underline disabled:opacity-50"
              >
                {busy === "threshold" ? "Proposing…" : "Change threshold"}
              </button>
            </div>
          )}
          {!org.vaultComplete && (
            <div className="text-[11px] text-[var(--yellow)] font-mono flex items-start gap-2">
              <Flame className="h-3.5 w-3.5 shrink-0 mt-px" />
              <span>
                Vault incomplete — {(org.config?.vaultSigners?.length ?? 0)} of {org.config?.threshold ?? "—"} signer
                keys published; deposits are not withdrawable until the threshold is met.
              </span>
            </div>
          )}
        </div>
      </div>

      {retiredVaults.length > 0 &&
        retiredVaults.some((r) => retiredBalances[r.address] !== 0n) && (
        <div className="rounded-lg border border-[var(--yellow)]/30 bg-[var(--yellow)]/[0.04] p-5 space-y-3">
          <div className="flex items-center gap-2 font-medium text-sm">
            <Flame className="h-4 w-4 text-[var(--yellow)]" />
            Retired vault address{retiredVaults.length === 1 ? "" : "es"} — move remaining funds
          </div>
          <p className="text-xs text-muted-foreground">
            The signer set changed, so these addresses no longer match the current vault. Their funds are still
            locked under the old threshold and can be swept into the current vault — every sweep needs the old
            threshold of co-signatures and can only pay the current vault address.
          </p>
          {retiredVaults.map((retired) => {
            const balance = retiredBalances[retired.address];
            const empty = balance === 0n;
            return (
              <div
                key={retired.address}
                className="rounded-md border border-border bg-bg-elev-2/50 p-3 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="font-mono text-[11px] break-all">{retired.address}</div>
                  <div className="text-[10px] text-muted-foreground">
                    {retired.threshold}-of-{retired.signers.length} ·{" "}
                    {balance === undefined || balance === null
                      ? "balance unknown"
                      : empty
                        ? "no funds left"
                        : `${fmtSats(balance)} sats`}
                  </div>
                </div>
                {canManage && org.vaultComplete && !empty && (
                  <button
                    onClick={() => sweepRetired(retired.address)}
                    disabled={busy === `retired:${retired.address}`}
                    className="h-9 px-3 rounded-md bg-primary text-primary-foreground text-xs font-medium flex items-center gap-2 hover:opacity-90 transition disabled:opacity-50"
                  >
                    <Shield className="h-3.5 w-3.5" />
                    {busy === `retired:${retired.address}` ? "Working…" : "Sweep to current vault"}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* ----------------------------------------------------------------
          Transactions — one unified list (Spark · Lightning · USDB).
      ---------------------------------------------------------------- */}
      <div className="rounded-lg border border-border bg-bg-elev-1/50">
        <div className="px-5 py-4 border-b border-border flex items-center justify-between">
          <div className="font-medium">Transactions</div>
          <div className="text-[11px] font-mono text-muted-foreground">Last 30 days</div>
        </div>
        <div className="divide-y divide-border">
          {recentTransfers.length === 0 && (
            <div className="px-5 py-6 text-sm text-muted-foreground">
              {!canManage
                ? "Transfers are visible to administrators."
                : org.walletReady
                  ? "No transactions in the last 30 days."
                  : "Unlock the treasury to see transactions."}
            </div>
          )}
          {recentTransfers.map((t) => {
            const isOut = t.direction === "OUTGOING";
            const isUsdb = t.token === "USDB";
            return (
              <div key={t.id} className="px-5 py-3.5 flex items-center gap-4 hover:bg-bg-elev-2/40 transition">
                <div className={"h-9 w-9 rounded-full flex items-center justify-center " + (isOut ? "bg-primary/15 text-primary" : "bg-[var(--green)]/15 text-[var(--green)]")}>
                  {isOut ? <ArrowUpRight className="h-4 w-4" /> : <ArrowDownRight className="h-4 w-4" />}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium truncate">
                    {isUsdb ? (isOut ? "USDB paid" : "USDB received") : t.type}
                  </div>
                  <div className="text-[11px] text-muted-foreground font-mono truncate">
                    {t.id.slice(0, 8)} · {timeAgo(t.createdAt)} · {t.status}
                  </div>
                </div>
                <div className="text-right">
                  <div className={"text-sm font-mono font-medium " + (isOut ? "text-foreground" : "text-[var(--green)]")}>
                    {isUsdb
                      ? `${isOut ? "−" : "+"}${t.usdbAmount ?? "0"} USDB`
                      : t.amount > 0n
                        ? `${isOut ? "−" : "+"}${(Number(t.amount) / 1e8).toFixed(4)} BTC`
                        : "—"}
                  </div>
                  {!isUsdb && t.amount > 0n && usd(t.amount) && (
                    <div className="text-[10px] text-muted-foreground font-mono">{usd(t.amount)}</div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
