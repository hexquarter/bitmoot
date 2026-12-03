# BitMoot — end-to-end flows

How an org lives: creation, membership, governance, and the money paths.
Every flow runs on the same stack — Nostr for identity/governance/coordination,
Spark for the operational wallet, Bitcoin L1 (Taproot multisig) for the reserve.

Event kinds (all signed, all on the org's relays):

| Kind | Name | Author | Content |
| --- | --- | --- | --- |
| 30078 | OrgConfig | org key | name, council (M-of-N voter set), threshold, vault signers, hot cap |
| 30079 | WalletShare | org key | NIP-44 encrypted org identity seed, one per council member |
| 30080 | VaultSigner | member | the member's vault x-only key |
| 30081 | PsbtCosign | member | vault PSBT co-signatures |
| 30082 | CouncilConfig | coordinator | wallet council state: generation, threshold, members, share commitments |
| 30083 | CouncilRequest | coordinator | a quorum round needs M contributions (op + context) |
| 30084 | CouncilResponse | member | NIP-44 encrypted share/commitment/partial |
| 30085–30087 | Reshare | members | rotation ceremony: commitments, deliveries, acks |
| 30088 | CouncilShare | creator | NIP-44 encrypted wallet shares, one per member |
| 37000 | Proposal | any member | payment / config / feed-post proposal (NIP-44 encrypted payload) |
| 30052 | Vote | any member | yes/no/abstain, replaceable per member |
| 9705 | Execution | executor | settlement record for a proposal |
| 9703 | JoinRequest | outsider | ask to join |

---

## 1. Org creation (`createOrg`)

The creator's passkey/nsec signs everything; a fresh org seed generates the
org's Nostr identity.

```
creator device                                relays
─────────────                                 ──────
org seed = random            ─┐
wallet seed = random          │
org identity = seed/…         │
  1. publish OrgConfig        ├─→  30078  (council = [creator], threshold, vault)
  2. for each council member  │    30079  (org seed, NIP-44 to that member)
  3. publish VaultSigner      │    30080  (creator's x-only vault key)
  4. create council wallet    └─→  30082  (council config: M-of-N, commitments)
                                   30088  ×N (wallet shares: NIP-44 per member)
```

The **council wallet** (`createCouncilTreasury`) generates its own mnemonic,
Shamir-splits it M-of-N across the council (threshold = the org's vote
threshold, minimum 2), and Shamir-splits the wallet's identity key the same
way. Only the public Feldman commitments and per-member encrypted envelopes
leave the device; the mnemonic is destroyed. The wallet's Spark address is
derived from the shared identity key, so the org has one stable
Lightning/Spark/USDB address that no single person controls.

Recovery: no seed phrase exists anywhere. The wallet exists only as M
members' shares; rotation re-shares it (§3).

## 2. Adding members

Two doors, both ending the same way:

**Join request** (outsider):
```
outsider                    council member (admin)
────────                    ──────────────────────
9703 JoinRequest    ─→      approveMember(pubkey)
                              └─ addMemberInternal:
                                   1. publish new OrgConfig (council + member)
                                   2. publish 30079 share (org seed) to them
                                   3. council wallet rotation (§3) — they
                                      receive a wallet share
```

**Direct add** (`addMemberByNpub`, or a passed `addMember` config-change
proposal — same `addMemberInternal` / `executeConfigChange` path). The new
member publishes their `VaultSigner` key (30080) so the reserve vault can
include them.

Members can propose by default (`permissions.createProposal = "members"`);
feed-posting is admin-only unless opened.

## 3. Member removal & rotation (the revocation flow)

```
any member                       relays                        removed member
──────────                       ──────                        ──────────────
propose removeMember    ─→       37000 proposal
votes reach M            ─→       (passed)
any device executes      ─→       30078 new OrgConfig (council minus them)
                                  9705 Execution record
council rotation:
  coordinator announces  ─→       30083 reshare request
  M contributors reshare ─→       30085 (public commitments)
                                  30086 (NIP-44 delivery per NEW member)
  every member assembles, verifies, acks ─→ 30087
  coordinator publishes  ─→       30082 CouncilConfig (generation + 1)
```

The departed member receives no 30086 delivery, and their old share **fails
verification against the new generation's commitments** — the coordinator
rejects stale shares before they count. Removal is revocation: they can no
longer confirm rounds, sign, or send. (Proven in all three test suites.)

A rotation needs the current threshold of member devices online. If some are
offline, the config change still lands and the rotation is retried by the
next coordinator run.

## 4. Proposing a payment (`createProposal`)

Any member (default permission) creates a payment proposal:

- picks a method — **Lightning** (BOLT-11 or Lightning address), **Spark
  transfer**, **USDB** (dollar amount), or **on-chain** (from the reserve
  vault) — plus recipient and amount;
- the proposal publishes as kind 37000 with an NIP-44 encrypted payload
  (recipient/amount are visible only to org members), p-tagged to the council.

## 5. Voting (M-of-N)

Each member publishes a kind 30052 vote, encrypted, replaceable (their last
vote counts). The proposal's `passed` flag is pure math over the observed
events: `yesCount ≥ config.threshold`. No proposal is ever "executed" by the
vote alone — passing only opens the settlement door.

## 6. Settlement — the quorum of approvals

When a payment proposal passes, settlement is **automatic**: any member
device holding wallet material coordinates the round
(`useAutoSubmitPayments` → `executeApprovedPayment`) — council orgs
auto-unlock their share and open the spending session on demand, so no
button press is needed. Manual controls remain only as a fallback when the
automatic attempt fails (e.g. too few members online).:

```
coordinator device                 member devices (M of them)
──────────────────                 ──────────────────────────
1. proposal passed (yesCount ≥ M)
2. guards: not executed, cap ok,
   details match the proposal
3. bind payment context
   (proposalId, method, recipient, amount)
4. connect the council wallet
   (session → identity material)
5. SDK prepares the send:
   prepareTransfer ──────────────→  30083 round (op prepare_transfer,
   each device re-verifies the       detail = payment context)
   proposal from its own state ───→ 30084 responses (M shares)
   each share verifies against the
   CURRENT generation commitments
   seed reconstructed in memory →
   old leaf key, new leaf key, tweak,
   Feldman split to operators, ECIES
6. FROST rounds with operators ─→  30083/30084 (op sign_frost)
   (refund ladders, signing jobs)
7. operators settle the transfer;
   coordinator records execution ─→ 9705 Execution
   (other coordinators see it and stand down)
```

The settlement is M-of-N twice over: the **governance vote** (M yes votes
made the proposal pass) and the **quorum round** (M member devices each
independently re-verified the payment and contributed their share). A
coordinator that lies about the context fails the round — every member
device checks the proposal itself. No button press is part of the
protocol: the manual controls are recovery paths, not the flow.

**Rounds have a visible window.** Every quorum request (30083) carries
`expiresAt`; a member can tell from the event alone whether the round is
still WAITING for signatures (time left, payment settles if the Mth
contribution arrives in time) or EXPIRED (nothing was signed; the payment
must be re-requested). Members decline expired requests, and expired
requests accept nothing — fail closed. A passed-but-unexecuted proposal
with an expired round simply stays pending; the 9705 Execution record is
the public "it settled" marker.

**USDB payments** settle the same way but sign with **threshold Schnorr**
over the identity shares (`prepareTokenTransaction` → identity_commit /
token_transfer rounds) — the session device never holds enough identity
material to move USDB alone.

**Lightning sends** prefer Spark transfers (`preferSpark`), so they settle
through the same quorum-gated path.

## 7. The reserve vault (above-cap payments)

Payments above `hotCapSats`, and any sweep of excess operational balance,
settle from the L1 vault instead: a Taproot M-of-N PSBT flow
(`createVaultSpend` → members publish `PsbtCosign` 30081 → execute at
threshold → broadcast → 9705 record). The vault is the deep-water storage;
the council wallet is the till, and its balance is capped by policy.

## 8. Sessions & locks

- **Unlock wallet** (member device): fetch 30082 + own 30088 share, verify,
  start the member listener. The device can now CONFIRM rounds.
- **Open session**: an M-of-N round (`open_session`) reconstructs the
  identity secret in memory — required to connect the wallet (Breez ECDSA
  handshake) and sign transfer packages. Never persisted; cleared on lock.
- **Lock**: listener stops, session material wiped.
- Legacy orgs (pre-council) keep the seed-share flow; new orgs are
  council-native.

## 9. Dissolution

An org can be ended, deliberately, by the same governance that runs it:

```
any member                    relays                      all members
──────────                    ──────                      ───────────
propose dissolve     ─→       37000 proposal
votes reach M        ─→       (passed)
any device executes:
  1. wallet MUST be empty
     (refuses while sats or
      USDB remain — funds are
      paid out or swept first)
  2. delete the Lightning
     address association
     (the LNURL stops
      resolving)
  3. publish OrgConfig with
     dissolved: true          ─→       30078 tombstone
  4. lock the wallet, record
     the Execution            ─→       9705
```

After execution the org is **read-only forever**: no new proposals, votes,
payments, members or vault operations — enforced client-side by every device.
The Lightning address association is deleted during execution, so the LNURL
stops resolving.

**What happens to the posts and votes?** Nothing is deleted automatically —
the record is append-only and the audit trail survives. What *is* deleted
automatically at execution: the **org-seed share envelopes** (NIP-09), since
they carry the org's master key material. Everything else is per-member,
because NIP-09 deletions are only honored for events signed by their own
author:

- each member runs **Settings → Danger zone → "Delete my events from the
  relays"** — one action publishes NIP-09 deletions for everything they
  signed on this org (their proposals, votes, payment responses, share
  deliveries, feed posts). Shamir share material (quorum responses, rotation
  deliveries) is the priority.
- the dissolved flag, the final OrgConfig and the execution records stay —
  that part of the history is the point.

Each member then removes the org from their device in Settings, which wipes
their local key material (seed share, council share, wallet storage) without
publishing anything.

## 10. What a stolen device can and cannot do (per the threat model)

| Capability | Single stolen device | M colluding devices |
| --- | --- | --- |
| Read proposals/feed | only what's public or shared with it | — |
| Vote | as that member (1 vote) | M votes |
| Confirm a payment round | no | yes |
| Send BTC via Spark | no | yes |
| Send USDB | no (threshold Schnorr) | yes |
| Touch the L1 vault | no | threshold of vault keys |
| Revoke/re-share | no | yes |
