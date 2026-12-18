import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Bitcoin, Check, Copy, Zap, Wallet, AtSign } from "lucide-react";
import { toast } from "sonner";
import type { OrgLightningAddress } from "../lib/spark";

/**
 * The receive panel: one rail per tab, each showing a scannable QR and the
 * address with a copy affordance. Replaces the stacked list — the payer
 * picks the rail first, then gets exactly what they need for it.
 */

type Rail = "lightning" | "spark" | "onchain";

const TABS: { key: Rail; label: string; icon: typeof Zap; caption: string }[] = [
  { key: "lightning", label: "Lightning", icon: Zap, caption: "Instant · any Lightning wallet" },
  { key: "spark", label: "Spark", icon: Wallet, caption: "Spark transfers & USDB" },
  { key: "onchain", label: "On-chain", icon: Bitcoin, caption: "L1 deposit, auto-claimed" },
];

function copyAddress(text: string) {
  navigator.clipboard?.writeText(text);
  toast.success("Address copied");
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={() => {
        copyAddress(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      }}
      className={
        "h-9 px-4 rounded-md text-xs font-medium flex items-center gap-2 transition border " +
        (copied
          ? "border-[var(--green)]/50 bg-[var(--green)]/10 text-[var(--green)]"
          : "border-border bg-background text-foreground hover:border-border-bright")
      }
    >
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      {copied ? "Copied" : "Copy address"}
    </button>
  );
}

function AddressBlock({
  address,
  uri,
  caption,
}: {
  address: string;
  uri: string;
  caption: string;
}) {
  return (
    <div className="flex flex-col sm:flex-row items-center gap-4">
      <div className="shrink-0 rounded-xl bg-white p-3 shadow-[0_8px_30px_-12px_rgba(0,0,0,0.45)] ring-1 ring-black/5">
        <QRCodeSVG value={uri} size={148} level="M" marginSize={1} />
      </div>
      <div className="min-w-0 flex-1 space-y-3">
        <div className="rounded-lg border border-border bg-background px-3 py-2.5">
          <div className="font-mono text-[11px] leading-relaxed break-all select-all">{address}</div>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <CopyButton text={address} />
          <span className="text-[10px] font-mono uppercase tracking-wider text-muted-foreground-2">
            {caption}
          </span>
        </div>
      </div>
    </div>
  );
}

export function ReceivePanel({
  sparkAddress,
  depositAddress,
  lightningAddr,
  lnUsername,
  busy,
  canRegister,
  onRegisterLn,
  onRemoveLn,
  onLnUsernameChange,
}: {
  sparkAddress: string | null;
  depositAddress: string | null;
  lightningAddr: OrgLightningAddress | null;
  lnUsername: string;
  busy: string | null;
  canRegister: boolean;
  onRegisterLn: () => void;
  onRemoveLn: () => void;
  onLnUsernameChange: (value: string) => void;
}) {
  const [rail, setRail] = useState<Rail>("lightning");
  const tab = TABS.find((t) => t.key === rail)!;

  return (
    <div className="space-y-4">
      {/* Rail selector */}
      <div
        role="tablist"
        aria-label="Receive rail"
        className="inline-flex rounded-full border border-border bg-background p-1 gap-1"
      >
        {TABS.map((t) => {
          const selected = t.key === rail;
          const disabled =
            (t.key === "spark" && !sparkAddress) || (t.key === "onchain" && !depositAddress);
          const Icon = t.icon;
          return (
            <button
              key={t.key}
              role="tab"
              aria-selected={selected}
              disabled={disabled}
              onClick={() => setRail(t.key)}
              className={
                "h-9 px-4 rounded-full text-xs font-medium flex items-center gap-2 transition-all " +
                (selected
                  ? "bg-primary/15 text-primary shadow-[inset_0_0_0_1px_rgba(247,147,26,0.35)]"
                  : "text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:cursor-not-allowed")
              }
            >
              <Icon className={"h-3.5 w-3.5" + (t.key === "lightning" ? " text-[var(--yellow)]" : "")} />
              {t.label}
            </button>
          );
        })}
      </div>

      {/* Selected rail */}
      <div role="tabpanel" className="rounded-xl border border-border bg-bg-elev-2/40 p-4 sm:p-5">
        <div className="mb-3 flex items-center gap-2 text-[10px] font-mono uppercase tracking-wider text-muted-foreground-2">
          <tab.icon className="h-3.5 w-3.5" />
          {tab.caption}
        </div>

        {rail === "lightning" &&
          (lightningAddr ? (
            <div className="space-y-3">
              <AddressBlock
                address={lightningAddr.address}
                uri={`lightning:${lightningAddr.address}`}
                caption="LUD-16 · scans with any Lightning wallet"
              />
              {canRegister && (
                <button
                  onClick={onRemoveLn}
                  disabled={busy === "lnaddr-del"}
                  className="text-[11px] text-destructive hover:underline flex items-center gap-1 disabled:opacity-50"
                >
                  {busy === "lnaddr-del" ? "Removing…" : "Remove lightning address"}
                </button>
              )}
            </div>
          ) : canRegister ? (
            <div className="space-y-3">
              <div className="flex gap-2">
                <div className="relative flex-1 min-w-0">
                  <AtSign className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                  <input
                    value={lnUsername}
                    onChange={(e) => onLnUsernameChange(e.target.value)}
                    placeholder="choose-a-name"
                    className="h-10 w-full rounded-md border border-border bg-background pl-9 pr-3 font-mono text-xs focus:outline-none focus:border-primary/60"
                  />
                </div>
                <button
                  onClick={onRegisterLn}
                  disabled={busy === "lnaddr" || !lnUsername.trim()}
                  className="h-10 shrink-0 px-4 rounded-md bg-primary text-primary-foreground text-xs font-medium hover:opacity-90 transition disabled:opacity-50"
                >
                  {busy === "lnaddr" ? "Registering…" : "Create address"}
                </button>
              </div>
              <p className="text-[10px] text-muted-foreground-2">
                A name@domain identifier — more interoperable than a raw Spark address.
              </p>
            </div>
          ) : (
            <p className="text-[11px] text-muted-foreground">
              No lightning address registered. Unlock the treasury as an admin to create one.
            </p>
          ))}

        {rail === "spark" &&
          (sparkAddress ? (
            <AddressBlock
              address={sparkAddress}
              uri={sparkAddress}
              caption="Spark address · USDB lands here too"
            />
          ) : (
            <p className="text-[11px] text-muted-foreground">Unlock the treasury to see the Spark address.</p>
          ))}

        {rail === "onchain" &&
          (depositAddress ? (
            <AddressBlock
              address={depositAddress}
              uri={`bitcoin:${depositAddress}`}
              caption="Bitcoin L1 · claimed to the treasury"
            />
          ) : (
            <p className="text-[11px] text-muted-foreground">Unlock the treasury to see the deposit address.</p>
          ))}
      </div>
    </div>
  );
}
