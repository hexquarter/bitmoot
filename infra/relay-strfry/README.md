# relay.bitmoot.xyz — strfry deployment

BitMoot's hosted relay: the **primary** home for the application kinds
(30078–30089, 37000, 30052, 9703, 9705). Public relays are backup only —
see `docs/runbooks.md` §9 for the reasoning and the write boundary.

## Layout

```
strfry.conf                    relay config (custom kinds, NIP-42, plugin)
policy/allowlist-policy.cjs     the write boundary (kind allowlist + rate)
Dockerfile                     builds strfry from source + installs the policy
docker-compose.yml             runs it bound to 127.0.0.1:7777
backup.sh                      LMDB export + offsite hook
```

## Why this stack

- **strfry** is the battle-tested core: signature verification in C,
  LMDB-durable storage, native custom-kind support, negentropy sync built
  in, and a writePolicy plugin hook for our boundary.
- **Cloudflare** sits in front (proxied WebSocket): TLS, DDoS absorption,
  and the origin IP hidden — strfry binds to 127.0.0.1 and is reachable
  only through the tunnel/proxy.
- The **app** publishes to `[wss://relay.bitmoot.xyz, 2 public backups]`
  and answers NIP-42 auth challenges (`SimplePool` `automaticallyAuth`).

## Deploy (VPS)

```bash
# 1. Docker up (builds strfry from source, ~5 min)
docker compose up -d

# 2. Cloudflare: point relay.bitmoot.xyz (orange cloud) at this host.
#    Origin: 127.0.0.1:7777 via cloudflared tunnel (recommended — no open
#    ports at all) or a reverse proxy.
cloudflared tunnel create bitmoot-relay
cloudflared tunnel route dns bitmoot-relay relay.bitmoot.xyz
cloudflared tunnel run --url http://127.0.0.1:7777 bitmoot-relay

# 3. Verify: the NIP-11 doc and a live round through the e2e suites.
curl -sH "Accept: application/nostr+json" https://relay.bitmoot.xyz | jq .
COORDINATOR_RELAYS=wss://relay.bitmoot.xyz npx tsx scripts/coordinator-e2e.ts
```

## The write boundary (what "only the app can write" means here)

1. **Signature verification** — strfry's ingester validates every event's
   signature before storage; forged content is impossible regardless of
   the writer.
2. **Kind allowlist** — the plugin rejects any kind outside the protocol
   set (+ NIP-01 profiles and housekeeping). Storage can never fill with
   foreign content.
3. **NIP-42 auth** — enabled; the relay's challenge must be answered with
   a valid user key (the app does this automatically).
4. **Per-key rate bounds** — the plugin's sliding window (240 events/min
   per key; round bursts use a fraction of it).

Note honestly: an open-key protocol cannot literally restrict writes to
"the official app" — any client with a valid key can sign our kinds. The
boundary above bounds that to verified, authenticated, rate-limited,
kinds-correct events — which is the enforceable, and sufficient, rule.

## Horizontal scale (phase 2)

strfry ships the machinery: run a second instance in another region and
sync with `strfry sync <url1> <url2> <directory>` (negentropy-based), or
fan out with `strfry router`. DNS health-check at the edge picks the live
one. Both instances share the same policy file and allowlist.

## Backups (phase 3 — treat org history like a database)

```bash
# strfry export writes the DB as newline-delimited JSON events
docker compose exec strfry strfry export > backup-$(date +%F).ndjson
# then rsync offsite (hook in backup.sh)
```
