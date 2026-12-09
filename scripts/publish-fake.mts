import { readFileSync } from "fs";
import WebSocket from "ws";
const fixRelayTag = (t: { tags: string[][] }) => ({ ...t, tags: t.tags.map((x) => (x[0] === "relay" ? ["relay", x[1].replace(/\/+$/, "")] : x)) });
const skHex = readFileSync("/tmp/fake-sk.txt", "utf8").trim();
const sk = new Uint8Array(32);
for (let i = 0; i < 32; i++) sk[i] = parseInt(skHex.slice(i * 2, i * 2 + 2), 16);
const RELAY = "wss://relay.bitmoot.xyz";
const { SimplePool, finalizeEvent } = await import("nostr-tools");
const pool = new SimplePool({ automaticallyAuth: () => (t) => Promise.resolve(finalizeEvent(fixRelayTag(t) as never, sk)) } as never);
const ev = JSON.parse(readFileSync("/tmp/fake-partial.json", "utf8"));
(ev as { protected?: boolean }).protected = true;
for (let i = 1; i <= 3; i++) {
  const settled = await Promise.allSettled(pool.publish([RELAY], ev, { onauth: (t) => Promise.resolve(finalizeEvent(fixRelayTag(t) as never, sk)) }));
  const ok = settled.some((r) => r.status === "fulfilled");
  console.log(`fake partial publish #${i}:`, ok ? "OK" : settled.map((r) => String(r.reason).slice(0, 60)));
  if (ok) break;
  await new Promise((r) => setTimeout(r, 800));
}
process.exit(0);
