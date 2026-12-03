# Council Wallet — M-of-N quorum wallet with member rotation

A custom Breez `ExternalSparkSigner` in which every wallet key is guarded by a
**Shamir-shared, M-of-N council**: the wallet seed is split so that exactly M
members' live contributions are needed for any key derivation, any FROST
share, and any payment — and resharing on rotation revokes departed members
cryptographically.

## Guarantee stack

1. **M-of-N quorum (Shamir + Feldman VSS).** The 64-byte seed is carried as
   two secp256k1 scalars, each shared with a polynomial of degree M-1. A
   member's share `{index, v1, v2}` verifies against the generation's public
   Feldman commitments (`g^share = Π C_k^{index^k}`), so forged, stale, or
   out-of-generation shares are rejected before they count. Any M shares
   reconstruct the seed by Lagrange interpolation; M-1 reveal nothing.
2. **Every operation gates on live quorum.** Key derivation, FROST signing,
   transfer preparation, and claims all open a round: the coordinator
   collects M verified contributions over Nostr, reconstructs the seed in
   memory, derives what it needs, and discards the seed. A modified client
   cannot bypass its own member's refusal — the round simply never reaches
   quorum.
3. **Rotation = resharing (member leave/join).** Each contributor splits
   `λ_i · share` (the Lagrange weight of their index over the contributor
   set) with a FRESH polynomial of the new threshold and delivers
   `p_i(x_new)` — encrypted per recipient — to every NEW member, continuing
   ones included. The seed is never reconstructed during the ceremony; the
   next generation's commitments are the sum of the contributors'
   commitments. A departed member receives no delivery and their old share
   fails verification against the new generation — **access is revoked
   cryptographically, not by policy**.
4. **Governance binding (M-of-N approvals).** The coordinator's round
   request carries the operation context (proposal id, recipient, amount).
   Each member's device independently decides whether to contribute — in the
   app, the policy verifies a passed, unexecuted payment proposal before the
   device's share ever leaves it. A payment therefore requires M live
   council devices to each observe a passed proposal, on top of the M-of-N
   share threshold.

## Nostr protocol

| Kind | Name | Who | Content |
| --- | --- | --- | --- |
| 30082 | `CouncilConfig` | coordinator | Addressable (`d: "council"`): generation, threshold, member set + share indices, Feldman commitments. Every device tracks the latest. |
| 30083 | `CouncilRequest` | coordinator | A round needs M contributions: `requestId`, `op` (`derive_leaf_key`, `prepare_transfer`, `reshare`, …), `detail`, generation. Tags: `p` = members, `d` = requestId. **`expiresAt`** (epoch ms): when the round's window closes — members read it as the WAITING/EXPIRED badge (`councilRequestStatus()`), and listeners decline expired requests. |
| 30084 | `CouncilResponse` | member | NIP-44 encrypted to the coordinator: `{requestId, index, v1, v2}` (or a random scalar). |
| 30085 | `CouncilReshareCommitment` | contributor | Public: the contributor's new-polynomial commitments for a ceremony. |
| 30086 | `CouncilReshareDelivery` | contributor | NIP-44 encrypted to ONE new member: `p_i(x_new)`. |
| 30087 | `CouncilReshareAck` | new member | Confirms the assembled share verified. |

All share material moves NIP-44 encrypted; only commitments and context are
public, so the ceremony is auditable from the relay alone.

## Files

| File | Purpose |
| --- | --- |
| `shamir.ts` | M-of-N splitting/combining, Feldman commitments + share verification, Lagrange resharing math. |
| `keys.ts` | Spark's exact BIP32 derivation (account master `m/8797555'/{account}'`, leaf signing `1'/{H(leafId)}'`, static deposits `3'/{index}'`, identity `0'`) + the taproot tweak. |
| `committee.ts` | Council state (generation/threshold/members/commitments), member devices (share + policy), the transport interface, wallet-creation ceremony. |
| `signer.ts` | `CommitteeSparkSigner` — the full Breez `ExternalSparkSigner` surface, mirroring the Rust `SparkSignerAdapter` flow logic byte-for-byte (per-operator packages, TaggedHasher payloads, ECIES formats). |
| `nostr-transport.ts` | The coordinator's quorum transport over Nostr + the member device listener (`startCouncilMemberListener`). |
| `reshare.ts` | Rotation planning + the contributor/new-member/finalize ceremony steps (transport-agnostic). |
| `reshare-nostr.ts` | The rotation ceremony over Nostr: announce, commitments, encrypted deliveries, acks, next `CouncilConfig`. |

## Security properties

- **No single member** (or hacked device) can derive keys, refresh leaf
  ownership, claim incoming value, prepare a transfer, or sign — every round
  fails closed below M contributions, and contributions must verify against
  the CURRENT generation.
- **Departed members lose access on rotation**: their share no longer
  verifies; they receive no resharing deliveries; even full cooperation
  cannot contribute a valid share.
- **Collusion of M members** can move funds — the theoretical limit of any
  M-of-N scheme; the governance policy binding (each member's device
  independently checks the proposal) is what makes quiet collusion visible
  on the relays.
- The executing coordinator transiently learns reconstructed keys during a
  round; old leaf keys die with their spent leaves (Spark rotates keys per
  transfer), and rounds are auditable relay events.

### Known v1 limitations

1. **Identity-key operations are keeper-only** (ECDSA cannot be thresholded
   simply): authentication, transfer-package signatures, and token (USDB)
   movements. Keep the USDB operational float small. The protocol-level v2
   paths: Spark's user-side MPC (`MpcTransferPackage`) or threshold-ECDSA.
2. **Receiving requires quorum** (claims re-key leaves to quorum-derived
   keys) — an offline council cannot claim inbound value. It also cannot be
   stolen.
3. **Partial sends** trigger leaf swaps that route through an SSP; fund
   exact amounts or provide an SSP.
4. **The joining member's first contribution** requires the resharing
   ceremony to complete first — plan rotations during an operational window.

## Testing

Two suites, both self-contained:

```
# 1. Real Spark regtest operators (docker stack) — full wallet lifecycle:
NODE_TLS_REJECT_UNAUTHORIZED=0 LOCAL_STACK=1 OPERATOR_CA_DIR=<certs> \
  node --experimental-strip-types --no-warnings scripts/council-regtest.ts

# 2. Real Nostr relay (in-process NIP-01 relay over WebSockets):
node --experimental-strip-types --no-warnings scripts/council-nostr.ts
```

The regtest suite proves, against the real operators: connect → quorum-gated
receive → refusal below quorum blocks a send → full-quorum send settles →
rotation (member leaves, member joins) → the departed member's share is
rejected → the NEW council receives and pays again.

The Nostr suite proves the wire protocol: request/response with NIP-44,
share verification against generation commitments, policy refusal, and a
full rotation ceremony (commitments → deliveries → acks → new config) with
stale-share rejection.
