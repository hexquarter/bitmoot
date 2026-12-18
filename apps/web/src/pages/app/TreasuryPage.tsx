import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import {
  ArrowUpRight, ArrowDownRight, Copy, ExternalLink, Shield, Zap, Lock, Unlock, RefreshCw, Vault, Flame, Send,
} from "lucide-react";
import { useOrg, unlockTreasury, sweepExcessToVault, updateTreasuryPolicy, advanceVaultMigration, proposeConfigChange, rotateWalletSeed } from "../../lib/org";
import { connectActiveOrgWallet, isCouncilWalletOrg } from "../../lib/council/session";
import type { CouncilState } from "../../lib/council/committee";
import {
  getOrgBalances, getOrgStaticDepositAddress, getOrgTransfers, getOrgSparkAddress,
  getOrgLightningAddress, registerOrgLightningAddress, suggestLightningUsername, formatUsdb,
  type OrgBalances, type OrgTransfer, type OrgLightningAddress,
} from "../../lib/spark";
import { onOrgPayment } from "../../lib/wallet-events";
import { fetchAddressBalance, fetchUtxos, explorerUiBase } from "../../lib/vault";
import { AddressQr } from "../../components/AddressQr";
import { useBtcUsd, satsToUsd } from "../../lib/pricestr";
import { OrgWalletNote } from "../../components/OrgWalletNote";
import { DkgCeremonyPanel, DkgCheckingCard, DkgRepairPanel } from "../../components/DkgCeremonyPanel";

/** The reserve vault is L1-only and has no event stream: poll its balance
 *  at a calm cadence (paused while the tab is hidden). */
const VAULT_POLL_MS = 30_000;

function fmtSats(n: bigint): string {
  return Number(n).toLocaleString("en-US");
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
  const [confirmRotate, setConfirmRotate] = useState(false);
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

  const rotate = async () => {
    if (!canManage) return toast.error("Unlock the treasury first");
    setBusy("rotate");
    try {
      const result = await rotateWalletSeed();
      toast.success("Wallet key rotated — your org and its history are unchanged");
      if (result.sweepErrors.length) {
        toast.error(`Old wallet evacuation incomplete: ${result.sweepErrors.join(" · ")}`);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      setConfirmRotate(false);
    }
  };

  const usdbMovements = transfers.filter((t) => t.token === "USDB");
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
            Two pools: an operational Spark wallet for frequent payments, and an {" "}
            {org.config?.threshold ?? "M"}-of-{org.config?.vaultSigners.length ?? "N"} multisig reserve for storage.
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

      {!dkgPending && <OrgWalletNote org={org} />}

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

      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">
          Total treasury · {canManage && org.walletReady ? `₿ ${(Number(total) / 1e8).toFixed(4)}${usd(total) ? ` ≈ ${usd(total)}` : ""}` : "admins only"}
        </div>
      </div>

      <div className="grid lg:grid-cols-2 gap-4">
        {/* ---------------------------------------------------------------
            Operational pool — hot Spark wallet for frequent payments.
            Its control is single-key, so its holdings are capped.
        ---------------------------------------------------------------- */}
        <div className="rounded-lg border border-border bg-gradient-to-br from-bg-elev-1 to-bg-elev-2/30 p-6 relative overflow-hidden">
          <div className="absolute -top-20 -right-20 w-64 h-64 rounded-full bg-primary/10 blur-3xl" />
          <div className="relative space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-[11px] font-mono uppercase tracking-wider text-muted-foreground">
                <Zap className="h-3.5 w-3.5 text-[var(--yellow)]" /> Council wallet · Spark
              </div>
              <span className="rounded border border-[var(--yellow)]/40 bg-[var(--yellow)]/10 px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-[var(--yellow)]">
                hot · instant · M-of-N
              </span>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              For frequent payments: Lightning, Spark transfers and USDB — instant, and
              quorum-gated: every payment needs live approval from M council members. No seed
              exists on any device. Hold only the operational cap; excess sweeps to the vault.
            </p>
            {councilInfo && (
              <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-md border border-border bg-bg-elev-2/50 px-3 py-2 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                <span>gen {councilInfo.generation}</span>
                <span>{councilInfo.threshold}-of-{councilInfo.members.length} quorum</span>
                <span>{councilInfo.members.length} members</span>
              </div>
            )}
            <div className="text-4xl font-mono font-semibold tracking-tight">
              {canManage ? (org.walletReady ? `₿ ${(Number(balances?.sats ?? 0n) / 1e8).toFixed(4)}` : "locked") : "—"}
            </div>
            <div className="text-xs text-muted-foreground font-mono">
              {balances
                ? `${fmtSats(balances.sats)} sats · ${formatUsdb(balances.usdb)} USDB${usd(balances.sats) ? ` · ≈ ${usd(balances.sats)}` : ""}`
                : "unlock to see balances"}
            </div>

            {canManage && (
              <div className="rounded-md border border-border bg-bg-elev-2/50 p-3 space-y-2">
                <div className="text-[10px] font-mono uppercase tracking-wider text-muted-foreground-2">
                  Operational cap
                </div>
                {org.walletReady ? (
                  <div className="flex gap-2">
                    <input
                      value={capInput}
                      onChange={(e) => setCapInput(e.target.value)}
                      placeholder="e.g. 50000 sats kept spendable"
                      inputMode="numeric"
                      className="h-9 min-w-0 flex-1 rounded-md border border-border bg-background px-3 font-mono text-xs focus:outline-none focus:border-primary/60"
                    />
                    <button
                      onClick={saveCap}
                      disabled={busy === "cap"}
                      className="h-9 shrink-0 px-3 rounded-md border border-border text-xs text-primary hover:border-border-bright transition disabled:opacity-50"
                    >
                      {busy === "cap" ? "Saving…" : "Save cap"}
                    </button>
                  </div>
                ) : (
                  <div className="text-[11px] text-muted-foreground">
                    {hotCap != null ? `${fmtSats(BigInt(hotCap))} sats cap · unlock to change` : "no cap set · unlock to configure"}
                  </div>
                )}
                <p className="text-[10px] leading-relaxed text-muted-foreground-2">
                  Hot payments above this cap are refused and must settle through the reserve vault with a
                  passed on-chain proposal{hotCap == null ? " — no cap is set yet" : ""}.
                </p>
                {excess > 0n && (
                  <button
                    onClick={sweep}
                    disabled={busy === "sweep" || !org.vaultComplete}
                    title={!org.vaultComplete ? "Reserve vault is not ready yet" : undefined}
                    className="h-9 px-3 rounded-md bg-primary text-primary-foreground text-xs font-medium flex items-center gap-2 hover:opacity-90 transition disabled:opacity-50"
                  >
                    <Shield className="h-3.5 w-3.5" />
                    {busy === "sweep" ? "Sweeping…" : `Sweep ${fmtSats(excess)} sats to reserve`}
                  </button>
                )}
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => setShowReceive((v) => !v)}
                className="h-9 px-3 rounded-md border border-border bg-bg-elev-2/50 text-xs flex items-center gap-2 hover:border-border-bright transition"
              >
                <ArrowDownRight className="h-3.5 w-3.5" /> {showReceive ? "Hide addresses" : "Receive"}
              </button>
              <Link
                to="/app/payments"
                title="Send a payment from the operational wallet"
                className="h-9 px-3 rounded-md border border-border bg-bg-elev-2/50 text-xs flex items-center gap-2 hover:border-border-bright transition"
              >
                <Zap className="h-3.5 w-3.5 text-[var(--yellow)]" /> Pay
              </Link>
            </div>

            {showReceive && (
              <div className="rounded-md border border-border bg-bg-elev-2/50 p-3 space-y-3">
                {org.walletReady ? (
                  <>
                    <div>
                      <div className="text-[10px] font-mono uppercase tracking-wider text-muted-foreground-2">
                        Spark address (Spark transfers &amp; USDB)
                      </div>
                      <div className="mt-1 font-mono text-[11px] break-all">{sparkAddress ?? "—"}</div>
                      {sparkAddress && (
                        <div className="mt-1 flex items-center gap-3">
                          <button onClick={() => copy(sparkAddress)} className="text-[11px] text-primary hover:underline flex items-center gap-1">
                            <Copy className="h-3 w-3" /> Copy
                          </button>
                          <AddressQr address={sparkAddress} kind="spark" label="Spark address" />
                        </div>
                      )}
                    </div>
                    <div>
                      <div className="text-[10px] font-mono uppercase tracking-wider text-muted-foreground-2">
                        Static deposit (L1 → Spark)
                      </div>
                      <div className="mt-1 font-mono text-[11px] break-all">{depositAddress ?? "—"}</div>
                      {depositAddress && (
                        <div className="mt-1 flex items-center gap-3">
                          <button onClick={() => copy(depositAddress)} className="text-[11px] text-primary hover:underline flex items-center gap-1">
                            <Copy className="h-3 w-3" /> Copy
                          </button>
                          <AddressQr address={depositAddress} kind="onchain" label="L1 deposit address" />
                        </div>
                      )}
                    </div>
                    <div>
                      <div className="text-[10px] font-mono uppercase tracking-wider text-muted-foreground-2">
                        Lightning address (works with any Lightning wallet)
                      </div>
                      {lightningAddr ? (
                        <>
                          <div className="mt-1 font-mono text-[11px] break-all">{lightningAddr.address}</div>
                          <div className="mt-1 flex items-center gap-3">
                            <button onClick={() => copy(lightningAddr.address)} className="text-[11px] text-primary hover:underline flex items-center gap-1">
                              <Copy className="h-3 w-3" /> Copy
                            </button>
                            <AddressQr address={lightningAddr.address} kind="lightning" label="Lightning address" />
                            <button
                              onClick={removeLnAddress}
                              disabled={busy === "lnaddr-del"}
                              className="text-[11px] text-destructive hover:underline flex items-center gap-1 disabled:opacity-50"
                            >
                              {busy === "lnaddr-del" ? "Removing…" : "Remove address"}
                            </button>
                          </div>
                        </>
                      ) : (
                        <div className="mt-1.5 flex gap-2">
                          <input
                            value={lnUsername}
                            onChange={(e) => setLnUsername(e.target.value)}
                            placeholder="choose-a-name"
                            className="h-9 min-w-0 flex-1 rounded-md border border-border bg-background px-3 font-mono text-xs focus:outline-none focus:border-primary/60"
                          />
                          <button
                            onClick={registerLnAddress}
                            disabled={busy === "lnaddr" || !lnUsername.trim()}
                            className="h-9 shrink-0 px-3 rounded-md border border-border text-xs text-primary hover:border-border-bright transition disabled:opacity-50"
                          >
                            {busy === "lnaddr" ? "Registering…" : "Register"}
                          </button>
                        </div>
                      )}
                      <p className="mt-1 text-[10px] text-muted-foreground-2">
                        {lightningAddr
                          ? "Any Lightning-compatible wallet can pay this address (LUD-16)."
                          : "name@domain identifier — more interoperable than a raw Spark address."}
                      </p>
                    </div>
                    <p className="text-[10px] text-muted-foreground-2">
                      Deposits here land in the operational wallet. To fund the reserve vault instead, use its
                      address in the vault card.
                    </p>
                  </>
                ) : (
                  <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                    <Lock className="h-3.5 w-3.5 shrink-0" /> Unlock the treasury to reveal the receive addresses.
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* ---------------------------------------------------------------
            Reserve pool — cold L1 multisig for storage. No single admin
            can withdraw: every spend needs a passed proposal + M-of-N sigs.
        ---------------------------------------------------------------- */}
        <div className="rounded-lg border border-[var(--green)]/25 bg-[var(--green)]/[0.03] p-6 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-[11px] font-mono uppercase tracking-wider text-muted-foreground">
              <Vault className="h-3.5 w-3.5 text-[var(--green)]" /> Reserve vault · L1 multisig
            </div>
            <span className="rounded border border-[var(--green)]/40 bg-[var(--green)]/10 px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-[var(--green)]">
              cold · storage
            </span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            For long-term storage. <strong className="text-foreground">No single admin can withdraw anything</strong> —
            every vault payment needs a passed proposal and {org.config?.threshold ?? "M"}-of-{org.config?.vaultSigners.length ?? "N"} co-signatures.
          </p>
          <div className="text-4xl font-mono font-semibold tracking-tight">
            {vaultBalance !== null ? `₿ ${(Number(vaultBalance) / 1e8).toFixed(4)}` : "—"}
          </div>
          <div className="text-xs text-muted-foreground font-mono">
            {vaultBalance !== null
              ? `${fmtSats(vaultBalance)} sats${usd(vaultBalance) ? ` · ≈ ${usd(vaultBalance)}` : ""} · ${utxoCount} UTXO${utxoCount === 1 ? "" : "s"}`
              : "vault incomplete"}
          </div>
          <div className="font-mono text-[12px] space-y-2 border-t border-border pt-3">
            <div className="flex justify-between"><span className="text-muted-foreground">Script</span><span>Taproot {org.config?.threshold ?? "–"}-of-{org.config?.vaultSigners.length ?? "–"}</span></div>
            <div className="flex justify-between items-center gap-2">
              <span className="text-muted-foreground shrink-0">Address</span>
              <code className="font-mono text-[11px] truncate">{org.vault?.address ?? "vault incomplete"}</code>
            </div>
          </div>
          {canManage && org.vaultComplete && (
            <div className="rounded-md border border-border bg-bg-elev-2/50 p-3 space-y-2">
              <div className="text-[10px] font-mono uppercase tracking-wider text-muted-foreground-2">
                Change threshold
              </div>
              <div className="flex gap-2">
                <input
                  value={thresholdInput}
                  onChange={(e) => setThresholdInput(e.target.value)}
                  inputMode="numeric"
                  className="h-9 min-w-0 w-24 rounded-md border border-border bg-background px-3 font-mono text-xs focus:outline-none focus:border-primary/60"
                />
                <button
                  onClick={proposeThreshold}
                  disabled={busy === "threshold"}
                  className="h-9 shrink-0 px-3 rounded-md border border-border text-xs text-primary hover:border-border-bright transition disabled:opacity-50"
                >
                  {busy === "threshold" ? "Proposing…" : "Propose change"}
                </button>
              </div>
              <p className="text-[10px] leading-relaxed text-muted-foreground-2">
                Creates a voted proposal; it applies automatically when it gathers the current threshold of
                yes-votes. Changing the threshold (or the signer set) derives a new vault address — any funds left
                on the old one become sweepable below.
              </p>
            </div>
          )}
          <div className="flex items-center gap-3 flex-wrap">
            {org.vault && (
              <>
                <button onClick={() => copy(org.vault!.address)} className="text-xs text-primary hover:underline flex items-center gap-1">
                  <Copy className="h-3.5 w-3.5" /> Copy address
                </button>
                <button onClick={() => window.open(explorerUiBase() + "/address/" + org.vault!.address, "_blank")} className="text-xs text-muted-foreground hover:text-primary transition flex items-center gap-1">
                  <ExternalLink className="h-3.5 w-3.5" /> Explorer
                </button>
              </>
            )}
            <Link
              to="/app/proposals"
              title="Vault withdrawals start as an on-chain payment proposal; admins co-sign the PSBT"
              className="text-xs text-primary hover:underline flex items-center gap-1"
            >
              <Send className="h-3.5 w-3.5" /> Withdraw via proposal
            </Link>
          </div>
          {!org.vaultComplete && (
            <div className="text-[11px] text-[var(--yellow)] font-mono flex items-start gap-2">
              <Flame className="h-3.5 w-3.5 shrink-0 mt-px" />
              <span>
                VAULT INCOMPLETE — {(org.config?.vaultSigners?.length ?? 0)} of {org.config?.threshold ?? "—"} signer
                keys in the vault config; deposits to this address are not withdrawable until the threshold is met.
                Members publish their keys, then a council member syncs the vault (members page).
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

      {canManage && !org.councilWallet && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/[0.04] p-5 space-y-3">
          <div className="flex items-center gap-2 font-medium text-sm">
            <Flame className="h-4 w-4 text-destructive" /> Rotate the wallet seed (legacy wallet)
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            If a seed share was leaked or compromised: rotation generates a brand-new Spark wallet seed, re-publishes
            every admin's encrypted share with it, and evacuates the operational wallet into the new one. The org
            identity, npub, proposals and feed history are untouched — only the wallet key changes, so old shares
            stop controlling anything of value. The L1 reserve vault is unaffected either way.
          </p>
          {!confirmRotate ? (
            <button
              onClick={() => setConfirmRotate(true)}
              disabled={busy !== null}
              className="h-10 px-4 rounded-md border border-destructive/40 text-sm font-medium text-destructive flex items-center gap-2 hover:bg-destructive/10 transition disabled:opacity-50"
            >
              <Flame className="h-4 w-4" /> Rotate wallet seed…
            </button>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <button
                onClick={rotate}
                disabled={busy === "rotate"}
                className="h-10 px-4 rounded-md bg-destructive text-white text-sm font-medium flex items-center gap-2 hover:opacity-90 transition disabled:opacity-50"
              >
                <Flame className="h-4 w-4" />
                {busy === "rotate" ? "Rotating…" : "Confirm — new wallet seed & evacuation"}
              </button>
              <button
                onClick={() => setConfirmRotate(false)}
                disabled={busy === "rotate"}
                className="text-xs text-muted-foreground hover:text-foreground"
              >
                Cancel
              </button>
              <span className="text-[11px] text-[var(--yellow)]">
                Every admin receives a fresh share; the old wallet is emptied.
              </span>
            </div>
          )}
        </div>
      )}

      {usdbMovements.length > 0 && (
        <div className="rounded-lg border border-border bg-bg-elev-1/50">
          <div className="px-5 py-4 border-b border-border flex items-center justify-between">
            <div className="font-medium">USDB movements</div>
            <div className="text-[11px] font-mono text-muted-foreground">
              balance {balances ? `${formatUsdb(balances.usdb)} USDB` : "—"}
            </div>
          </div>
          <div className="divide-y divide-border">
            {usdbMovements.map((t) => {
              const isOut = t.direction === "OUTGOING";
              return (
                <div key={t.id} className="px-5 py-3.5 flex items-center gap-4 hover:bg-bg-elev-2/40 transition">
                  <div className={"h-8 w-8 rounded-full flex items-center justify-center " + (isOut ? "bg-primary/15 text-primary" : "bg-[var(--green)]/15 text-[var(--green)]")}>
                    {isOut ? <ArrowUpRight className="h-4 w-4" /> : <ArrowDownRight className="h-4 w-4" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium">{isOut ? "USDB paid" : "USDB received"}</div>
                    <div className="text-[11px] text-muted-foreground font-mono">
                      {t.status} · {t.createdAt ? new Date(t.createdAt * 1000).toLocaleString() : ""}
                    </div>
                  </div>
                  <div className="text-right text-sm font-mono font-medium">
                    {isOut ? "−" : "+"}{t.usdbAmount} USDB
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="rounded-lg border border-border bg-bg-elev-1/50">
        <div className="px-5 py-4 border-b border-border flex items-center justify-between">
          <div className="font-medium">Operational wallet activity</div>
          <div className="text-[11px] font-mono text-muted-foreground">Spark · Lightning · USDB</div>
        </div>
        <div className="divide-y divide-border">
          {transfers.length === 0 && (
            <div className="px-5 py-6 text-sm text-muted-foreground">
              {!canManage
                ? "Transfers are visible to administrators."
                : org.walletReady
                  ? "No transfers yet."
                  : "Unlock the treasury to see transfers."}
            </div>
          )}
          {transfers.slice(0, 15).map((t) => {
            const isOut = t.direction === "OUTGOING";
            return (
              <div key={t.id} className="px-5 py-3.5 flex items-center gap-4 hover:bg-bg-elev-2/40 transition">
                <div className={"h-8 w-8 rounded-full flex items-center justify-center " + (isOut ? "bg-primary/15 text-primary" : "bg-[var(--green)]/15 text-[var(--green)]")}>
                  {isOut ? <ArrowUpRight className="h-4 w-4" /> : <ArrowDownRight className="h-4 w-4" />}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium truncate">{t.type}</div>
                  <div className="text-[11px] text-muted-foreground font-mono">
                    {t.status} · {t.createdAt ? new Date(t.createdAt * 1000).toLocaleString() : ""}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-sm font-mono font-medium">
                    {t.token === "USDB"
                      ? `${t.usdbAmount ?? "0"} USDB`
                      : t.amount > 0n
                        ? `${fmtSats(t.amount)} sats`
                        : "—"}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
