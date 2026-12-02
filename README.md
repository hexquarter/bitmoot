# BitMoot

A DAO platform built entirely on Bitcoin, Nostr, and Lightning.

For:
- Bitcoin/Nostr communities
- Sovereign organization
- Decentralized structures

![](./src/assets/app.png)

## Motivation

Many DAOs exists, but real sovereign ones don't.
- Ethereum-dependent: 99% of DAOs require ETH gas, EVM smart contracts, and token bridges. Not self-sovereign.
- No Bitcoin-native option: Bitcoin communities — the ones who care most about sovereignty — have no DAO tooling that matches their values.
- Terrible UX: Seed phrases, gas fees, and wallet popups make onboarding impossible for non-crypto people.

## Sovereign Stack

BitMoot resolves that issue by coupling to sovereign technology for more freedom and ownership:
- Identity: Passkey -> Nostr npub -> Bitcoin wallet
- Governance: Nostr events (multi-relay) · Bitcoin L1 anchoring
- Treasury: Bitcoin Taproot multisig · Miniscript · Timelock backstop
- Operational wallet: M-of-N Shamir council on Spark — see [src/lib/council/README.md](./src/lib/council/README.md)
- Execution: Coordinator-optional PSBT · Any member can execute

### Council wallet (M-of-N)

Full flows — creation, membership, proposals, votes, settlement, rotation,
removal from a device, and dissolution — live in
[docs/flows.md](./docs/flows.md). Highlights:

- Any member proposes; M yes-votes pass it.
- Settlement needs live quorum: every member device re-verifies the
  proposal before contributing its wallet share.
- Removing a member rotates the wallet — their share stops verifying.
- Dissolution requires an empty wallet (funds must be paid or swept by
  proposal first), then the org becomes read-only forever and each member
  removes it locally.

The operational Spark wallet has no seed to steal:
- The wallet seed and identity key are Shamir-shared M-of-N across the
  council; shares verify against public Feldman commitments.
- Any member can propose a payment. Once the proposal passes, any council
  member's device coordinates settlement: an M-of-N round over Nostr where
  every member device independently verifies the proposal before
  contributing its share. USDB (stablecoin) movements are signed by
  threshold Schnorr over the identity shares — also M-of-N.
- Removing a member (passed config change) triggers a resharing ceremony:
  the departed member's share stops verifying, so they can no longer confirm
  or send. New members receive their share in the same ceremony.
- The Bitcoin reserve vault (Taproot multisig) and the hot cap are unchanged:
  excess sweeps to the vault; payments above the cap settle from it.

## Governance design

BitMoot addresses dynamic membership but with a main execution plan.

General members: 
- hold governance token (Spark BTKN tokens)
- vote on proposals via signed Nostr events
- Unlimited, join freely — no on-chain footprint
- Earn governance token for contributions automatically

Council (co-signers):
- Elected by general members, 5-9 seats
- Hold keys in Bitcoin Taproot multisig
- Fixed terms — rotate via one on-chain tx

Governance elects council.

## GitHub Pages deployment

`.github/workflows/deploy.yml` builds and deploys the app on every push to `master` (and on manual dispatch). Requires Node 22.13+ because the Breez SDK and ESLint reject older versions.

1. In **Settings → Pages**, set **Build and deployment → Source** to **GitHub Actions**.
2. Add repository secrets:
   - `VITE_BREEZ_API_KEY`
   - `VITE_PLATFORM_FEE_ADDRESS` (leave unset to disable the platform fee)
3. Set the custom domain in **Settings → Pages → Custom domain**. `public/CNAME` keeps it attached across deployments.
4. Push to `master`.

The Vite base path is auto-detected: a `public/CNAME` file means a custom domain and a `/` base; otherwise it uses the project path `/<repo>/`. An optional repository variable `BASE_PATH` can override this if needed.

`dist/404.html` is generated at build time to preserve deep links such as `/app/proposals` on GitHub Pages.

For a local production check with the same base path:

```sh
yarn build:pages                      # uses public/CNAME => "/"
BASE_PATH=/bitmoot/ yarn build:pages  # simulate a project page
yarn preview
```

## License

GPL