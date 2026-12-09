import { secp256k1 } from "@noble/curves/secp256k1";
import { mod } from "@noble/curves/abstract/modular";
import { readFileSync } from "fs";
const CURVE_N = secp256k1.CURVE.n;
function modPow(b: bigint, e: bigint, m: bigint): bigint { let x = 1n; b %= m; while (e > 0n) { if (e & 1n) x = x * b % m; b = b * b % m; e >>= 1n; } return x; }
const lines = readFileSync("/tmp/ship-Q.log", "utf8").split("\n").filter((l) => l.includes("PARTIAL DUMP"));
const parties: { k: bigint; u: bigint; ownW: bigint; c: bigint }[] = [];
for (const line of lines) {
  const m = line.match(/k=([0-9a-f]+) u=([0-9a-f]+) ownW=([0-9a-f]+) c=([0-9a-f]+)/);
  if (m) parties.push({ k: BigInt("0x" + m[1]), u: BigInt("0x" + m[2]), ownW: BigInt("0x" + m[3]), c: BigInt("0x" + m[4]) });
}
console.log("parties dumped:", parties.length);
let kSum = 0n, uSum = 0n, wSum = 0n, cSum = 0n;
for (const p of parties) { kSum = mod(kSum + p.k, CURVE_N); uSum = mod(uSum + p.u, CURVE_N); wSum = mod(wSum + p.ownW, CURVE_N); cSum = mod(cSum + p.c, CURVE_N); }
console.log("ΣownW == k·u ?", wSum === mod(kSum * uSum, CURVE_N));
console.log("Σc == u·(Σw)⁻¹ == 1/k ?", cSum === mod(uSum * modPow(wSum, CURVE_N - 2n, CURVE_N), CURVE_N), "· expected 1/k:", modPow(kSum, CURVE_N - 2n, CURVE_N).toString(16).slice(0, 24), "got Σc:", cSum.toString(16).slice(0, 24));
// Each party's c == its own u · (its own w)⁻¹ ??
for (let i = 0; i < parties.length; i++) {
  const own = mod(parties[i].u * modPow(parties[i].ownW, CURVE_N - 2n, CURVE_N), CURVE_N);
  console.log(`party ${i}: c == u·w_i⁻¹ ?`, parties[i].c === own);
}
process.exit(0);
