import { secp256k1 } from "@noble/curves/secp256k1";
// The members' dumped nonces (from PARTIAL DUMP):
const ks: Record<number, string> = {
  1: "a8a6f3d9dd88d0b612e5dfde3f59b54ba81e972a9d97719143d3c79be2d2a21a",
  2: "b3255c8c36951c362ec529e5a95bc7ac13a2fef2b3d8f39085be6061211af447",
  3: "2f4f0c00291b168992a294adcc3a3edaf7861fb4c637b9b7b149ecae59ccaee2",
};
// The announced R values (from the relay):
const Rs: Record<number, string> = {
  1: "037912605a80509570999615d77faaebc4408c53e3491a26037c3cc5d21511affe",
  2: "0215fd3e9bc4a552b15130fd83ff6248fbfe5af4c180b0a9af06150b552e4b6d30",
  3: "03b9b7dca4f3bb21d27d37534259ee7240916dadb26bd6156798d9ad9e042998a2",
};
for (const from of [1, 2, 3]) {
  const k = BigInt("0x" + ks[from]);
  const expected = secp256k1.ProjectivePoint.BASE.multiply(k).toRawBytes(true);
  const expectedHex = Array.from(expected).map((b) => b.toString(16).padStart(2, "0")).join("");
  console.log(`member ${from}: announced R == k*G ?`, expectedHex === Rs[from] ? "YES" : "NO — announced " + Rs[from].slice(0, 16) + " vs k*G " + expectedHex.slice(0, 16));
}
