import { SimplePool } from "nostr-tools";
const pool = new SimplePool();
const wire = process.argv[2];
const all = await pool.querySync(["wss://relay.bitmoot.xyz"], { kinds: [30084], limit: 400 } as never, { maxWait: 5000 });
const mine = all.filter((e) => (e.tags.find((t) => t[0] === "round")?.[1] ?? "") === wire);
console.log("round messages:", mine.length);
const by: Record<string, number> = {};
for (const e of mine) {
  const p = JSON.parse(e.content) as { kind?: string; from?: number };
  by[`${p.kind}:from${p.from}`] = (by[`${p.kind}:from${p.from}`] ?? 0) + 1;
}
console.log(JSON.stringify(by));
process.exit(0);
