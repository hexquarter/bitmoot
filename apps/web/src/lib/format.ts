/** Small formatting helpers shared by the money pages. */

export function fmtSats(n: bigint | number): string {
  return Number(n).toLocaleString("en-US");
}

/** ₿ display with trailing zeros trimmed — 284700000 sats → "2.847". */
export function fmtBtc(n: bigint | number): string {
  return (Number(n) / 1e8).toFixed(4).replace(/\.?0+$/, "");
}

export function timeAgo(epochSeconds: number): string {
  if (!epochSeconds) return "";
  const secs = Math.max(0, Math.floor(Date.now() / 1000) - epochSeconds);
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Which rail a wallet transfer moved on, from the SDK payment method. */
export function transferRail(type: string): "onchain" | "lightning" | "spark" | "token" {
  if (type === "bitcoinAddress" || type === "withdraw") return "onchain";
  if (type === "bolt11Invoice" || type === "sparkInvoice" || type === "lightning") return "lightning";
  if (type === "token") return "token";
  return "spark";
}
