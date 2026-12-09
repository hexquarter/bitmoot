import { secp256k1 } from "@noble/curves/secp256k1";
import { mod } from "@noble/curves/abstract/modular";
import { readFileSync } from "fs";
const CURVE_N = secp256k1.CURVE.n;
function modPow(b: bigint, e: bigint, m: bigint): bigint { let x = 1n; b %= m; while (e > 0n) { if (e & 1n) x = x * b % m; b = b * b % m; e >>= 1n; } return x; }
const log = readFileSync("/tmp/ship-W.log", "utf8");
const cs: bigint[] = [];
const ks: bigint[] = [];
for (const m of log.matchAll(/PARTIAL DUMP round=\S+ k=([0-9a-f]+) u=[0-9a-f]+ ownW=[0-9a-f]+ c=([0-9a-f]+)/g)) {
  ks.push(BigInt("0x" + m[1]));
  cs.push(BigInt("0x" + m[2]));
}
let cSum = 0n, kSum = 0n;
for (const c of cs) cSum = mod(cSum + c, CURVE_N);
for (const k of ks) kSum = mod(kSum + k, CURVE_N);
console.log("Σcᵢ:", cSum.toString(16).slice(0, 30));
console.log("1/k :", modPow(kSum, CURVE_N - 2n, CURVE_N).toString(16).slice(0, 30));
console.log("Σcᵢ == 1/k ?", cSum === modPow(kSum, CURVE_N - 2n, CURVE_N));
// Per party: cᵢ == uᵢ·w⁻¹ where w = ΣownW — need the ownW sum:
const ws: bigint[] = [];
for (const m of log.matchAll(/ownW=([0-9a-f]+)/g)) ws.push(BigInt("0x" + m[1]));
let wSum = 0n;
for (const w of ws) wSum = mod(wSum + w, CURVE_N);
console.log("joint w:", wSum.toString(16).slice(0, 30));
for (let i = 0; i < cs.length; i++) {
  const us = [...log.matchAll(/u=([0-9a-f]+)/g)].map((m) => BigInt("0x" + m[1]));
  console.log(`party ${i}: cᵢ == uᵢ·w⁻¹ ?`, cs[i] === mod(us[i] * modPow(wSum, CURVE_N - 2n, CURVE_N), CURVE_N));
}
process.exit(0);
