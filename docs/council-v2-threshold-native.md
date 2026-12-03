# Council v2 — threshold-native Spark wallet

> **Status: Phases 1–3 implemented and validated; the BYTE-COMPAT GATE IS CLOSED.**
> - Phase 1 (`threshold-derive.ts`): purpose keys shared M-of-N at genesis,
>   every runtime key derived additively on the shares — validated 14/14 by
>   `scripts/council-threshold-derive.ts`.
> - Phase 2 (`dkg.ts`, `committee.ts::createCouncilWalletDkg`): genesis by
>   distributed key generation — **no seed exists, ever, not even at
>   creation**; chain codes derived publicly from the ceremony — validated
>   by `scripts/council-dkg-frost.ts`.
> - Phase 1b core (`committee-frost.ts`): the committee emulates the Spark
>   "user" FROST position with threshold-generated nonces and piece-wise
>   partials — no member or coordinator ever knows a leaf secret or a nonce
>   scalar — validated by `scripts/council-dkg-frost.ts` (12/12), including
>   taproot key-path spends under shared keys (both parities).
> - Nostr wiring (`dkg-nostr.ts`): the DKG creation ceremony (kind 30089)
>   and purpose-key rotation over the wire, with any-member finalization
>   and per-purpose resharing that refreshes the full commitment vectors —
>   validated end to end over a real NIP-01 relay by
>   `scripts/council-dkg-nostr.ts` (10/10). Session layer: DKG treasury
>   creation, v2 stored shares, DKG unlock, `open_session` on purpose-0
>   shares (same identity-reconstruction round), local public-key answers
>   in `CommitteeSparkSigner` (`purposes` option).
> - Phase 3 (`claims.ts`): the claims decrypt-and-reshare chain — partial
>   ECDH pieces pass member-to-member encrypted in a randomized order, a
>   random final member decrypts, acts as one-time dealer, and wipes the
>   plaintext — chain math validated (10/10, check 5).
> - **BYTE-COMPAT GATE CLOSED** (`spark-user-frost.ts`): the committee's
>   user position is now BYTE-IDENTICAL to the shipped spark-sdk
>   implementation — 10/10 fixtures in `scripts/spark-frost-oracle.ts`
>   (both parities, 1–8 operators), formulas extracted from the shipped
>   implementation's own source chain (spark-sdk TS/WASM bindings +
>   frost-secp256k1-tr @ lightsparkdev/frost 0248c4b). Notable quirks
>   matched exactly: elliptic-curve 0.13's `hash_to_field` skips b_0 in the
>   OKM and hashes b_0 directly into b_1 (no XOR); the user identifier is
>   `Identifier::derive("user")`; λ_u = 1 (singleton user group); the
>   TapTweak rides with the statechain group, not the user's share; the
>   BIP-340 even-Y chain applies per-participant (untweaked × tweaked
>   parity negations).
> - ECIES adapter closed too: `decryptFromSharedPoint` decrypts the shipped
>   `encryptEcies` output from the ECDH shared point alone — 5/5 in
>   `scripts/spark-ecies-oracle.ts` (the `ecies` 0.2.x format: uncompressed
>   ephemeral key, uncompressed HKDF points, 16-byte nonce, HKDF over
>   ephemeral_pk ‖ shared_point).
> - REMAINING: the `signer.ts` FROST-job rewire onto the committee path
>   (formulas proven; now an engineering task validated by the regtest
>   suite), Phase 4 identity ECDSA → Spark `MpcTransferPackage` /
>   threshold-ECDSA (external protocol dependency).

Target: every Spark/Lightning/USDB operation computed on **shares**, with the
seed (and every runtime key) never assembled by any single device — not even
transiently by the coordinator. M-of-N stays only where it belongs: the L1
vault (Taproot PSBT, unchanged).

## Why the current design reconstructs the seed

`deriveAccountSecret` (keys.ts) derives every key at all-hardened BIP-32
segments from the master seed:

```
m/8797555'/{account}'/{purpose}'/{index}'
```

Verified against the Spark SDK source (`spark-sdk/src/signer/signer.ts`):
the SDK derives FIVE purpose keys `m/8797555'/{account}'/{p}'` (p = 0..4) —
all hardened — and then derives leaf keys and static-deposit keys as
**hardened** children of purpose keys `1'` and `3'`
(`deriveChild(HARDENED_OFFSET + x)`). Hardened CKD needs the parent
**secret** (the HMAC input includes it), so every derivation — leaf keys,
static deposits, identity — requires reconstructing the 64-byte seed. That
single choice is what forces `shamirCombine` in every quorum round, the
`open_session` identity reconstruction, and the "coordinator transiently
learns keys" limitation.

## The correction: BIP-32 is additive on shares

CKD is `child = parent + tweak`, and the Lagrange weights over exactly M
contributors sum to 1, so if every member adds the **same public tweak** to
their share, the shares still reconstruct to `parent + tweak` — for any M
subset, and Feldman verification survives (`C'₀ = C₀ + tweak·G`, `C'ₖ = Cₖ`).

- **Non-hardened** children: `tweak = HMAC(chainCode, parentPub ‖ index)` —
  computable by **anyone** from public data. Zero interaction.
- **Hardened** children: tweak needs the parent secret — cannot be
  distributed. These must be pushed out of the runtime path entirely.

So the rule: **the purpose keys are extracted from the seed ONCE at genesis
and each is Shamir-shared M-of-N (five keys, p = 0..4, matching the SDK's
`deriveKeysFromSeed` byte-for-byte — proven by validation check 1); every
runtime derivation is a non-hardened child of a shared purpose key, computed
locally on each member's share.**

## v2 key hierarchy

```
genesis (DKG or one-time):
  seed ──hardened──▶ account master m/8797555'/{account}'
         ──hardened──▶ 0' identity      ┐
         ──hardened──▶ 1' leaf signing  ├ each shared M-of-N to members,
         ──hardened──▶ 3' static depos  ┘ commitments in CouncilConfig

runtime (local, no quorum needed to DERIVE):
  leaf key i     = 1' + HMAC(pub(1'), H(leafId))       → share_i = v_i + tweak
  static dep j   = 3' + HMAC(pub(3'), index)
  identity child = 0' + HMAC(pub(0'), index)
```

Members hold shares of the four purpose keys (not the seed). Deriving a child
share is one HMAC + one scalar add on the member's device, verifiable against
the summed commitments. **Derivation rounds disappear from the protocol.**

## What each operation becomes

| Operation | v1 (today) | v2 |
| --- | --- | --- |
| Key derivation | quorum round, seed reconstructed | **local**, each member derives their child share |
| Spend (FROST w/ operators) | coordinator derives leaf secret in the clear, signs | **committee user position** (committee-frost.ts): threshold-generated nonces + piece-wise partials — operator packages stay byte-identical in shape, **no one ever holds the leaf secret or the nonce scalars** |
| Taproot key-path spends | coordinator derives + signs | members add the public BIP-341 tweak to their own shares, threshold-Schnorr round (both parities) |
| USDB send | already threshold Schnorr | unchanged |
| USDB / Spark receive | quorum round, seed + identity reconstructed | threshold ECIES on identity shares (ECDH is additive: members publish λᵢ·dᵢ·K_eph); the KDF is the one non-linear step — see "the last transient" |
| Auth / transfer-package ECDSA | keeper / session-transient | unchanged until Spark's `MpcTransferPackage` or threshold-ECDSA lands (protocol-level) |
| L1 vault | M-of-N PSBT | unchanged |

### The operator split (prepareTransfer) — the one remaining spend transient

The new leaf secret's Feldman split to the operators requires one summation
point: whoever assembles all operators' delivered shares can Lagrange the
split back to the new leaf secret. v2 bounds it the same way as claims: a
**rotating assembler** (random member, NIP-44-encrypted chain, one round,
auditable on the relay) — never the fixed coordinator. Collapses to a pure
MPC round when Spark ships `MpcTransferPackage` (Phase 4).

## The last transient (claims), honestly

Decrypting an incoming leaf key: ECDH partials combine linearly, but the ECIES
KDF is non-linear — the plaintext scalar must exist somewhere. v2 bounds it:

**Decrypt-and-reshare chain.** The partial-decryption accumulator is passed
NIP-44-encrypted member-to-member in a randomized order; each member adds their
piece and forwards. The final member opens the KDF, is the one-time dealer of
the incoming leaf secret (splitWithCommitments under a fresh polynomial,
published in the round, auditable on the relay), and zeroes it. No fixed
keeper, no coordinator privilege, the transient rotates and is visible.

When Spark ships user-side MPC transfer packages, this collapses to a pure
MPC round and the transient disappears entirely. Track that; don't build
beyond the chain.

## Genesis without a dealer (DKG) — implemented (Phase 2)

`dkg.ts` + `createCouncilWalletDkg`: every member contributes fresh
randomness per purpose key (splitScalarWithCommitments, M-of-N, all indices),
publishes commitments, and delivers pieces NIP-44-encrypted per recipient
(the rotation ceremony's delivery format). Each member verifies every
delivery against its contributor's commitments, then sums: the member's share
of the key is the sum of their pieces, the key is the sum of everyone's
contributions, and its public commitments are the sum of the contributors'
vectors. **No device — including the creating one — ever holds the seed,
because no seed exists.** Purpose keys are jointly generated scalars (not
BIP-32 children of anything); their BIP-32 chain codes are derived publicly
from the ceremony (SHA-256 over the ordered commitment vectors), so every
member computes the same one and no one chooses it. DKG wallets publish no
seed commitments; exit is transfer-based, by governance.

## Implementation order

1. **Phase 1 — purpose-key sharing + additive derivation + committee-FROST. ✅
   core implemented & validated.** `threshold-derive.ts` (single-scalar
   Feldman sharing, additive child derivation on shares, genesis dealing,
   scalar resharing) + `committee.ts` integration (`CouncilState.purposes`,
   `CouncilMember.derivePurposeChild` — local, no round). Validated by
   `scripts/council-threshold-derive.ts` (14/14): byte-identity with the SDK's
   HDKey paths, any-subset consistency, Feldman verification, below-threshold
   secrecy, BIP-340 threshold signatures on derived keys with zero
   reconstruction, rotation continuity, stale-share rejection, legacy refusal.
2. **Phase 2 — DKG genesis. ✅ implemented & validated.** `dkg.ts` +
   `createCouncilWalletDkg`: every member contributes randomness per purpose
   key; the key is the sum of contributions; no device — dealer, creator, or
   coordinator — ever holds it. Chain codes derived publicly from the
   ceremony. Validated by `scripts/council-dkg-frost.ts` (12/12).
3. **Phase 1b core — committee-FROST. ✅ implemented & validated.**
   `committee-frost.ts`: threshold-generated user nonces, piece-wise user
   partials, taproot-tweaked shared signing. Operator byte-compat (the FROST
   tagged hashes) remains the one joint-validation item on the regtest stack.
4. **Nostr + session wiring. ✅ implemented & validated over a real relay.**
   `dkg-nostr.ts`: creation ceremony (30089), any-member finalization,
   purpose-key rotation (30085/30086 with per-purpose `d` tags, full
   commitment vectors refreshed so departed shares stop verifying).
   `session.ts`: DKG treasury creation, v2 stored shares, DKG unlock,
   `open_session` on purpose-0 shares, local pubkey answers in the signer.
   Validated by `scripts/council-dkg-nostr.ts` (10/10).
5. **Phase 3 — claims decrypt-and-reshare chain. ✅ implemented, chain math
   validated.** `claims.ts`. The final member's ECIES KDF adapter is the
   operator-stack item (same validation run as the FROST hashes).
6. **Phase 4 — identity ECDSA → Spark MPC / threshold-ECDSA.** Protocol-level;
   adopt `MpcTransferPackage` when the operators support it.

## The one remaining operator-stack gate

Everything validated so far is pure math (BIP-340/Feldman) plus wire formats
we control. Two byte-level adapters need ONE validation run against the real
Spark operators (regtest docker stack) before the `signer.ts` FROST-job rewire
ships: (a) the committee user position's binding/challenge tagged hashes must
match Spark's Rust FROST exactly, and (b) the claims chain's final ECIES KDF.
Both are isolated, injected, and validated by the same suite run.

## Exit semantics (the deliberate deviation)

Spark's default wallet derives leaf/static-deposit keys as hardened children;
v2 derives them as non-hardened children of the shared purpose keys (hardened
tweaks cannot be computed on shares). The operators never re-derive keys —
they verify FROST signatures under announced keys — so this is
wire-compatible. The cost: leaf keys are no longer reproducible from the raw
seed, so **exit is transfer-based** (a governance act: sweep to a fresh wallet
or the L1 vault, as dissolution already requires), never seed-restore. For a
wallet that has no seed phrase and whose recovery IS the M-of-N shares, that
is the honest trade.

## Security posture after v2

- The seed is never held by anyone, ever (DKG), and never reconstructed at
  runtime (additive derivation).
- Spends: no member — coordinator included — ever sees a leaf secret.
- Claims: one randomly rotating member sees one incoming leaf secret for one
  round (auditable, eliminates with Spark MPC).
- ECDSA identity ops: session-transient until threshold-ECDSA/MPC (documented).
- Rotation: unchanged (dealerless resharing already shipped).
- L1 vault: unchanged M-of-N.
