# BitMoot Production Runbooks

Operational procedures for running a BitMoot org on mainnet. Every procedure
is either pure governance (proposals + votes on the org relays) or a local
device action — there is no customer-support backdoor anywhere in the stack,
which is why these runbooks exist.

---

## 1. Lost device (a member's phone is lost, stolen, or replaced)

**Impact while unresolved:** the lost device holds a valid council share of
the CURRENT generation. It cannot move funds alone (M-of-N), but it counts
toward quorum and would keep counting if it came back online.

**Procedure (M members must be online):**

1. **Propose the member's removal** (or their replacement) — a config-change
   proposal. When it passes, the app runs the council rotation automatically:
   the remaining contributors re-share, the new generation's commitment
   vectors are published, and the departed member's share **stops
   verifying** — access is revoked cryptographically, not by policy.
2. If the member returns with a NEW device: propose them back (or have an
   admin re-add them). The rotation re-shares to the new device.
3. The member's org seed share is also re-published (kind 30079) so their
   Nostr identity works on the new device.

**Evidence:** the rotation ceremony is fully auditable on the relays
(30085/30086/30087 + the new 30082). `council-nostr.ts` proves the departed
share is rejected.

**Don'ts:** don't wait. Between the loss and the rotation, the lost share
counts toward quorum — a stolen device cooperating with M−2 honest members
could reach M.

---

## 2. Member incapacity / departure (planned or unplanned)

M-of-N means the org survives any N−M+1 losses, but every loss below quorum
freezes spending until rotation. Keep **N ≥ M + 2** for production orgs.

- **Planned departure:** the member proposes their own removal; the rotation
  runs while they can still participate.
- **Incapacity (no cooperation needed):** the remaining members propose the
  removal; the rotation requires only the REMAINING M contributors'
  devices — the incapacitated member's cooperation is never required.
- **Worst case (quorum lost):** spending freezes but nothing is lost. The
  L1 reserve vault (Taproot M-of-N) remains recoverable by its threshold of
  vault signers, independently of the Spark hot wallet. This is exactly the
  two-tier design's purpose.

---

## 3. Dissolution (ending the org deliberately)

The app implements this end to end (Settings → Danger zone → dissolve):
propose → votes reach M → execute. The execution refuses while funds remain
in the wallet (they must be paid out or swept first), deletes the Lightning
address, and publishes the tombstone. After execution the org is read-only
forever.

**Before dissolving:** sweep the operational balance to the reserve vault
(`sweepExcessToVault`), pay out the reserve via a vault proposal, then
dissolve. The audit trail (proposals, votes, payments) survives on the
relays by design.

---

## 4. Relay outage (the org's relays are unreachable)

The council's liveness IS the relay set. Without relays: no quorum rounds,
no payments, no new proposals — but also no fund movement (fail-closed).
Nothing is lost during an outage.

**Procedure:**

1. Check whether it's one relay or all. The app queries multiple relays;
   a single dead relay degrades but doesn't break.
2. If the relays are YOURS (self-hosted): restart the servers, then verify
   reachability. Members' subscriptions reconnect automatically.
3. If you must migrate relays: publish the new relay list via an org config
   update (admin), then each member updates their relay settings. Rounds in
   flight during the migration are lost and simply re-request — see the
   expiry runbook below.
4. **Prevention:** run at least three independent relays (different hosts,
   providers, networks). The app's relay config supports a set.

---

## 5. A payment round expired (stuck proposal)

A passed proposal's settlement round can expire when fewer than M members
respond within the window (30s default). This is visible to every member:
the round's 30083 request carries `expiresAt`, and the member UI shows
WAITING vs EXPIRED.

**What happens:** nothing signed, nothing leaked. The proposal stays passed
and unexecuted; the app re-opens the round automatically when enough
member devices are reachable again (`useAutoSubmitPayments`).

**Manual recovery (if auto-retry is off):** any member device holding
wallet material can trigger the settlement from the Payments page — the
round re-opens and the governance context re-attaches.

**Never:** never re-propose to "unstick" — that creates a second proposal
for the same payment (double-payment risk). Re-open the ROUND, not the
proposal.

---

## 6. A member's share was exposed (compromised device, leaked backup)

Treat exactly like a lost device (runbook 1), immediately: rotate to
revoke the exposed share. Then rotate the Spark wallet seed (Settings →
Treasury → rotate) — the evacuation moves everything to a fresh wallet and
re-publishes every admin's share envelope, so the old seed is worthless
even combined with the exposed share's memory.

**Also rotate the L1 vault if the member held a vault key** — the reserve
vault's Taproot M-of-N includes the member's x-only key; removing them
requires a vault proposal and re-registration of the remaining signers.

---

## 7. Monitoring (what to watch)

- **Relay availability** — liveness of every configured relay (the wallet
  is only as live as its relay set).
- **Stuck rounds** — a passed proposal whose rounds keep expiring (visible
  via `councilRequestStatus`: repeated EXPIRED rounds for one proposal id).
- **Balance drift** — the operational wallet's balance vs the hot cap
  (sweepExcessToVault keeps it bounded; alert if it exceeds the cap).
- **Membership churn** — rotations are ceremonies; a rotation that never
  completes (config bumped, but the next generation's config never
  published) leaves members holding dead shares. The app retries on the
  next coordinator run; alert if it doesn't converge.
- **USDB float** — keeper-only movements in v1: keep the USDB operational
  float small (the cap exists for the same reason).

---

## 8. Escalation ladder (summary)

| Event | Immediate action | Recovery |
| --- | --- | --- |
| Device lost | Propose removal (rotation revokes) | Re-add on the new device |
| Share exposed | Propose removal + rotate the wallet seed | Re-add; new shares |
| Member incapacitated | Propose removal (no cooperation needed) | Re-add when able |
| Quorum lost | Freeze is safe; re-add members | L1 vault recovers independently |
| Relay outage | Restart / migrate relays | Rounds re-request automatically |
| Round expired | Auto-retry; manual fallback exists | Never re-propose the payment |
| Anything else | Freeze is the default | Governance proceeds when possible |

---

## 9. The hosted relay — relay.bitmoot.xyz (deployment map)

The hosted relay is the primary home for the application-specific kinds
(30078–30089, 37000, 30052, 9703, 9705, NIP-09 deletes). Public relays are
**backup only**: they may reject custom kinds, prune aggressively, and are
best-effort for delivery windows that rounds depend on.

**The write-protection boundary** (be precise about this — "only the app can
write" is not achievable in an open-key protocol; these four layers are what
is enforceable, and what matters):

1. **Signature verification at write time** — content integrity is
   cryptographic; a compromised writer cannot forge anyone's events.
2. **Kind allowlist** — the kinds above + NIP-42's 22242. Nothing else.
3. **NIP-42 auth for writes** — a live challenge-response with a valid user
   key before any EVENT is accepted; anonymous writes are rejected.
   (nostr-tools supports this out of the box: `SimplePool` with
   `automaticallyAuth`.)
4. **Abuse bounds** — per-key rate limits, event size caps (~64 KB covers
   the largest mta2 payloads), connection limits.

**Deployed state (December 2026):** phases 0–3 and the "later" phase are
live. The current map:

- **Origin**: strfry **1.1.3** (pinned tag) on the relay VPS, deployed from
  `infra/relay-strfry/` (Docker Compose at `/opt/relay`). strfry binds
  `0.0.0.0` inside the container with a **loopback-only host port mapping** —
  it is never exposed directly.
- **Edge**: Caddy terminates TLS for `relay.bitmoot.xyz` (`tls internal`) and
  proxies to `strfry:7777`; the zone is Cloudflare-proxied with **Full**
  mode, so the Caddy internal cert pairs with it.
- **Policy**: a strfry write-policy plugin enforces the four boundary layers
  below. strfry hot-reloads config + plugins on mtime change, so policy
  edits need no restart.
- **Coordinator**: deployed as a Cloudflare Worker with one Durable Object
  per round (`apps/coordinator-worker/`), authenticated with its own key
  over the hosted relay.

**strfry quirks worth remembering** (they cost time; don't rediscover them):

- Array-form `REQ` filters are rejected — the app sends the bare
  multi-filter form.
- `e` tags are validated as 64-hex — never tag events with round ids.
- Kind 30084 is NIP-33 parameterized-replaceable — every event needs a
  unique `d` tag or it replaces the last one.
- Custom tag names (`#round`) are not indexed — replay queries filter by
  `authors` instead.
- NIP-42 auth events must carry the relay URL **without a trailing slash**;
  nostr-tools' default form (with slash) is rejected.

**Deployment map, in phases:**

| Phase | What | Notes |
| --- | --- | --- |
| 0 (hours) ✅ | One **strfry** at the origin; `relay.bitmoot.xyz` → VPS | strfry is battle-tested, LMDB-durable, accepts custom kinds, and ships `sync` + `router` for horizontal scale. |
| 0 (policy) ✅ | The four boundary layers above | Enforced in strfry's write-policy hook. |
| 0 (edge) ✅ | **Cloudflare proxy** in front | TLS automatic, origin IP hidden, DDoS absorbed; Caddy at the origin with `tls internal` + Full mode. |
| 1 (week 1) ✅ | App NIP-42 wiring + defaults | `automaticallyAuth` in the app's pool; default relay list `[wss://relay.bitmoot.xyz, 2 public backups]`; e2e suites pointed at the hosted relay. |
| 2 (scale) | Second strfry in another region | `strfry sync` (or `router` fan-out) + DNS health-check failover at the edge. |
| 3 (ops) ✅ | LMDB snapshots + offsite rsync | Org history is the product — backed up like a database, not a cache. NIP-11 uptime check + disk alarms. |
| later ✅ | Coordinator as a Cloudflare Worker (DO per round) | Done: `bitmoot-coordinator` on Workers, one DO per round, own NIP-42 key. |

**Invariant:** the relay is never trusted for integrity — every member
device verifies signatures independently — so a relay outage or compromise
can withhold, never forge. That is why availability engineering (phases 2–3)
is where the effort goes.

---

## 10. Async council rounds — the non-interactive model

Council wallet rounds are **asynchronous by design**: a payment (or any
wallet operation) opens a persistent round on the relays, and members
contribute partial signatures **whenever they next come online** — hours or
days later. No two members are ever required to be online simultaneously.

**How it works:**

1. On unlock, each device publishes a stock of fresh FROST nonce
   **commitments** (public) and keeps the secret nonces on-device
   (single-use — consumption is permanent, the stock tops up automatically).
2. The initiator publishes a persistent round request: message digest +
   governance context (the passed proposal) + one bound commitment per
   member, chosen so the aggregate nonce point has even y (public math).
   The request's d-tag is derived from the payment context, so a retry
   RESUMES the same round instead of forking a second one.
3. Member devices verify the round against their own governance state
   (the passed proposal — amount, payee, method), then publish their
   partial signature in plaintext: **any** council device can finalize, so
   rounds outlive the initiator.
4. The first device to observe M valid partials combines and executes;
   unconsumed rounds expire after 7 days. Pending payments show the
   collected count ("1/2 partials — waiting for the remaining member").

**Security invariants:** nonce commitments are strictly single-use (double
use leaks a share — consumption is enforced on-device and the relay
transcript orders bindings); every member verifies governance independently
before contributing; no key ever exists in one place; partial signatures
are public but reveal nothing individually.

---
