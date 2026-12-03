import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { KeyRound, RefreshCw, ShieldCheck, Users } from "lucide-react";
import { useAuth } from "../lib/auth";
import { shortNpub } from "../lib/org";
import { Badge, Button, Card } from "./ui";

interface CeremonyStatus {
  pending: boolean;
  ceremonyId: string;
  contributed: number;
  total: number;
  complete: boolean;
  members: string[];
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

  const poll = useCallback(async () => {
    if (!signer) return;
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
        setBusy("finalize");
        try {
          await session.finalizeCouncilDkg(signer);
          toast.success("Council wallet created — no seed exists anywhere");
          onReady?.();
          setStatus(null);
        } catch (e) {
          toast.error(e instanceof Error ? e.message : String(e));
        } finally {
          setBusy(null);
        }
      }
    } catch (e) {
      console.warn("[dkg] status poll failed:", e);
    }
  }, [signer, onReady]);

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
    try {
      const session = await import("../lib/council/session");
      await session.contributeToPendingDkgCeremony(signer);
      setMyContribution("in");
      toast.success("Your randomness is published — verified against the public commitments");
      await poll();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  if (!status) return null;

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
            {busy === "contribute" ? "Publishing your randomness…" : "Contribute my randomness"}
          </Button>
        ) : (
          <span className="inline-flex items-center gap-1.5 rounded-md border border-primary/40 bg-primary-dim px-3 py-1.5 text-xs text-primary">
            <ShieldCheck className="h-3.5 w-3.5" /> Your randomness is published
          </span>
        )}
        {remaining > 0 ? (
          <span className="text-xs text-muted-foreground">
            Waiting for {remaining} founding member{remaining === 1 ? "" : "s"} to open this org —
            they contribute automatically on their first unlock.
          </span>
        ) : busy === "finalize" ? (
          <span className="text-xs text-primary">Assembling the joint keys and publishing the config…</span>
        ) : null}
      </div>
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
