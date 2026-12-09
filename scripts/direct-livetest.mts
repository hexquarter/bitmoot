import WebSocket from "ws";
const RELAY = "ws://62.83.177.125:7777";
const sub = new WebSocket(RELAY);
let got = 0;
sub.on("open", () => sub.send(JSON.stringify(["REQ", "s1", { kinds: [30084], limit: 5 }])));
sub.on("close", (c, r) => console.log("SUB CLOSED:", c, String(r).slice(0, 40)));
sub.on("error", (e) => console.log("SUB ERROR:", String(e).slice(0, 60)));
sub.on("message", (m) => {
  try {
    const d = JSON.parse(String(m));
    if (d[0] === "EVENT") { got++; console.log("SUB EVENT:", String(d[2]?.content ?? "").slice(0, 26)); }
  } catch { /* non-JSON frame */ }
});
await new Promise((r) => setTimeout(r, 1500));
const pub = new WebSocket(RELAY);
const unsigned = {
  id: "f".repeat(64), pubkey: "a".repeat(64), created_at: Math.floor(Date.now() / 1000),
  kind: 30084, tags: [["d", "direct-test"]],
  content: JSON.stringify({ v: 1, roundId: "direct-test", from: 1, kind: "announce", R: "aa", pk: "bb" }),
  sig: "b".repeat(128),
};
pub.on("open", () => pub.send(JSON.stringify(["EVENT", unsigned])));
pub.on("close", (c) => console.log("PUB CLOSED:", c));
pub.on("message", (m) => { try { console.log("PUB:", String(m).slice(0, 60)); } catch { /* ignore */ } });
await new Promise((r) => setTimeout(r, 3000));
console.log("DIRECT live got:", got, "(unsigned event will be rejected — the SUB's lifetime is what we test)");
process.exit(0);
