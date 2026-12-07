import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Check, KeyRound, Loader2, RefreshCw, ShieldCheck, Users } from "lucide-react";
import { useAuth } from "../lib/auth";
import { shortNpub, useOrg } from "../lib/org";
import type { DkgProgress } from "../lib/council/dkg-nostr";
import { Badge, Button, Card } from "./ui";

interface CeremonyStatus {
  pending: boolean;
  ceremonyId: string;
  contributed: number;
  total: number;
  complete: boolean;
  members: string[];
}

/** The ceremony wizard: every step maps to a DkgProgress event. */
const WIZARD: { key: DkgProgress["step"]; label: string }[] = [
  { key: "prepare", label: "Read the ceremony from the relays" },
  { key: "generate", label: "Create your randomness" },
  { key: "encrypt", label: "Encrypt share pieces for the council" },
  { key: "sign", label: "Sign the contribution" },
  { key: "publish", label: "Publish to the relays" },
  { key: "collect", label: "Collect & verify the council's keys" },
  { key: "finalize", label: "Publish the joint wallet config" },
];

const WIZARD_INDEX: Record<DkgProgress["step"], number> = {
  prepare: 0,
  generate: 1,
  encrypt: 2,
  sign: 3,
  publish: 4,
  collect: 5,
  assemble: 5,
  finalize: 6,
};

function describeProgress(p: DkgProgress): string {
  switch (p.step) {
    case "prepare":
      return `${p.members} founding member${p.members === 1 ? "" : "s"}`;
    case "generate":
      return `${p.purposes} purpose keys · ${p.members} members`;
    case "encrypt":
      return `key ${p.purpose + 1} of ${p.purposes} → member ${p.recipient} of ${p.members}`;
    case "collect":
      return `${p.received} of ${p.total} contributions received`;
    case "assemble":
      return `assembling key ${p.purpose + 1} of ${p.purposes}`;
    default:
      return "";
  }
}

/**
 * The founding ceremony panel for a DKG (no-seed) council wallet.
 *
 * Two roles, one screen:
 *  - the CREATOR who announced the ceremony (polls contributions; finalizes
 *    when all N are in),
 *  - a FOUNDING MEMBER who unlocks into the org before the ceremony
 *    completes (contributes their randomness; finalizes if they're last).
 *
 * Contributions travel as kind-30089 events on the org relays; the wallet
 * comes into existence only when all N have contributed — no device ever
 * holds a wallet key.
 */
export function DkgCeremonyPanel({ onReady }: { onReady?: () => void }) {
  const { signer } = useAuth();
  const [status, setStatus] = useState<CeremonyStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [myContribution, setMyContribution] = useState<"checking" | "in" | "out">("checking");
  const [loaded, setLoaded] = useState(false);
  const [wizard, setWizard] = useState<number | null>(null);
  const [wizardDetail, setWizardDetail] = useState("");

  const applyProgress = useCallback((p: DkgProgress) => {
    setWizard(WIZARD_INDEX[p.step]);
    setWizardDetail(describeProgress(p));
  }, []);

  const poll = useCallback(async () => {
    if (!signer || busy !== null) return;
    try {
      const session = await import("../lib/council/session");
      const status = await session.fetchDkgCeremonyStatus(signer, "");
      if (!status.pending) {
        setStatus(null);
        onReady?.();
        return;
      }
      setStatus(status);
      // Determine whether MY contribution is among the published ones.
      const mine = await hasMyContribution(signer, status.ceremonyId);
      setMyContribution(mine ? "in" : "out");
      if (status.complete) {
        // Everyone contributed — assemble and publish the wallet config,
        // walking the remaining wizard steps as the work happens.
        setBusy("finalize");
        try {
          await session.finalizeCouncilDkg(signer, undefined, applyProgress);
          toast.success("Council wallet created — no seed exists anywhere");
          onReady?.();
          setStatus(null);
        } catch (e) {
          toast.error(e instanceof Error ? e.message : String(e));
        } finally {
          setBusy(null);
          setWizard(null);
        }
      }
    } catch (e) {
      console.warn("[dkg] status poll failed:", e);
    } finally {
      setLoaded(true);
    }
  }, [signer, onReady, busy, applyProgress]);

  useEffect(() => {
    // Deferred to a microtask: the first poll's state updates land outside
    // the effect commit.
    void Promise.resolve().then(() => void poll());
    const interval = setInterval(() => void poll(), 5_000);
    return () => clearInterval(interval);
  }, [poll]);

  const contribute = async () => {
    if (!signer) return;
    setBusy("contribute");
    setWizard(0);
    setWizardDetail("");
    try {
      const session = await import("../lib/council/session");
      await session.contributeToPendingDkgCeremony(signer, undefined, applyProgress);
      setMyContribution("in");
      toast.success("Your signer key is in — verified against the public commitments");
      setWizard(null);
      await poll();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      setWizard(null);
    } finally {
      setBusy(null);
    }
  };

  if (!status) return loaded ? null : <DkgCheckingCard label="Loading the founding ceremony status" />;

  const remaining = status.total - status.contributed;
  const pct = Math.round((status.contributed / Math.max(1, status.total)) * 100);

  return (
    <Card className="border-primary/40 bg-primary-dim/30 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-sm font-medium">
            <ShieldCheck className="h-4 w-4 text-primary" /> Founding ceremony
            <Badge tone={status.complete ? "brand" : "warn"}>
              {status.complete ? "READY TO FINALIZE" : `${status.contributed}/${status.total}`}
            </Badge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            The council wallet's keys are generated jointly — every founding member
            contributes randomness once, no device ever holds a wallet key.
          </p>
        </div>
        <Button size="sm" variant="ghost" onClick={() => void poll()} disabled={busy !== null}>
          <RefreshCw className="h-3.5 w-3.5" /> Refresh
        </Button>
      </div>

      {/* progress */}
      <div className="mt-3">
        <div className="h-1.5 overflow-hidden rounded-full bg-bg-elev-2">
          <div
            className="h-full rounded-full bg-primary transition-all duration-500"
            style={{ width: `${pct}%` }}
          />
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {status.members.map((member) => {
            const idx = status.members.indexOf(member);
            // Contribution status is derived from the count only when the
            // relay poll runs; per-member detail is visible to everyone via
            // the public 30089 events, but the panel keeps it simple: the
            // first `contributed` members in list order are done.
            const done = idx < status.contributed;
            return (
              <span
                key={member}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 font-mono text-[10px] ${
                  done
                    ? "border-primary/40 bg-primary-dim text-primary"
                    : "border-border bg-bg-elev-2/50 text-muted-foreground"
                }`}
                title={done ? "Randomness published" : "Waiting for this member to open the org"}
              >
                <Users className="h-3 w-3" /> {shortNpub(member)}
              </span>
            );
          })}
        </div>
      </div>

      {/* actions */}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        {myContribution === "out" ? (
          <Button variant="primary" size="sm" onClick={contribute} disabled={busy !== null}>
            <KeyRound className="h-3.5 w-3.5" />
            {busy === "contribute" ? "Publishing your key…" : "Add my signer key"}
          </Button>
        ) : (
          <span className="inline-flex items-center gap-1.5 rounded-md border border-primary/40 bg-primary-dim px-3 py-1.5 text-xs text-primary">
            <ShieldCheck className="h-3.5 w-3.5" /> Your signer key is in
          </span>
        )}
        {remaining > 0 && busy === null ? (
          <span className="text-xs text-muted-foreground">
            Waiting for {remaining} founding member{remaining === 1 ? "" : "s"} to add their key —
            it happens from their org home or when they first unlock the treasury.
          </span>
        ) : null}
      </div>

      {/* wizard — every extension call and relay wait has a visible step */}
      {wizard !== null && (
        <div className="mt-3 space-y-1.5 rounded-md border border-border bg-bg-elev-2/40 p-3">
          {WIZARD.map((step, i) => {
            const state = i < wizard ? "done" : i === wizard ? "active" : "todo";
            return (
              <div key={step.key} className="flex items-center gap-2 text-xs">
                {state === "done" ? (
                  <Check className="h-3.5 w-3.5 shrink-0 text-[var(--green)]" />
                ) : state === "active" ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
                ) : (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-rule-strong" />
                )}
                <span
                  className={
                    state === "todo"
                      ? "text-muted-foreground-2"
                      : state === "done"
                        ? "text-muted-foreground"
                        : "font-medium text-foreground"
                  }
                >
                  {step.label}
                </span>
                {state === "active" && wizardDetail && (
                  <span className="font-mono text-[10px] text-muted-foreground-2">{wizardDetail}</span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

/** Checks the relay for this device's own contribution to a ceremony. */
async function hasMyContribution(signer: { pubkey: string }, ceremonyId: string): Promise<boolean> {
  const { query, Kind } = await import("../lib/nostr.ts");
  const events = await query(
    { kinds: [Kind.CouncilDkgContribution], authors: [signer.pubkey] },
    4_000,
  );
  for (const event of events) {
    try {
      const parsed = JSON.parse(event.content) as { ceremonyId: string };
      if (parsed.ceremonyId === ceremonyId) return true;
    } catch {
      /* malformed */
    }
  }
  return false;
}

/**
 * Shown while the relay checks run — a query round can take a few seconds,
 * and an empty stretch where a card is about to appear reads as broken.
 */
export function DkgCheckingCard({
  label = "Checking the relays for this org's council wallet",
  tag = "RELAY CHECK",
}: {
  label?: string;
  tag?: string;
}) {
  return (
    <Card className="border-border bg-bg-elev-1/50 p-5">
      <div className="flex flex-wrap items-center gap-2.5 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
        <span>{label}…</span>
        <span className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground-2">
          {tag}
        </span>
      </div>
    </Card>
  );
}

/**
 * Repair card for orgs whose founding ceremony never started — e.g. an org
 * created while an event-signing bug kept the ceremony announcement from
 * reaching the relays. Shows only for admins when the org has NO council
 * wallet on the relays and NO pending ceremony; the button announces a
 * fresh ceremony and the regular founding panel takes over.
 *
 * `pending` and `walletExists` come from the page's own check when it has
 * already run (renders instantly, no second relay round); when omitted the
 * panel checks the relays itself and shows a loading card meanwhile.
 */
export function DkgRepairPanel({
  onStarted,
  pending = false,
  walletExists,
}: {
  onStarted?: () => void;
  pending?: boolean;
  walletExists?: boolean;
}) {
  const org = useOrg();
  const [checked, setChecked] = useState<"checking" | "show" | "hide">("checking");
  const [busy, setBusy] = useState(false);

  const recheck = useCallback(async () => {
    try {
      const { getAuth } = await import("../lib/auth");
      const signer = getAuth().signer;
      if (!signer || org.myRole !== "admin" || !org.orgPubkey || pending) {
        setChecked("hide");
        return;
      }
      // Org-scoped: fetchCouncilState matches ANY org's config on the
      // relays, which would hide this card because ANOTHER org has a wallet.
      const wallet = walletExists ?? await (await import("../lib/council/session")).hasCouncilWallet(org.orgPubkey);
      setChecked(!wallet ? "show" : "hide");
    } catch {
      setChecked("hide");
    }
  }, [org.myRole, org.orgPubkey, pending, walletExists]);

  useEffect(() => {
    // Deferred to a microtask: state updates land outside the effect commit.
    void Promise.resolve().then(() => {
      setChecked("checking");
      void recheck();
    });
  }, [recheck]);

  const start = async () => {
    setBusy(true);
    try {
      const { requireSigner } = await import("../lib/auth");
      const session = await import("../lib/council/session");
      const council = org.config?.council ?? [];
      if (council.length < 2) throw new Error("A council wallet needs at least two members");
      await session.startCouncilTreasuryDkg(
        requireSigner(),
        org.orgPubkey!,
        council,
        Math.max(2, Math.min(org.config!.threshold, council.length)),
      );
      toast.success(
        "Founding ceremony announced — every founding member adds their key from their org home",
      );
      onStarted?.();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      void recheck();
    }
  };

  if (checked !== "show") {
    if (checked !== "checking") return null;
    return <DkgCheckingCard />;
  }
  return (
    <Card className="border-primary/40 bg-primary-dim/30 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-sm font-medium">
            <ShieldCheck className="h-4 w-4 text-primary" /> Council wallet not created yet
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            This org has no council wallet and no founding ceremony on the relays —
            the ceremony announcement never made it out. Start it now: every founding
            member then adds their signer key from their org home, and the wallet
            completes when all are in.
          </p>
        </div>
      </div>
      <div className="mt-4">
        <Button variant="primary" size="sm" onClick={start} disabled={busy}>
          <KeyRound className="h-3.5 w-3.5" />
          {busy ? "Announcing ceremony…" : "Start founding ceremony"}
        </Button>
      </div>
    </Card>
  );
}
