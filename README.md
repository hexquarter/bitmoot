# BitMoot

An operating layer for Bitcoin-native organizations: governance through
signed Nostr events, self-custodial M-of-N treasuries on Spark, and
threshold cryptography so no device — and no server — ever holds the
identity key.

Open protocol, free to join/govern/hold. The only fee is on movement:
1% under a bitcoin, 0.3% on a bitcoin and up, capped at 1M sats.

## Monorepo layout

| Path | What it is |
| --- | --- |
| `apps/web` | The product: landing page + app (Vite + React). Hosted on GitHub Pages. |
| `apps/coordinator` | The Node reference coordinator — local development and the e2e suites run against it. |
| `apps/coordinator-worker` | The hosted coordinator as a Cloudflare Worker: one Durable Object per round (`wrangler dev` / `wrangler deploy`). |
| `infra/relay-strfry` | The hosted relay (`relay.bitmoot.xyz`): strfry config, the write-policy plugin (kind allowlist + rate bounds), Dockerfile, backups. |
| `scripts/` | Cross-app e2e suites and dev tools (dev relay, capture screens). |
| `docs/` | Runbooks and operational documentation. |

## Quick start (local stack)

```bash
yarn install

# 1. Dev relay (NIP-01 subset, port 7790)
yarn relay

# 2. A coordinator — either the Node reference:
yarn coordinator
#    or the Cloudflare Worker locally (wrangler dev, :8787):
yarn coordinator:worker     # first: cp apps/coordinator-worker/.dev.vars.example apps/coordinator-worker/.dev.vars

# 3. The app
yarn dev
```

## Verify everything yourself

```bash
yarn test:protocol        # threshold protocol, offline (10 checks)
yarn test:coordinator     # coordinator live (positive + negative)
```

## Docs

- Protocol documentation: `/docs` in the app (12 pages, searchable).
- Production runbooks: `docs/runbooks.md` — org recovery, relay operations
  (`relay.bitmoot.xyz`), escalation ladder.
