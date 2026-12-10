import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { ArrowRight, Building2, Plus, Send, ShieldCheck, Users, Vote } from "lucide-react";
import { useAuth } from "../../lib/auth";
import { Gavel, KeyRound, MessageSquare, UserPlus, type LucideIcon } from "lucide-react";
import { createOrg, joinOrg, npubToHex, shortNpub, useOrg, type OrgState } from "../../lib/org";
import { switchOrg, useMyOrgs } from "../../lib/orgs";
import { profileLabel, profileSubtitle, useProfile, useProfiles } from "../../lib/profile";
import { useSettings } from "../../lib/settings";
import { Badge, Button, Card, Field, Input, PageHeader } from "../../components/ui";
import { OrgWalletNote } from "../../components/OrgWalletNote";
import { DkgCeremonyPanel, DkgCheckingCard, DkgRepairPanel } from "../../components/DkgCeremonyPanel";
import { captureEvent } from "../../lib/analytics";

const relationLabel = {
  council: "You're an admin",
  member: "You're a member",
  pending: "Request pending",
  known: "Known",
} as const;

/**
 * Post-creation confirmation. The treasury seed was generated and encrypted
 * into one share per admin (kind 30079) — it is never displayed, copied or
 * exported in plain text. Admins decrypt their share in memory only to sign.
 */
function CreatedOrgCard({ onDone, walletMode }: { onDone: () => void; walletMode: "standard" | "dkg" }) {
  return (
    <div className="max-w-2xl space-y-4">
      <Card className="border-primary/40 bg-primary-dim p-6">
        <div className="font-mono text-[11px] uppercase tracking-wider text-primary">
          TREASURY SECURED
        </div>
        <h2 className="mt-2 text-xl font-serif italic">Your organization is live</h2>
        {walletMode === "dkg" ? (
          <>
            <p className="mt-2 text-sm text-muted-foreground">
              The council wallet is being generated <strong>jointly by the founding
              council</strong> — no device, including yours, ever holds a wallet key.
            </p>
            <p className="mt-2 text-sm text-muted-foreground">
              Your randomness is already published. The wallet completes when every
              founding member has contributed theirs — they contribute automatically
              the first time they open this org. Track progress on the treasury page.
            </p>
          </>
        ) : (
          <>
            <p className="mt-2 text-sm text-muted-foreground">
              The vault key was generated and split into one encrypted share per administrator.
              It is never shown or exported in plain text — each admin decrypts their share in
              memory only to sign org events and operate the wallet.
            </p>
            <p className="mt-2 text-sm text-muted-foreground">
              Your wallet is already open for this session. Other admins open it from the
              treasury page, which decrypts their own share from the relays.
            </p>
          </>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Link
            to="/app/treasury"
            onClick={onDone}
            className="flex items-center gap-1 text-sm text-primary hover:underline"
          >
            Continue to treasury <ArrowRight className="h-3.5 w-3.5" />
          </Link>
          <button type="button" onClick={onDone} className="text-xs text-muted-foreground hover:text-foreground">
            Go to org home
          </button>
        </div>
      </Card>
    </div>
  );
}

/** First-run onboarding and the list of orgs found for this Nostr identity. */
/** Org list + create/join forms — used on the onboarding page and the dashboard. */

/**
 * "Action needed" — the top-of-home block that answers "what do I do now?".
 * Derived per signing key from live org state: publish signer key, vote,
 * sync the vault, execute passed payments, review join requests. When
 * nothing is pending it shows a muted caught-up state, so the page never
 * leaves a member wondering.
 */
function HomeActions({ org, myPubkey }: { org: OrgState; myPubkey?: string }) {
  const canManage = org.myRole === "admin";
  const myMember = myPubkey ? org.members.find((m) => m.pubkey === myPubkey) : undefined;
  const myKeyPublished = Boolean(myMember?.vaultXOnly);
  const config = org.config;
  const vaultIncomplete = !org.vaultComplete && (config?.vaultSigners?.length ?? 0) > 0;
  const needsMyVote = org.proposals.filter(
    (p) => !p.executed && !p.passed && !p.votes.some((v) => v.author === myPubkey),
  );
  const passedPayments = org.proposals.filter((p) => p.type === "payment" && p.passed && !p.executed);
  // Keys published by other members that the vault config doesn't include
  // yet — syncing the config pulls them in (council action).
  const unSyncedKeys = canManage && config
    ? org.members.filter(
        (m) => m.pubkey !== myPubkey && m.vaultXOnly && !config.vaultSigners.includes(m.vaultXOnly),
      ).length
    : 0;

  const actions: { icon: LucideIcon; title: string; detail?: string; to: string; cta: string }[] = [];
  if (vaultIncomplete && !myKeyPublished) {
    actions.push({
      icon: KeyRound,
      title: "Publish your signer key",
      detail: "The on-chain vault is waiting for member signer keys — deposits to the vault address are not withdrawable until the threshold is met.",
      to: "/app/members",
      cta: "Publish key",
    });
  }
  if (unSyncedKeys > 0) {
    actions.push({
      icon: ShieldCheck,
      title: `Sync vault signers (${unSyncedKeys} new key${unSyncedKeys === 1 ? "" : "s"} published)`,
      detail: "Members published signer keys that are not in the vault config yet — sync to pull them in.",
      to: "/app/members",
      cta: "Sync vault",
    });
  }
  if (needsMyVote.length > 0) {
    const titles = needsMyVote.slice(0, 2).map((p) => p.title);
    actions.push({
      icon: Vote,
      title: `Vote on ${needsMyVote.length} open proposal${needsMyVote.length === 1 ? "" : "s"}`,
      detail: titles.length ? titles.join(" · ") : undefined,
      to: "/app/proposals",
      cta: "Vote now",
    });
  }
  if (canManage && passedPayments.length > 0) {
    actions.push({
      icon: Send,
      title: `Execute ${passedPayments.length} passed payment${passedPayments.length === 1 ? "" : "s"}`,
      detail: "Approved by the council — the payment form is unlocked on the payments page.",
      to: "/app/payments",
      cta: "Review payments",
    });
  }
  if (canManage && org.joinRequests.length > 0) {
    actions.push({
      icon: UserPlus,
      title: `Review ${org.joinRequests.length} join request${org.joinRequests.length === 1 ? "" : "s"}`,
      to: "/app/members",
      cta: "Review requests",
    });
  }

  if (actions.length === 0) {
    return (
      <Card className="p-4 flex items-center gap-3 text-sm text-muted-foreground">
        <ShieldCheck className="h-4 w-4 text-[var(--green)] shrink-0" />
        All caught up — nothing needs your attention right now.
      </Card>
    );
  }

  return (
    <Card className="overflow-hidden border-primary/40 bg-primary-dim/20">
      <div className="px-5 py-3.5 border-b border-border flex items-center gap-2">
        <span className="font-mono text-[11px] uppercase tracking-wider text-primary">Action needed</span>
        <span className="h-4 w-px bg-border" />
        <span className="text-xs text-muted-foreground">what to do next in {org.config?.name ?? "this org"}</span>
      </div>
      <div className="divide-y divide-border">
        {actions.map((action) => (
          <Link
            key={action.title}
            to={action.to}
            className="flex items-center gap-3.5 px-5 py-3.5 transition hover:bg-bg-elev-2/40"
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary-dim text-primary">
              <action.icon className="h-4 w-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium">{action.title}</span>
              {action.detail && (
                <span className="mt-0.5 block text-xs text-muted-foreground">{action.detail}</span>
              )}
            </span>
            <span className="shrink-0 inline-flex items-center gap-1 text-xs font-mono text-primary">
              {action.cta} <ArrowRight className="h-3.5 w-3.5" />
            </span>
          </Link>
        ))}
      </div>
    </Card>
  );
}

function OrgSetupPanel({ onCreated }: { onCreated: (mode: "standard" | "dkg") => void }) {
  const { orgs, loading, reload } = useMyOrgs();
  const settings = useSettings();
  const [mode, setMode] = useState<"list" | "create" | "join">("list");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [threshold, setThreshold] = useState(1);
  const [council, setCouncil] = useState("");
  const [joinNpub, setJoinNpub] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [walletMode, setWalletMode] = useState<"standard" | "dkg">("standard");

  // Discovery runs once on mount — an invitee who is already signed in when
  // the creator publishes the org would otherwise never see it without a
  // manual refresh. Re-run discovery periodically while the panel is open.
  useEffect(() => {
    const timer = setInterval(reload, 30_000);
    return () => clearInterval(timer);
  }, [reload]);

  const submitCreate = async () => {
    if (!name.trim()) return toast.error("Give your organization a name");
    if (walletMode === "dkg" && threshold < 2) {
      return toast.error("The advanced wallet needs at least 2 approvals — every founding member is a key holder");
    }
    setBusy(true);
    try {
      const npubs = council.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
      for (const npub of npubs) npubToHex(npub);
      await createOrg({
        name: name.trim(),
        description: description.trim(),
        threshold,
        councilNpubs: npubs,
        walletMode,
      });
      captureEvent("organization_created", {
        approval_threshold: threshold,
        invited_council_members: npubs.length,
        wallet_mode: walletMode,
      });
      onCreated(walletMode);
      reload();
      toast.success(
        walletMode === "dkg"
          ? "Organization created — founding ceremony started, your randomness is published"
          : "Organization created — vault key encrypted into admin shares",
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const submitJoin = async () => {
    try {
      npubToHex(joinNpub.trim());
    } catch {
      return toast.error("That organization address is not valid");
    }
    setBusy(true);
    try {
      await joinOrg(note.trim(), joinNpub.trim());
      captureEvent("organization_join_requested");
      toast.success("Request sent — an admin will review it");
      setMode("list");
      reload();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {mode === "list" && (
        <>
          <Card className="overflow-hidden">
            <div className="flex items-center justify-between border-b border-border px-5 py-4">
              <div className="font-medium">Your organizations</div>
              <span className="font-mono text-[11px] text-muted-foreground">
                {loading ? "SEARCHING…" : `${orgs.length} FOUND`}
              </span>
            </div>
            {orgs.length === 0 && !loading && (
              <div className="px-5 py-8 text-sm text-muted-foreground">
                No organizations yet. Join one with an invite address, or create your own.
              </div>
            )}
            <div className="divide-y divide-border">
              {orgs.map((item) => {
                const active = settings.activeOrgNpub === item.npub;
                return (
                  <div key={item.pubkey} className="flex flex-wrap items-center gap-3 px-5 py-4">
                    <div className="flex h-10 w-10 items-center justify-center rounded-md bg-primary-dim text-primary">
                      <Building2 className="h-5 w-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium">{item.name}</div>
                      <div className="mt-0.5 font-mono text-[11px] text-muted-foreground-2">
                        {shortNpub(item.npub)} · {item.config ? `${item.config.threshold}-of-${item.config.vaultSigners.length} vault` : "waiting for config"}
                      </div>
                    </div>
                    <Badge tone={item.relation === "council" ? "brand" : item.relation === "pending" ? "warn" : "neutral"}>
                      {relationLabel[item.relation]}
                    </Badge>
                    {active ? (
                      <Link to="/app/treasury"><Button variant="primary" size="sm">Open</Button></Link>
                    ) : (
                      <Button onClick={() => switchOrg(item.npub)}>
                        Switch
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          </Card>

          <div className="grid gap-4 sm:grid-cols-2">
            <Card className="p-6">
              <Plus className="h-6 w-6 text-primary" />
              <div className="mt-3 font-medium">Create an organization</div>
              <p className="mt-1 text-xs text-muted-foreground">
                Set the name, invite your co-signers and set up the shared vault.
              </p>
              <Button className="mt-4" onClick={() => setMode("create")}>Start a group</Button>
            </Card>
            <Card className="p-6">
              <Users className="h-6 w-6 text-primary" />
              <div className="mt-3 font-medium">Join an organization</div>
              <p className="mt-1 text-xs text-muted-foreground">
                Paste the org address from your invitation and send a short request.
              </p>
              <Button className="mt-4" onClick={() => setMode("join")}>Join a group</Button>
            </Card>
          </div>
        </>
      )}

      {mode === "create" && (
        <Card className="max-w-2xl space-y-4 p-6">
          <PageHeader title="Create an organization" description="You can invite other Nostr keys next." />
          <Field label="Organization name">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Plebs Label" />
          </Field>
          <Field label="What does it do?">
            <Input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="A music co-op paying collaborators from a shared budget."
            />
          </Field>
          <Field label="Invite members" hint="Nostr addresses (npub1…), separated by spaces or commas. Optional.">
            <Input
              value={council}
              onChange={(e) => setCouncil(e.target.value)}
              placeholder="npub1…, npub1…"
              className="font-mono"
            />
          </Field>
          <Field label="Approvals needed" hint="How many admins must agree before money moves.">
            <Input
              type="number"
              min={1}
              max={9}
              value={threshold}
              onChange={(e) => setThreshold(Number(e.target.value) || 1)}
              className="w-24 font-mono"
            />
          </Field>
          <Field
            label="Wallet security"
            hint={walletMode === "dkg"
              ? "Every founding member must open this org once to complete the wallet."
              : "The creator's device generates and splits the keys at creation."}
          >
            <div className="grid gap-2 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => setWalletMode("standard")}
                className={`rounded-md border p-3 text-left transition ${
                  walletMode === "standard"
                    ? "border-primary bg-primary-dim"
                    : "border-border bg-bg-elev-2/50 hover:border-border-bright"
                }`}
              >
                <div className="flex items-center gap-2 text-sm font-medium">
                  <KeyRound className="h-3.5 w-3.5 text-primary" /> Standard
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  Keys generated on your device, split into encrypted admin shares. Instant.
                </div>
              </button>
              <button
                type="button"
                onClick={() => setWalletMode("dkg")}
                className={`rounded-md border p-3 text-left transition ${
                  walletMode === "dkg"
                    ? "border-primary bg-primary-dim"
                    : "border-border bg-bg-elev-2/50 hover:border-border-bright"
                }`}
              >
                <div className="flex items-center gap-2 text-sm font-medium">
                  <ShieldCheck className="h-3.5 w-3.5 text-primary" /> Advanced <span className="font-mono text-[10px] uppercase tracking-wider text-primary">no seed ever</span>
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  Keys generated jointly by the council. No device ever holds a
                  wallet key — needs every founding member to participate once.
                </div>
              </button>
            </div>
          </Field>
          <div className="flex flex-wrap gap-3 border-t border-border pt-4">
            <Button variant="primary" onClick={submitCreate} disabled={busy}>
              {busy ? (walletMode === "dkg" ? "Starting ceremony…" : "Publishing…") : "Create organization"}
            </Button>
            <Button onClick={() => setMode("list")}>Cancel</Button>
          </div>
        </Card>
      )}

      {mode === "join" && (
        <Card className="max-w-2xl space-y-4 p-6">
          <PageHeader title="Join an organization" description="Ask an admin to add you to the group." />
          <Field label="Organization address" hint="The npub1… address shared in your invitation.">
            <Input
              value={joinNpub}
              onChange={(e) => setJoinNpub(e.target.value)}
              placeholder="npub1…"
              className="font-mono"
            />
          </Field>
          <Field label="Message for the admins">
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={3}
              placeholder="Hi, I'm Lina — I work on the studio budget."
              className="w-full resize-none rounded-md border border-border bg-bg-elev-2/50 px-3 py-2 text-sm focus:outline-none focus:border-primary/60"
            />
          </Field>
          <div className="flex flex-wrap gap-3 border-t border-border pt-4">
            <Button variant="primary" onClick={submitJoin} disabled={busy || !joinNpub.trim()}>
              <Send className="h-4 w-4" /> {busy ? "Sending…" : "Send request"}
            </Button>
            <Button onClick={() => setMode("list")}>Cancel</Button>
          </div>
        </Card>
      )}
    </div>
  );
}

/** Full-page onboarding for keys without an org: greeting + the org panel. */
function OrgSetup({ onCreated }: { onCreated: (mode: "standard" | "dkg") => void }) {
  const signer = useAuth().signer!;
  const profile = useProfile(signer.pubkey);
  return (
    <div className="max-w-4xl space-y-6">
      <PageHeader
        title={`Hello, ${profileLabel(signer.pubkey, profile)}`}
        description={
          profileSubtitle(profile)
            ? `${profileSubtitle(profile)} · Your account is portable — it works across devices and apps. Pick an organization below, or start one.`
            : "Your account is portable — it works across devices and apps. Pick an organization below, or start one."
        }
        action={<Link to="/app/profile" className="text-sm text-primary hover:underline">Edit my profile →</Link>}
      />
      <OrgSetupPanel onCreated={onCreated} />
    </div>
  );
}

export function AppIndexPage() {
  const org = useOrg();
  const signer = useAuth().signer;
  const [created, setCreated] = useState(false);
  const [createdWalletMode, setCreatedWalletMode] = useState<"standard" | "dkg">("standard");
  const [showOrgPanel, setShowOrgPanel] = useState(false);
  const [dkgPending, setDkgPending] = useState(false);
  const [dkgChecking, setDkgChecking] = useState(true);
  const [walletExists, setWalletExists] = useState<boolean | undefined>(undefined);
  // Unconditional: hooks must run before any early return below.
  const activityProfiles = useProfiles([...new Set(org.activity.map((item) => item.author))]);

  // Pending founding ceremony (DKG wallets) or missing council wallet? Both
  // relay checks run in parallel — a founding member's first stop after
  // signing in is the contribute card right here on the org home.
  useEffect(() => {
    // Deferred to a microtask: state updates land outside the effect commit.
    void Promise.resolve().then(async () => {
      try {
        const hasAccess = org.myRole === "admin" || org.myRole === "member";
        if (!org.orgPubkey || !hasAccess) {
          setDkgPending(false);
          setWalletExists(undefined);
          return;
        }
        const { getAuth } = await import("../../lib/auth");
        const current = getAuth().signer;
        if (!current) return;
        const session = await import("../../lib/council/session");
        const [pending, wallet] = await Promise.all([
          session.hasPendingDkgCeremony(current.pubkey),
          session.hasCouncilWallet(org.orgPubkey),
        ]);
        // A published wallet config means the ceremony is DONE — old
        // announcement events stay on the relays forever and would otherwise
        // keep the ceremony card (and its loading state) looping.
        setDkgPending(pending && !wallet);
        setWalletExists(wallet);
        console.info("[bitmoot] home dkg state:", { pending, wallet });
      } catch {
        setDkgPending(false);
        setWalletExists(undefined);
      } finally {
        setDkgChecking(false);
      }
    });
  }, [org.myRole, org.orgPubkey]);

  if (created) return <CreatedOrgCard onDone={() => setCreated(false)} walletMode={createdWalletMode} />;

  const hasOrgAccess = org.myRole === "admin" || org.myRole === "member";
  if (!org.orgPubkey || !hasOrgAccess) return <OrgSetup onCreated={(mode) => { setCreatedWalletMode(mode); setCreated(true); }} />;

  const canManage = org.myRole === "admin";
  const needsMyVote = org.proposals.filter(
    (p) =>
      !p.executed &&
      !p.passed &&
      !p.votes.some((vote) => vote.author === signer?.pubkey),
  );
  const passedPayments = org.proposals.filter(
    (p) => p.type === "payment" && p.passed && !p.executed,
  );
  const activity = org.activity;
  const activityIcon: Record<string, LucideIcon> = {
    proposal: Vote,
    payment: Send,
    config: Gavel,
    post: MessageSquare,
    join: UserPlus,
    share: KeyRound,
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={org.config?.name ?? "Organization"}
        description={org.config?.description || "Everything your group needs in one place."}
        action={
          <Badge tone={org.seedUnlocked ? "good" : "warn"}>
            {org.seedUnlocked ? "WALLET OPEN" : "WALLET LOCKED"}
          </Badge>
        }
      />

      <HomeActions org={org} myPubkey={signer?.pubkey} />

      <OrgWalletNote org={org} compact />

      {dkgChecking ? (
        <DkgCheckingCard />
      ) : dkgPending ? (
        <DkgCeremonyPanel onReady={() => { setDkgPending(false); setWalletExists(true); }} />
      ) : (
        <DkgRepairPanel pending={false} walletExists={walletExists} onStarted={() => setDkgPending(true)} />
      )}

      <Card className="overflow-hidden">
        <button
          onClick={() => setShowOrgPanel((v) => !v)}
          className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left transition hover:bg-bg-elev-2/40"
        >
          <div className="min-w-0">
            <div className="text-sm font-medium">Switch, create or join an organization</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              Your key can belong to several orgs — the workspace follows your choice.
            </div>
          </div>
          <Building2 className="h-4 w-4 shrink-0 text-primary" />
        </button>
        {showOrgPanel && (
          <div className="border-t border-border p-5">
            <OrgSetupPanel
              onCreated={(mode) => {
                setShowOrgPanel(false);
                setCreatedWalletMode(mode);
                setCreated(true);
              }}
            />
          </div>
        )}
      </Card>

      <div className="grid gap-4 md:grid-cols-3">
        <Card className="border-primary/40 bg-primary-dim/20 p-5">
          <div className="font-mono text-[11px] uppercase tracking-wider text-primary">Needs your vote</div>
          <div className="mt-2 text-3xl font-semibold text-primary">{needsMyVote.length}</div>
          <p className="mt-1 text-xs text-muted-foreground">
            {passedPayments.length
              ? `${passedPayments.length} passed payment${passedPayments.length === 1 ? "" : "s"} waiting to be paid`
              : "No passed payments waiting"}
          </p>
          <Link
            to={needsMyVote.length ? "/app/proposals" : passedPayments.length ? "/app/payments" : "/app/proposals"}
            className="mt-4 inline-flex h-10 w-full items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
          >
            <Vote className="h-4 w-4" />
            {needsMyVote.length ? "Vote now" : passedPayments.length ? "Review payment" : "Review proposals"}
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </Card>
        <Card className="p-5">
          <div className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Group vault</div>
          <div className="mt-2 text-3xl font-semibold">
            {org.config?.threshold ?? "M"}<span className="text-muted-foreground">/{org.config?.vaultSigners.length ?? "N"}</span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {org.vaultComplete ? "Taproot multisig ready" : "Waiting for member signer keys"}
          </p>
          <Link to="/app/treasury" className="mt-4 inline-flex items-center gap-1 text-sm text-primary hover:underline">
            Open treasury <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </Card>
        <Card className="p-5">
          <div className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">Members</div>
          <div className="mt-2 text-3xl font-semibold">{org.members.length}</div>
          <p className="mt-1 text-xs text-muted-foreground">
            {canManage ? `${org.joinRequests.length} join requests to review` : "Taproot signers for the shared wallet"}
          </p>
          <Link to="/app/members" className="mt-4 inline-flex items-center gap-1 text-sm text-primary hover:underline">
            {canManage ? "Manage members" : "View members"} <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </Card>
      </div>

      <Card className="overflow-hidden">
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div className="font-medium">Latest activity</div>
          <Link to="/app/feed" className="text-xs text-primary hover:underline">Open feed →</Link>
        </div>
        {activity.length === 0 ? (
          <div className="px-5 py-8 text-sm text-muted-foreground">
            No activity yet — proposals, payments, config changes and posts will appear here.
          </div>
        ) : (
          <div className="max-h-[32rem] divide-y divide-border overflow-y-auto">
            {activity.map((item) => {
              const Icon = activityIcon[item.type] ?? Vote;
              const body = (
                <>
                  <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary-dim text-primary">
                    <Icon className="h-3.5 w-3.5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm text-foreground/90" title={item.label}>
                      {item.label}
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-muted-foreground-2">
                      {profileLabel(item.author, activityProfiles[item.author])} ·{" "}
                      {new Date(item.createdAt * 1000).toLocaleString()}
                    </div>
                  </div>
                </>
              );
              const cls = "flex flex-wrap items-start gap-3 px-5 py-3.5 transition hover:bg-bg-elev-2/40";
              if (item.proposalId) {
                return (
                  <Link key={item.id} to="/app/proposals" className={cls + " block"}>
                    {body}
                  </Link>
                );
              }
              if (item.postId) {
                return (
                  <Link key={item.id} to="/app/feed" className={cls + " block"}>
                    {body}
                  </Link>
                );
              }
              return <div key={item.id} className={cls}>{body}</div>;
            })}
          </div>
        )}
      </Card>
    </div>
  );
}
