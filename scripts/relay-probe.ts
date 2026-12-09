import { SimplePool, finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
const sk = generateSecretKey();
const target = getPublicKey(generateSecretKey());
const pool = new SimplePool();
const got: string[] = [];
pool.subscribeMany(["wss://nos.lol"], [{ kinds: [30083], "#p": [target] }] as never, {
  onevent: (e: { id: string }) => { got.push(e.id); },
});
await new Promise((r) => setTimeout(r, 2000));
const ev = finalizeEvent({ kind: 30083, created_at: Math.floor(Date.now() / 1000), tags: [["d", "livetest"], ["p", target]], content: JSON.stringify({ v: 1, op: "probe" }) }, sk);
await Promise.allSettled(pool.publish(["wss://nos.lol"], ev));
await new Promise((r) => setTimeout(r, 3000));
console.log("live delivery on nos.lol:", got.length, "of 1 expected");
process.exit(0);
