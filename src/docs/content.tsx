/**
 * The docs corpus: every page is data — a slug, a title, a lede, and
 * sections whose bodies are authored as JSX (no markdown runtime). The
 * search index is derived from the SAME JSX (rendered to text on first
 * search), so content has exactly one source of truth.
 */

import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import {
  ArchitectureDiagram,
  ClaimChainDiagram,
  CoordinatorRoundDiagram,
  DkgCeremonyDiagram,
  PaymentFlowDiagram,
  ThresholdEcdsaDiagram,
} from "./diagrams";

export interface DocSection {
  id: string;
  title: string;
  body: ReactNode;
}

export interface DocPage {
  slug: string;
  group: "GETTING STARTED" | "PROTOCOL" | "CRYPTOGRAPHY" | "OPERATIONS";
  n: string;
  title: string;
  lede: string;
  sections: DocSection[];
}

/* Shared class strings (match the console design system). */
export const tableCls =
  "w-full border-collapse text-left text-[13.5px] leading-[1.55] [&_td]:border-t [&_td]:border-rule [&_td]:px-3 [&_td]:py-2 [&_td]:align-top [&_th]:border-b [&_th]:border-rule-strong [&_th]:px-3 [&_th]:py-2 [&_th]:font-mono [&_th]:text-[10px] [&_th]:uppercase [&_th]:tracking-[.1em] [&_th]:text-ink-low";

function Code({ children }: { children: string }) {
  return (
    <pre className="my-4 overflow-x-auto rounded-lg border border-rule bg-bg-panel px-4 py-3 font-mono text-[12.5px] leading-[1.7] text-ink-hi">
      <code>{children}</code>
    </pre>
  );
}

function Note({ kind = "note", children }: { kind?: "note" | "warn"; children: ReactNode }) {
  const color = kind === "warn" ? "#E0B341" : "#34C48C";
  return (
    <div className="my-4 rounded-lg border border-rule bg-bg-panel px-4 py-3 text-[13.5px]" style={{ borderLeft: `2px solid ${color}` }}>
      <span className="mr-2 font-mono text-[10px] uppercase tracking-[.12em]" style={{ color }}>
        {kind === "warn" ? "heads up" : "note"}
      </span>
      <span className="text-ink-mid">{children}</span>
    </div>
  );
}

const PAGES: DocPage[] = [
  /* ---------------------------------------------------------------- */
  {
    slug: "introduction",
    group: "GETTING STARTED",
    n: "01",
    title: "What BitMoot is",
    lede: "An operating layer for Bitcoin-native organizations: governance in the open, custody in thresholds, no custodian anywhere.",
    sections: [
      {
        id: "layers",
        title: "Four layers",
        body: (
          <>
            <p>
              An <b>org</b> is a group of people who govern through signed Nostr events, hold their own keys, and move money without asking anyone's permission. The stack has four layers, each an open protocol you can self-host end to end:
            </p>
            <ArchitectureDiagram />
            <p>
              Everything sensitive on Nostr is NIP-44 encrypted to its recipients. Everything that moves money requires an M-of-N threshold. Nothing is editable after signing.
            </p>
          </>
        ),
      },
      {
        id: "principles",
        title: "Design principles",
        body: (
          <>
            <ul className="ml-5 list-disc space-y-1.5">
              <li><b>Open protocol, free to join.</b> Holding, governing and participating cost nothing. No subscriptions, no seats, no custody.</li>
              <li><b>The fee pays for the network, not the wallet.</b> Outbound payments carry a <b>tiered protocol fee: 1% under a bitcoin, 0.3% — the standard DEX taker fee — on a bitcoin and up, capped at 1M sats (~0.01 BTC)</b>. The more you move per payment, the less each sat costs to move — and a 100 BTC vault sweep exits for 0.01 BTC, less than a DEX swap would cost. The fee is visible on every proposal before any vote.</li>
              <li><b>Keys live in thresholds.</b> No device ever holds the org key. No server ever sees a full share set. The coordinator combines partials it can never turn into a key.</li>
              <li><b>Relays are dumb pipes.</b> Censorship-resistant by multi-relay publish; the org's record is the set of signed events, not a database row.</li>
              <li><b>Regtest-proven.</b> Every claim in these docs is exercised by the repo's e2e suites against a local Spark operator cluster.</li>
            </ul>
          </>
        ),
      },
    ],
  },

  /* ---------------------------------------------------------------- */
  {
    slug: "getting-started",
    group: "GETTING STARTED",
    n: "02",
    title: "Getting started",
    lede: "From zero to a functioning council wallet on regtest: relay, coordinator, spark operators, then an org with a founding ceremony.",
    sections: [
      {
        id: "stack",
        title: "Run the stack",
        body: (
          <>
            <p>Four moving pieces, all local:</p>
            <Code>{`# 1. The dev relay (Nostr, port 7790)
npx tsx scripts/dev-relay.ts

# 2. The coordinator (HTTP :8090 + Nostr combiner)
COORDINATOR_RELAYS=ws://127.0.0.1:7790 npx tsx coordinator/index.ts

# 3. A local Spark operator cluster (bitcoind + electrs + 3 SOs)
docker compose -f deploy/spark-regtest.yaml -p dkg up -d

# 4. The app
npm run dev`}</Code>
            <p>
              The app defaults to <code>ws://127.0.0.1:7790</code> and the coordinator at <code>http://localhost:8090</code> (override with <code>VITE_COORDINATOR_URL</code>). The operator cluster's CA is trusted via <code>OPERATOR_CA_DIR</code>.
            </p>
            <Note>
              The relay is a NIP-01 subset with full tag filtering and frame tracing (<code>RELAY_TRACE=1</code>). It is part of the runnable stack, not a toy: the e2e suites run against it.
            </Note>
          </>
        ),
      },
      {
        id: "first-org",
        title: "Found an org",
        body: (
          <>
            <ol className="ml-5 list-decimal space-y-2">
              <li><b>Create the org</b> — publishes kind 30078 (org config) signed by your identity key.</li>
              <li><b>Invite members</b> — each joins with a passkey-derived Nostr key; the org's member list lives on the config event.</li>
              <li><b>Run the founding ceremony</b> — the DKG panel's <em>"Start founding ceremony"</em> CTA walks every member through one round: each publishes a verifiable polynomial contribution (30089) and receives wrapped shares (30079). When enough contributions verify, the app publishes the 30082 council config — the wallet exists.</li>
              <li><b>Fund it</b> — a regtest deposit addressed to the committee's static deposit key; the claim runs as a committee round (see <a href="/docs/threshold-crypto">Threshold cryptography</a>).</li>
              <li><b>Pay</b> — propose a payment, collect votes, and the quorum round signs through the coordinator.</li>
            </ol>
          </>
        ),
      },
      {
        id: "verify",
        title: "Verify everything yourself",
        body: (
          <>
            <Code>{`# the threshold protocol, offline (10 checks)
npx tsx scripts/threshold-ecdsa-test.ts

# the coordinator, live (positive + negative)
npx tsx scripts/coordinator-e2e.ts

# the full regtest DKG flow (6 checks, needs the local stack)
NODE_TLS_REJECT_UNAUTHORIZED=0 LOCAL_STACK=1 npx tsx scripts/council-regtest-dkg.ts`}</Code>
            <p>
              The offline suite proves the property that matters: <b>M-of-N verifies a signature under the identity key while no party — not even a colluding minority — can sign</b>, and the identity key is never reconstructed anywhere.
            </p>
          </>
        ),
      },
    ],
  },

  /* ---------------------------------------------------------------- */
  {
    slug: "identity",
    group: "PROTOCOL",
    n: "03",
    title: "Identity",
    lede: "A member's Nostr key is their identity; a signature is a vote, a share, a payment. The org is a separate key held by a threshold.",
    sections: [
      {
        id: "keys",
        title: "Member keys",
        body: (
          <>
            <p>
              Members sign in with a <b>passkey</b> (WebAuthn PRF — the Nostr key is derived inside the secure enclave, never stored plaintext), an <b>nsec</b>, or a <b>NIP-07</b> extension. That key:
            </p>
            <ul className="ml-5 list-disc space-y-1.5">
              <li>signs every event — proposal, vote, share delivery, round contribution;</li>
              <li>derives NIP-44 conversation keys for pairwise encryption;</li>
              <li>never touches the org's funds directly — the council threshold does.</li>
            </ul>
          </>
        ),
      },
      {
        id: "org-identity",
        title: "The org key",
        body: (
          <>
            <p>
              The org's identity is a <b>separate key</b>: it signs nothing itself and is never reconstructed during normal operation. It exists only as M-of-N Shamir shares, each held encrypted (NIP-44, sealed to one member device) as purpose-0 shares. v2 (DKG) wallets go further: the key is <em>never</em> reconstructed anywhere, ever — see <a href="/docs/threshold-crypto">Threshold cryptography</a>.
            </p>
            <p>
              The council config event (30082) binds the identity pubkey to the member set, the threshold, and the polynomial commitments that make shares verifiable.
            </p>
          </>
        ),
      },
    ],
  },

  /* ---------------------------------------------------------------- */
  {
    slug: "governance",
    group: "PROTOCOL",
    n: "04",
    title: "Governance",
    lede: "Proposals, encrypted votes, execution records — an appendable public record that any relay can hold and no one can rewrite.",
    sections: [
      {
        id: "proposals",
        title: "Proposals and votes",
        body: (
          <>
            <p>
              A payment starts as kind <b>37000</b> (proposal): recipient, amount, purpose, and the protocol fee with its cap — visible before any vote. Votes are kind <b>30052</b>, signed per member and NIP-44 encrypted; the proposal's vote tally is recomputed from signatures, not trusted from any UI.
            </p>
            <p>
              Execution is a quorum round: every member device <b>re-verifies the proposal from its own state</b> (tally, bounds, policy) before contributing a share. A proposal that lost its majority simply never collects quorum.
            </p>
          </>
        ),
      },
      {
        id: "policies",
        title: "Policies",
        body: (
          <>
            <p>
              Every round request carries an <code>op</code>; each member device decides <em>locally</em> whether to participate under its own policy. Money-moving ops (<code>prepare_transfer</code>, sweeps) check the proposal and the vote tally; identity ops (<code>sign_ecdsa_auth</code>, <code>claim_decrypt</code>, derivation ops) are committee rounds that move no money.
            </p>
            <p>
              Refusal is honored end to end: a member that refuses a round simply never contributes, and the round fails without a signature — the negative path is an e2e check, not a promise.
            </p>
          </>
        ),
      },
    ],
  },

  /* ---------------------------------------------------------------- */
  {
    slug: "council-wallet",
    group: "PROTOCOL",
    n: "05",
    title: "The council wallet",
    lede: "M-of-N on everything: the identity key, spending thresholds, and the operational wallet's day-to-day movement.",
    sections: [
      {
        id: "thresholds",
        title: "Thresholds everywhere",
        body: (
          <>
            <table className={tableCls}>
              <thead>
                <tr><th>Asset</th><th>Control</th><th>Where the key lives</th></tr>
              </thead>
              <tbody>
                <tr><td>Identity (org key)</td><td>M-of-N committee</td><td>Shamir shares on member devices — or threshold rounds only (v2)</td></tr>
                <tr><td>Operational wallet</td><td>M-of-N committee</td><td>Spark keyshares with the operators</td></tr>
                <tr><td>Reserve vault</td><td>Taproot multisig</td><td>Bitcoin L1, deep storage</td></tr>
              </tbody>
            </table>
            <p>
              The operational wallet is a <b>Spark</b> wallet: lightning, spark transfers and USDB in seconds, every movement quorum-gated. Above the cap, payments sweep to the L1 vault.
            </p>
          </>
        ),
      },
      {
        id: "fees",
        title: "The fee, and its cap",
        body: (
          <>
            <p>
              Outbound payments carry a <b>tiered protocol fee: 1% on payments under a bitcoin, 0.3% on a bitcoin and up, capped at 1,000,000 sats (500 USDB)</b> per payment. It is computed identically on every device, shown on the proposal, and checked by every member during the quorum round — a proposal whose fee doesn't match its own arithmetic fails verification.
            </p>
            <p>
              The cap is the point: it makes deep-storage sweeps economically rational (a $2M vault sweep pays the same as a $4k lightning payout), while small payments stay proportional. Fees are paid in bitcoin. Nothing else is ever charged — joining, governing and holding are free.
            </p>
          </>
        ),
      },
    ],
  },

  /* ---------------------------------------------------------------- */
  {
    slug: "dkg-ceremony",
    group: "PROTOCOL",
    n: "06",
    title: "The DKG ceremony",
    lede: "How M members mint a shared identity key in one round — with no dealer, no trusted party, and no point where the key exists.",
    sections: [
      {
        id: "walkthrough",
        title: "The round, step by step",
        body: (
          <>
            <DkgCeremonyDiagram />
            <ol className="ml-5 list-decimal space-y-2">
              <li><b>Request.</b> The initiator publishes a 30083 round request, op <code>dkg_create</code>, p-tagged to every member.</li>
              <li><b>Contribute.</b> Each member device generates a random polynomial <code>fᵢ(x)</code> of degree M−1 with <code>fᵢ(0) = aᵢ</code>, and publishes ONE addressable 30089 event: the Feldman commitments <code>g^(fᵢ(j))</code> for j = 1..M and the public share commitments.</li>
              <li><b>Deliver.</b> Each device computes share <code>fᵢ(j)</code> for every other member j and delivers it NIP-44-encrypted to that member (30079 wallet-share events, sealed), with a hash seal the recipient can verify publicly.</li>
              <li><b>Verify.</b> Every device checks every commitment against every received share — a bad dealer is identifiable and the ceremony aborts.</li>
              <li><b>Config.</b> Once enough contributions verify, the app publishes the 30082 council config: the identity pubkey <code>x·G</code> where <code>x = Σ aᵢ</code>, the member set, the threshold, the generation. <b>No seed, no commitments of the full key</b> — the config alone leaks nothing reconstructable.</li>
            </ol>
            <Note kind="warn">
              The ceremony is restartable but not forkable: a member that misses the round re-runs a fresh ceremony (a <em>repair</em>) rather than trusting anyone's copy of a share.
            </Note>
          </>
        ),
      },
      {
        id: "why",
        title: "Why a ceremony at all",
        body: (
          <p>
            A dealer-based split (one device generates the key, hands out shares) has a single point of key exposure. A DKG has none: every participant contributes entropy, every share is publicly verifiable against published commitments, and the full key <code>x = Σ aᵢ</code> exists only implicitly — as the sum of secrets that never meet.
          </p>
        ),
      },
    ],
  },

  /* ---------------------------------------------------------------- */
  {
    slug: "threshold-crypto",
    group: "CRYPTOGRAPHY",
    n: "07",
    title: "Threshold cryptography",
    lede: "Threshold ECDSA for identity rounds, FROST for Schnorr, ECIES chains for claim secrets — partials combine, keys never do.",
    sections: [
      {
        id: "ecdsa",
        title: "Threshold ECDSA (the identity round)",
        body: (
          <>
            <p>
              ECDSA is linear-in-the-nonce, which is exactly what makes it thresholdizable. A signing round for digest <code>z</code> among M parties with shares <code>xᵢ</code>:
            </p>
            <ThresholdEcdsaDiagram />
            <ol className="ml-5 list-decimal space-y-2">
              <li><b>Nonce split.</b> Each party picks <code>kᵢ, uᵢ</code>; the joint nonce is <code>k = Σ kᵢ</code>, masked as <code>w = k·u</code>.</li>
              <li><b>MtA (multiply-to-add).</b> Pairs run a Paillier-masked protocol so each party ends up holding an additive share of <code>kᵢ·xⱼ</code> without learning it — the Paillier ciphertexts are decrypted under the receiver's own key.</li>
              <li><b>Joint inversion.</b> Parties publish <code>wᵢ = kᵢ·uᵢ − Σβ</code>; anyone computes <code>w = Σwᵢ</code> and its public inverse. Each party sets <code>c = uᵢ·w⁻¹</code> — a share of <code>k⁻¹</code> that never existed in one place.</li>
              <li><b>Partial + combine.</b> Each party publishes <code>σᵢ = c·z + r·kᵢ</code>; the coordinator (or any device) sums M of them into <code>σ</code>. The signature <code>(r, σ)</code> verifies under the identity pubkey.</li>
            </ol>
            <Note>
              The round is deliberately simple (semi-honest committee, documented): Paillier masking prevents share learning; ZK range proofs for malicious-fault tolerance are the roadmap, not the floor. Every step is exercised by <code>scripts/threshold-ecdsa-test.ts</code>.
            </Note>
          </>
        ),
      },
      {
        id: "schnorr",
        title: "FROST (Schnorr rounds)",
        body: (
          <p>
            Invoice and token signing use Schnorr, where threshold signing is native: round one collects nonce commitments, round two collects partial scalars <code>σᵢ = λᵢ·kᵢ + e·xᵢ</code> (Lagrange coefficients λ bind the exact participant set), and the combiner sums them. The committee runs it as a 30083/30084 round with the same policy gating as everything else.
          </p>
        ),
      },
      {
        id: "claims",
        title: "ECIES claim chains (leaf secrets)",
        body: (
          <>
            <p>
              Spark deposits claim through leaf secrets derived from the identity key. In a no-keeper wallet those secrets are <b>never derived by any single device</b> — the claim runs as a committee round:
            </p>
            <ClaimChainDiagram />
            <p>
              Because ECDH is homomorphic over point addition, every member's partial ECDH point (using its OWN purpose-2 share against the leaf's public key) sums into the exact shared secret an ECIES decryption needs. The leaf secret exists once, in one device's RAM, for one claim.
            </p>
          </>
        ),
      },
    ],
  },

  /* ---------------------------------------------------------------- */
  {
    slug: "coordinator",
    group: "OPERATIONS",
    n: "08",
    title: "The coordinator",
    lede: "A hosted round-combiner you can self-host in five minutes — it opens rounds, watches Nostr, sums partials, and learns nothing.",
    sections: [
      {
        id: "role",
        title: "A dumb combiner, on purpose",
        body: (
          <>
            <CoordinatorRoundDiagram />
            <p>
              The coordinator's entire authority is <em>arithmetic</em>: it watches the round's 30084 traffic, waits for M partials from the current subset, sums them, and publishes the result. It holds no shares, participates in no MtA, and cannot bias a nonce — a coordinator that returns a malformed signature simply fails verification on every device.
            </p>
            <p>
              It is also optional: rounds self-coordinate fine over pure Nostr (the initiator watches the same traffic). The hosted coordinator removes the latency of everyone-watches-everything and gives integrations a plain HTTP surface.
            </p>
          </>
        ),
      },
      {
        id: "api",
        title: "HTTP API",
        body: (
          <>
            <table className={tableCls}>
              <thead>
                <tr><th>Endpoint</th><th>Method</th><th>Body / params</th><th>Returns</th></tr>
              </thead>
              <tbody>
                <tr><td className="font-mono">/health</td><td>GET</td><td>—</td><td>identity pubkey, relay list, round count</td></tr>
                <tr><td className="font-mono">/v1/rounds</td><td>POST</td><td><code>digestHex</code>, <code>identityPubkeyHex</code>, <code>councilPubkeys[]</code>, <code>need</code>, <code>op</code>, <code>timeoutMs</code></td><td><code>roundId</code>, <code>wireRoundId</code>, <code>expiresAt</code></td></tr>
                <tr><td className="font-mono">/v1/rounds/:id</td><td>GET</td><td>—</td><td>status, partial count, participants, signature when signed</td></tr>
                <tr><td className="font-mono">/v1/rounds/:id/signature</td><td>GET</td><td>—</td><td>raw 64-byte signature once signed</td></tr>
              </tbody>
            </table>
            <p>
              <code>roundId</code> is the stable API handle; <code>wireRoundId</code> is the Nostr round's d-tag and changes on subset rotation — always poll by roundId.
            </p>
          </>
        ),
      },
      {
        id: "rotation",
        title: "Subset rotation",
        body: (
          <p>
            A round opens with the first M members of the council. If that subset produces nothing (a member offline), the coordinator rotates to the next M and republishes the request with a <b>fresh wire round id</b> — parties that join mid-rotation rebuild with one agreed Lagrange set, so mixed-subset math can't poison the signature. A round that already announced is progressing and is never rotated. Partials from foreign combiners are adopted only after verifying the combined result under the identity key.
          </p>
        ),
      },
      {
        id: "run",
        title: "Running one",
        body: (
          <Code>{`COORDINATOR_RELAYS=ws://127.0.0.1:7790 npx tsx coordinator/index.ts
# → coordinator ready at http://localhost:8090

# the wallet finds it via VITE_COORDINATOR_URL (or BITMOOT_COORDINATOR_URL
# server-side). With no coordinator configured, rounds self-coordinate
# over the relays.`}</Code>
        ),
      },
    ],
  },

  /* ---------------------------------------------------------------- */
  {
    slug: "nostr-protocol",
    group: "PROTOCOL",
    n: "09",
    title: "The Nostr layer",
    lede: "Every event kind the protocol uses, what signs it, what's encrypted, and what the relays are allowed to know.",
    sections: [
      {
        id: "kinds",
        title: "Event kinds",
        body: (
          <>
            <table className={tableCls}>
              <thead>
                <tr><th>Kind</th><th>Name</th><th>Signed by</th><th>Payload</th></tr>
              </thead>
              <tbody>
                <tr><td className="font-mono">30078</td><td>Org config</td><td>founder</td><td>org metadata, relay list, member roster</td></tr>
                <tr><td className="font-mono">30082</td><td>Council config</td><td>initiator</td><td>identity pubkey, threshold, member set, generation — no seed, no share commitments</td></tr>
                <tr><td className="font-mono">30083</td><td>Council request</td><td>initiator / coordinator</td><td>op + context (JSON <code>detail</code>), p-tagged to the round's devices, d = wire round id</td></tr>
                <tr><td className="font-mono">30084</td><td>Council response</td><td>member device</td><td>round message (announce / mta / weights / partial) — public wire data, no secrets</td></tr>
                <tr><td className="font-mono">30088</td><td>Round result</td><td>combiner</td><td>combined signature (both API + wire round ids in d tags)</td></tr>
                <tr><td className="font-mono">30089</td><td>DKG contribution</td><td>member device</td><td>Feldman commitments + public share commitments (addressable, one per member)</td></tr>
                <tr><td className="font-mono">30079</td><td>Wallet share</td><td>sender device</td><td>NIP-44-encrypted Shamir share + seal, tagged to one recipient</td></tr>
                <tr><td className="font-mono">30085-87</td><td>Reshare trio</td><td>members</td><td>rotation: public commitments → encrypted delivery → ack</td></tr>
                <tr><td className="font-mono">37000</td><td>Proposal</td><td>member</td><td>payment intent + fee (+ cap) — visible before voting</td></tr>
                <tr><td className="font-mono">30052</td><td>Vote</td><td>member</td><td>approve / reject, NIP-44 encrypted, replaceable per member</td></tr>
                <tr><td className="font-mono">9705</td><td>Execution record</td><td>initiator</td><td>on-chain execution proof for a proposal</td></tr>
              </tbody>
            </table>
          </>
        ),
      },
      {
        id: "relay-contract",
        title: "What the relay may know",
        body: (
          <>
            <p>
              Relays see metadata: who talks, round timing, message sizes, member sets. They never see: plaintext votes, Shamir shares (NIP-44 to one device), Paillier plaintexts, or any point where a share sum exists. Round messages on 30084 are <b>public wire data by construction</b> — masked shares and partial signatures that reveal nothing individually.
            </p>
            <p>
              The transport dedupes by event id, replays history on join (idempotent per sender), and publishes to every configured relay — multi-relay publish is the censorship story, not any one relay's goodwill.
            </p>
          </>
        ),
      },
    ],
  },

  /* ---------------------------------------------------------------- */
  {
    slug: "payments",
    group: "OPERATIONS",
    n: "10",
    title: "Payments",
    lede: "From proposal to settled transfer: quorum verification, committee signing, spark speed, and the capped protocol fee at every step.",
    sections: [
      {
        id: "flow",
        title: "The happy path",
        body: (
          <>
            <PaymentFlowDiagram />
            <p>
              Every step that could move money is a quorum round with a recorded proposal behind it. Member devices re-verify the proposal from their own copy of the org state before contributing — the vote tally, the recipient, the fee and its cap are checked M times, locally, by M independent code paths.
            </p>
          </>
        ),
      },
      {
        id: "limits",
        title: "Caps and sweeps",
        body: (
          <p>
            The operational wallet moves capped amounts in seconds. Above the cap, the same proposal flow sweeps to the reserve vault on L1 — where the fee cap makes deep storage cheap to exit. Inbound deposits claim through the committee (see <a href="/docs/threshold-crypto">ECIES claim chains</a>); refusal by any member blocks the claim — a committee of M can always stop a bad inbound.
          </p>
        ),
      },
    ],
  },

  /* ---------------------------------------------------------------- */
  {
    slug: "self-hosting",
    group: "OPERATIONS",
    n: "11",
    title: "Self-hosting",
    lede: "The whole stack is yours to run: relay, coordinator, bitcoind, electrs and a Spark operator cluster — on one machine, on regtest or mainnet.",
    sections: [
      {
        id: "components",
        title: "Components",
        body: (
          <>
            <table className={tableCls}>
              <thead>
                <tr><th>Component</th><th>Run</th><th>Default</th></tr>
              </thead>
              <tbody>
                <tr><td>Dev relay</td><td className="font-mono">npx tsx scripts/dev-relay.ts</td><td>:7790 (RELAY_PORT, RELAY_TRACE)</td></tr>
                <tr><td>Coordinator</td><td className="font-mono">npx tsx coordinator/index.ts</td><td>:8090 (COORDINATOR_RELAYS, PORT)</td></tr>
                <tr><td>App</td><td className="font-mono">npm run dev</td><td>Vite dev server; VITE_COORDINATOR_URL</td></tr>
                <tr><td>Spark operators</td><td className="font-mono">docker compose -f deploy/spark-regtest.yaml up</td><td>3 SOs + bitcoind + electrs (REST :30002)</td></tr>
              </tbody>
            </table>
            <p>
              The coordinator's identity key persists to <code>.coordinator-key</code> (gitignored) so rounds survive restarts; delete it to rotate the combiner identity.
            </p>
          </>
        ),
      },
      {
        id: "regtest",
        title: "The regtest e2e",
        body: (
          <Code>{`# 6 checks end to end: connect via threshold handshake, claim a deposit
# through the committee, sign the auth challenge by threshold ECDSA,
# pay, and prove refusal blocks a claim — no keeper, no reconstructed key.
NODE_TLS_REJECT_UNAUTHORIZED=0 LOCAL_STACK=1 npx tsx scripts/council-regtest-dkg.ts`}</Code>
        ),
      },
    ],
  },

  /* ---------------------------------------------------------------- */
  {
    slug: "threat-model",
    group: "CRYPTOGRAPHY",
    n: "12",
    title: "Threat model",
    lede: "What the committee model guarantees, what it deliberately does not yet, and where the roadmap hardens further.",
    sections: [
      {
        id: "guarantees",
        title: "Guarantees",
        body: (
          <ul className="ml-5 list-disc space-y-1.5">
            <li><b>No single device can sign or spend.</b> Sub-threshold coalitions cannot produce a signature — proven by e2e, not assumed.</li>
            <li><b>The identity key never exists in one place.</b> Not during DKG, not during signing, not during claims; the coordinator sees masked partials only.</li>
            <li><b>Relays learn nothing sensitive.</b> Encrypted votes and shares; public round data is mask-covered by construction.</li>
            <li><b>Governance is auditable.</b> Proposals and votes are signed events on relays anyone can mirror; tallies recompute from signatures.</li>
            <li><b>Refusal is honored.</b> A member that declines a round blocks it; a quorum cannot override an individual's device policy.</li>
          </ul>
        ),
      },
      {
        id: "limits",
        title: "Honest limits",
        body: (
          <>
            <ul className="ml-5 list-disc space-y-1.5">
              <li>The threshold rounds are <b>semi-honest-M secure</b>: privacy of shares holds against up to M−1 colluding members passively; malicious-fault tolerance (ZK range proofs on MtA, identifiable aborts) is on the roadmap.</li>
              <li>Relay availability is liveness, not safety: a fully censored relay set can slow rounds, never forge them.</li>
              <li>The coordinator is a DoS surface, not a trust surface: it can refuse service, it cannot forge, bias or learn.</li>
            </ul>
            <p>
              Every hardening step lands with an e2e check in this repo before it lands in these docs.
            </p>
          </>
        ),
      },
    ],
  },
];

export const DOC_PAGES = PAGES;

export function docBySlug(slug: string | undefined): DocPage | undefined {
  return PAGES.find((p) => p.slug === slug);
}

/* ------------------------------------------------------------------ */
/* Search                                                              */
/* ------------------------------------------------------------------ */

interface SearchEntry {
  page: string; // slug
  pageTitle: string;
  sectionId: string;
  heading: string;
  text: string;
}

let index: SearchEntry[] | null = null;

/** Strip JSX to plain text (rendered once, lazily, on first search). */
function sectionText(body: ReactNode): string {
  const html = renderToStaticMarkup(<>{body}</>);
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function buildIndex(): SearchEntry[] {
  const entries: SearchEntry[] = [];
  for (const page of PAGES) {
    for (const section of page.sections) {
      entries.push({
        page: page.slug,
        pageTitle: page.title,
        sectionId: section.id,
        heading: section.title,
        text: sectionText(section.body),
      });
    }
  }
  return entries;
}

export interface SearchHit {
  slug: string;
  pageTitle: string;
  sectionId: string;
  heading: string;
  /** The matching snippet, trimmed around the first hit. */
  snippet: string;
  score: number;
}

export function searchDocs(query: string, limit = 8): SearchHit[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  index ??= buildIndex();
  const hits: SearchHit[] = [];
  for (const entry of index) {
    const haystack = `${entry.heading} ${entry.text}`.toLowerCase();
    const at = haystack.indexOf(q);
    if (at === -1) continue;
    // Title matches rank above body matches.
    const score = entry.heading.toLowerCase().includes(q) ? 2 : 1;
    const start = Math.max(0, at - 60);
    const snippet =
      (start > 0 ? "…" : "") + entry.text.slice(start, at + q.length + 90).trim() + "…";
    hits.push({
      slug: entry.page,
      pageTitle: entry.pageTitle,
      sectionId: entry.sectionId,
      heading: entry.heading,
      snippet,
      score,
    });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

export { Code, Note };
