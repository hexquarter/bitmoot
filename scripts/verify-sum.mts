import { secp256k1 } from "@noble/curves/secp256k1";
import { mod } from "@noble/curves/abstract/modular";
import { readFileSync } from "fs";
const CURVE_N = secp256k1.CURVE.n;
const idBytes = Uint8Array.from(readFileSync("/tmp/e2e-identity-secret.txt", "utf8").trim().split(",").map((s) => parseInt(s, 10)));
let z = 0n;
for (const b of idBytes) z = (z << 8n) | BigInt(b);
z = mod(z, CURVE_N);
const ks = [
  BigInt("0x" + "b2ed50d3a0ce736a2601ee806bb584b8eabdee9657cb3c5764df33de4dbeb59e"),
  BigInt("0x" + "19901369abc2625132d24c8e45e32348b7cffbde68282812d3a154b5e74662be"),
  BigInt("0x" + "b86878951f87ec61f2b2cc0dd45ec854a8665957c63bb26d910aa79402f752b6"),
];
const partials = [
  "5e5674855065b98bd04cf070d09e9a13274be4104c21dce0b5a7835973cfd7d5",
  "aa2d9d27571eb57945e7582f73337a4cc3210a05f4b06fdcdc8eb91a28b55dc7",
  "59c5459cf7e6d4e9ea281e1ca72e516c4bd2a67f6dfc935b7124ed6e7cf0f7f1",
];
let sigmaSum = 0n;
for (const p of partials) sigmaSum = mod(sigmaSum + BigInt("0x" + p), CURVE_N);
let kSum = 0n;
for (const k of ks) kSum = mod(kSum + k, CURVE_N);
const r = BigInt("0x" + "548a30278287cd6d277def9b7de31a50bb37ac50ea07ef8c39f9f30df1efa6ac");
function modPow(b: bigint, e: bigint, m: bigint): bigint { let x = 1n; b %= m; while (e > 0n) { if (e & 1n) x = x * b % m; b = b * b % m; e >>= 1n; } return x; }
// Hypothesis: Σσᵢ = c·z + r·k where c = u·w⁻¹ and w = k·u. We don't know u —
// BUT we know Σσᵢ - r·k = c·z and Σσᵢ should verify as s = z/k + r·k ONLY IF
// the c's sum to 1/k. Compute what c-sum the partials imply:
const impliedCOverZ = mod(mod(sigmaSum - mod(r * kSum, CURVE_N), CURVE_N) * modPow(z, CURVE_N - 2n, CURVE_N), CURVE_N);
console.log("implied Σc (= s_sum - r·k) / z:", impliedCOverZ.toString(16).slice(0, 30));
// And the c-sum SHOULD be 1/k:
console.log("1/k:", modPow(kSum, CURVE_N - 2n, CURVE_N).toString(16).slice(0, 30));
console.log("Σc == 1/k ?", impliedCOverZ === modPow(kSum, CURVE_N - 2n, CURVE_N));
process.exit(0);
