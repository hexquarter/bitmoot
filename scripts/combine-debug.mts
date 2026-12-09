import { SimplePool } from "nostr-tools";
import { secp256k1 } from "@noble/curves/secp256k1";
import { mod } from "@noble/curves/abstract/modular";
const CURVE_N = secp256k1.CURVE.n;
const pool = new SimplePool();
const wire = process.argv[2];
const all = await pool.querySync(["wss://relay.bitmoot.xyz"], { kinds: [30084], limit: 400 } as never, { maxWait: 5000 });
const mine = all.filter((e) => (e.tags.find((t) => t[0] === "round")?.[1] ?? "") === wire);
console.log("messages:", mine.length);
const announces = new Map<number, string>();
const partials = new Map<number, string>();
let digestHex = "", identityHex = "";
for (const e of mine) {
  const p = JSON.parse(e.content) as { roundId: string; from: number; kind: string; R?: string; sigma?: string };
  if (p.kind === "announce" && !announces.has(p.from)) announces.set(p.from, p.R!);
  if (p.kind === "partial" && !partials.has(p.from)) partials.set(p.from, p.sigma!);
}
const reqs = await pool.querySync(["wss://relay.bitmoot.xyz"], { kinds: [30083], "#d": [wire] } as never, { maxWait: 3000 });
if (reqs.length) {
  const detail = JSON.parse(JSON.parse(reqs[0].content).detail);
  digestHex = detail.digestHex; identityHex = detail.identityPubkeyHex;
}
let sigma = 0n;
for (const v of partials.values()) sigma = mod(sigma + BigInt("0x" + v), CURVE_N);
let sum = secp256k1.ProjectivePoint.ZERO;
for (const point of announces.values()) sum = sum.add(secp256k1.ProjectivePoint.fromHex(point));
const r = mod(sum.x, CURVE_N);
const s = sigma > CURVE_N / 2n ? CURVE_N - sigma : sigma;
const sig = new Uint8Array(64);
let rv = r; for (let i = 31; i >= 0; i--) { sig[i] = Number(rv & 0xffn); rv >>= 8n; }
let sv = s; for (let i = 31; i >= 0; i--) { sig[32 + i] = Number(sv & 0xffn); sv >>= 8n; }
const ok = secp256k1.verify(sig, Uint8Array.from(Buffer.from(digestHex, "hex")), Uint8Array.from(Buffer.from(identityHex, "hex")), { prehash: false });
console.log("offline verify:", ok);
console.log("r:", r.toString(16).slice(0, 30), "| s:", s.toString(16).slice(0, 30));
console.log("announces:", [...announces.keys()].sort().join(","), "partials:", [...partials.keys()].sort().join(","));
process.exit(0);
