import { SimplePool } from "nostr-tools";
import { secp256k1 } from "@noble/curves/secp256k1";
import { mod } from "@noble/curves/abstract/modular";
import { readFileSync } from "fs";
const CURVE_N = secp256k1.CURVE.n;
function modPow(b: bigint, e: bigint, m: bigint): bigint { let x = 1n; b %= m; while (e > 0n) { if (e & 1n) x = x * b % m; b = b * b % m; e >>= 1n; } return x; }
function hexToBig(h: string): bigint { return BigInt("0x" + h); }
const idBytes = Uint8Array.from(readFileSync("/tmp/e2e-identity-secret.txt", "utf8").trim().split(",").map((s) => parseInt(s, 10)));
let z = 0n; for (const b of idBytes) z = (z << 8n) | BigInt(b); z = mod(z, CURVE_N);
const pool = new SimplePool();
const wire = process.argv[2];
const all = await pool.querySync(["wss://relay.bitmoot.xyz"], { kinds: [30084], limit: 400 } as never, { maxWait: 5000 });
const mine = all.filter((e) => (e.tags.find((t) => t[0] === "round")?.[1] ?? "") === wire);
console.log("round messages:", mine.length);
const announces = new Map<number, string>();
const partials = new Map<number, string>();
for (const e of mine) {
  const p = JSON.parse(e.content) as { roundId: string; from: number; kind: string; R?: string; sigma?: string };
  if (p.kind === "announce" && !announces.has(p.from)) announces.set(p.from, p.R!);
  if (p.kind === "partial" && !partials.has(p.from)) partials.set(p.from, p.sigma!);
}
const log = readFileSync("/tmp/ship-W.log", "utf8");
const dumps: { k: bigint; c: bigint; r?: bigint; idx: number }[] = [];
for (const m of log.matchAll(/PARTIAL DUMP round=\S+ k=([0-9a-f]+) u=[0-9a-f]+ ownW=[0-9a-f]+ c=([0-9a-f]+)[^]*? r=([0-9a-f]+)/g)) {
  const k = hexToBig(m[1]); const c = hexToBig(m[2]); const r = hexToBig(m[3]);
  const R = secp256k1.ProjectivePoint.BASE.multiply(k).toRawBytes(true);
  const Rh = Array.from(R).map((b) => b.toString(16).padStart(2, "0")).join("");
  let idx = -1;
  for (const [from, val] of announces) if (val === Rh) idx = from;
  dumps.push({ k, c, r, idx });
}
// The digest h (from the round request):
const reqs = await pool.querySync(["wss://relay.bitmoot.xyz"], { kinds: [30083], "#d": [wire] } as never, { maxWait: 3000 });
const detail = JSON.parse(JSON.parse(reqs[0].content).detail);
const h = mod(hexToBig(detail.digestHex), CURVE_N);
let pSum = 0n;
for (const d of dumps) {
  if (d.idx < 0 || !partials.has(d.idx) || d.r === undefined) continue;
  const sigma = hexToBig(partials.get(d.idx)!);
  const pi = mod(mod(sigma - mod(d.c * h, CURVE_N), CURVE_N) * modPow(d.r, CURVE_N - 2n, CURVE_N), CURVE_N);
  pSum = mod(pSum + pi, CURVE_N);
  console.log(`member ${d.idx}: pᵢ = ${pi.toString(16).slice(0, 20)}`);
}
console.log("Σpᵢ:", pSum.toString(16).slice(0, 24));
const expectedP = mod(z * modPow(hexToBig(detail.digestHex) === 0n ? 1n : 1n, 0n, CURVE_N), CURVE_N);
// Σpᵢ should equal c-sum · x / ... : Σpᵢ = (Σcᵢ)·x where x = z (the identity secret)
let cSum = 0n;
for (const d of dumps) cSum = mod(cSum + d.c, CURVE_N);
console.log("(Σcᵢ)·x:", mod(cSum * z, CURVE_N).toString(16).slice(0, 24));
console.log("Σpᵢ == (Σcᵢ)·x ?", pSum === mod(cSum * z, CURVE_N));
process.exit(0);
