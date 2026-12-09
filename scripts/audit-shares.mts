import { mod } from "@noble/curves/abstract/modular";
import { secp256k1 } from "@noble/curves/secp256k1";
import { readFileSync } from "fs";
const CURVE_N = secp256k1.CURVE.n;
const idBytes = Uint8Array.from(readFileSync("/tmp/e2e-identity-secret.txt", "utf8").trim().split(",").map((s) => parseInt(s, 10)));
let z = 0n; for (const b of idBytes) z = (z << 8n) | BigInt(b); z = mod(z, CURVE_N);
// The e2e's share dump (ECDSA_DEBUG writes the shares too? — no: I'll re-derive
// the polynomial coefficients? can't (random). Instead: the e2e's makeMemberDevice
// receives share[i] — the shares ARE derivable only from the secret + the random
// coefficients. So dump them from the e2e next run. For now print the identity:
console.log("identity secret:", z.toString(16).slice(0, 24));
process.exit(0);
