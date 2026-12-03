import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

/**
 * Public protocol documentation: identity, the Nostr layer, ceremonies,
 * governance, the council wallet, cryptography and the threat model.
 *
 * Single self-contained page — sections are data-driven, the sidebar tracks
 * scroll position, no markdown runtime (content is authored as JSX).
 */

const label = "font-mono text-xs uppercase tracking-[.12em]";
const heading = "font-medium tracking-tight";
const table =
  "w-full border-collapse text-left text-[13.5px] leading-[1.55] [&_td]:border-t [&_td]:border-rule [&_td]:px-3 [&_td]:py-2 [&_td]:align-top [&_th]:border-b [&_th]:border-rule-strong [&_th]:px-3 [&_th]:py-2 [&_th]:font-mono [&_th]:text-[10px] [&_th]:uppercase [&_th]:tracking-[.1em] [&_th]:text-ink-low";

interface Section {
  id: string;
  n: string;
  title: string;
  body: React.ReactNode;
}

const SECTIONS: Section[] = [
  {
    id: "overview",
    n: "01",
    title: "What BitMoot is",
    body: (
      <>
        <p>
          BitMoot is an operating layer for Bitcoin-native organizations. An
          <em> org</em> is a group of people who govern through signed Nostr
          events, hold their own keys, and move money without a custodian. The
          stack has four layers:
        </p>
        <table className={table}>
          <thead>
            <tr><th>Layer</th><th>Technology</th><th>Role</th></tr>
          </thead>
          <tbody>
            <tr><td className="font-mono">IDENTITY</td><td>Passkey → Nostr key (npub)</td><td>Who you are; your signature is your vote.</td></tr>
            <tr><td className="font-mono">GOVERNANCE</td><td>Nostr events, multi-relay</td><td>Proposals, encrypted votes, an appendable public record.</td></tr>
            <tr><td className="font-mono">OPERATIONAL WALLET</td><td>Spark (M-of-N council)</td><td>Lightning, Spark transfers and USDB in seconds, capped, quorum-gated.</td></tr>
            <tr><td className="font-mono">RESERVE VAULT</td><td>Bitcoin L1, Taproot multisig</td><td>Deep storage; above-cap and sweep payments.</td></tr>
          </tbody>
        </table>
        <p>
          Everything sensitive on Nostr is NIP-44 encrypted to its recipients.
          Everything that moves money requires an M-of-N council. Nothing is
          editable after signing.
        </p>
      </>
    ),
  },
  {
    id: "identity",
    n: "02",
    title: "Identity",
    body: (
      <>
        <p>
          A member signs in with a <strong>passkey</strong> (WebAuthn PRF — the
          Nostr key is derived inside the secure enclave, never stored
          plaintext), an <strong>nsec</strong>, or a <strong>NIP-07</strong>
          extension. That Nostr key is the member's identity:
        </p>
        <ul className="ml-5 list-disc space-y-1.5">
          <li>every event — proposal, vote, share, response — is signed with it;</li>
          <li>NIP-44 conversation keys encrypt payloads pairwise;</li>
          <li>the org's identity is a separate key (its own seed), held encrypted by the council.</li>
        </ul>
        <p>
          Signing an event is what makes it real: a vote is a signed event, a
          share delivery is a signed event, a payment response is a signed
          event. The relay record <em>is</em> the audit log.
        </p>
      </>
    ),
  },
  {
    id: "nostr",
    n: "03",
    title: "The Nostr layer",
    body: (
      <>
        <p>
          All coordination rides on NIP-01 relays. Events are signed (Schnorr
          over the member key), addressed to the org with
          <code className="mx-1 rounded bg-bg-elev-2 px-1 font-mono text-[12px]">a</code>
          tags, and either public or NIP-44 encrypted to their recipients. The
          kinds:
        </p>
        <table className={table}>
          <thead>
            <tr><th>Kind</th><th>Name</th><th>Author</th><th>Purpose</th></tr>
          </thead>
          <tbody>
            <tr><td className="font-mono">30078</td><td>OrgConfig</td><td>org key</td><td>name, council M-of-N set, vote threshold, vault signers, hot cap</td></tr>
            <tr><td className="font-mono">30079</td><td>WalletShare</td><td>org key</td><td>org identity seed, NIP-44 per council member</td></tr>
            <tr><td className="font-mono">30080</td><td>VaultSigner</td><td>member</td><td>member's x-only vault signer key</td></tr>
            <tr><td className="font-mono">30081</td><td>PsbtcCosign</td><td>member</td><td>vault PSBT co-signatures</td></tr>
            <tr><td className="font-mono">30082</td><td>CouncilConfig</td><td>coordinator</td><td>wallet council: generation, threshold, members, commitments</td></tr>
            <tr><td className="font-mono">30083</td><td>CouncilRequest</td><td>coordinator</td><td>a quorum round needs M contributions (op + context)</td></tr>
            <tr><td className="font-mono">30084</td><td>CouncilResponse</td><td>member</td><td>NIP-44 encrypted share / commitment / partial</td></tr>
            <tr><td className="font-mono">30085–87</td><td>Reshare ceremony</td><td>members</td><td>rotation: commitments, deliveries, acks</td></tr>
            <tr><td className="font-mono">30088</td><td>CouncilShare</td><td>creator</td><td>wallet share envelopes, NIP-44 per member</td></tr>
            <tr><td className="font-mono">37000</td><td>Proposal</td><td>any member</td><td>payment / config / feed-post proposal</td></tr>
            <tr><td className="font-mono">30052</td><td>Vote</td><td>any member</td><td>yes / no / abstain — replaceable, last one counts</td></tr>
            <tr><td className="font-mono">9705</td><td>Execution</td><td>executor</td><td>settlement record; other coordinators stand down</td></tr>
            <tr><td className="font-mono">9703</td><td>JoinRequest</td><td>outsider</td><td>ask to join</td></tr>
          </tbody>
        </table>
        <p>
          Relays are untrusted transport: they route and store but cannot read
          encrypted payloads, and cannot forge — every event is signature
          verified client-side. Multiple relays give redundancy; the org's
          record is the union of what its members observed.
        </p>
      </>
    ),
  },
  {
    id: "creation",
    n: "04",
    title: "Org creation ceremony",
    body: (
      <>
        <p>Creating an org is one flow that stands up every layer:</p>
        <ol className="ml-5 list-decimal space-y-1.5">
          <li>
            A fresh <strong>org seed</strong> generates the org's Nostr key.
            The OrgConfig (30078) is published with the creator as the initial
            council and the chosen vote threshold.
          </li>
          <li>
            A fresh <strong>wallet seed</strong> (separate from the org seed —
            the wallet can rotate without touching governance) is NIP-44
            encrypted into a share per council member (30079). The org key
            stays with the council only.
          </li>
          <li>
            The <strong>council wallet ceremony</strong> runs. The wallet's
            keys are generated by the council itself — <strong>distributed
            key generation (DKG)</strong>: every member contributes fresh
            randomness to each of the wallet's five purpose keys, verifies
            everyone else's contributions against public Feldman commitments,
            and assembles their own share. <strong>No device — not even the
            creator's — ever holds a wallet key or any seed</strong>; the keys
            come into existence as M members' shares, and their public
            commitments (plus the ceremony-derived chain codes) are published
            in the CouncilConfig (30082). No seed phrase exists anywhere, ever
            — M members' live devices are the only way to reconstruct, and
            every runtime key is derived additively on the shares without any
            reconstruction round.
          </li>
          <li>
            The creator publishes their vault signer key (30080) — the
            Taproot vault starts M-of-1 and grows with the council.
          </li>
        </ol>
        <p>
          The wallet's Spark / Lightning / USDB address is derived from the
          shared identity key, so the org has one stable receiving address that
          no single person controls.
        </p>
      </>
    ),
  },
  {
    id: "membership",
    n: "05",
    title: "Membership lifecycle",
    body: (
      <>
        <p><strong>Joining.</strong> An outsider publishes a JoinRequest (9703). A
        council member approves: the OrgConfig extends (council + member set),
        the newcomer receives the org seed share (30079), and the council
        wallet rotates (§7) so they receive a wallet share. They publish their
        vault signer key (30080) to join the reserve vault.</p>
        <p><strong>Leaving / removal.</strong> A <code className="rounded bg-bg-elev-2 px-1 font-mono text-[12px]">removeMember</code> config
        proposal passes → the new OrgConfig is published → the rotation
        ceremony runs (§7). The removed member receives no re-share, and their
        old share <em>fails verification against the new generation's
        commitments</em> — the coordinator rejects stale shares before they
        count. Revocation is cryptographic, not a policy promise.</p>
        <p><strong>Rotation = resharing.</strong> Each of M contributors re-shares
        their Lagrange-weighted share with a fresh polynomial of the new
        threshold: public commitments (30085), per-recipient encrypted
        deliveries (30086), member acks (30087), then the next-generation
        CouncilConfig. The seed is never reconstructed during the ceremony, and
        the wallet's address does not change.</p>
      </>
    ),
  },
  {
    id: "governance",
    n: "06",
    title: "Governance",
    body: (
      <>
        <p>
          Governance is signed events counted by the client. Any member creates
          a proposal (kind 37000, NIP-44 encrypted payload); members vote
          (30052); the proposal is <strong>passed</strong> when yes-votes ≥ the
          org threshold. Passing opens the settlement door — it never moves
          anything by itself.
        </p>
        <table className={table}>
          <thead><tr><th>Proposal type</th><th>What settling it does</th></tr></thead>
          <tbody>
            <tr><td className="font-mono">PAYMENT</td><td>Lightning / Spark / USDB / on-chain payout to the approved recipient and amount (§8)</td></tr>
            <tr><td className="font-mono">CONFIG</td><td>threshold change, add/remove member, vault signer changes, permissions, profile — applied with the org key, council wallet rotates if the council changed</td></tr>
            <tr><td className="font-mono">FEED POST</td><td>publishes the approved note to the org feed</td></tr>
            <tr><td className="font-mono">GENERAL</td><td>records a decision; no execution</td></tr>
            <tr><td className="font-mono">DISSOLVE</td><td>ends the org: read-only forever after execution (wallet must be empty first). Share envelopes are NIP-09-deleted at execution; each member purges their own proposals/votes via NIP-09 — see docs/flows.md §9</td></tr>
          </tbody>
        </table>
        <p>
          Every step is separately signed: the proposal, each vote, the
          execution record. The ledger is append-only — corrections are new
          events, never edits.
        </p>
      </>
    ),
  },
  {
    id: "wallet",
    n: "07",
    title: "The council wallet (M-of-N)",
    body: (
      <>
        <p>
          The operational wallet has no seed to steal. Its key material is
          generated jointly by the council (DKG) and Shamir-shared with public
          Feldman commitments, and every runtime key is derived
          <strong> additively on the shares</strong> — key derivation needs no
          round at all. Signatures still require live quorum:
        </p>
        <ul className="ml-5 list-disc space-y-1.5">
          <li>
            <strong>Unlock</strong> — a member fetches the config and their
            share envelope, verifies their shares against the commitments, and
            starts their device listener. They can now <em>confirm</em> rounds.
            One open session per device (a Web Lock keeps a second tab from
            double-answering rounds).
          </li>
          <li>
            <strong>Open session</strong> — an M-of-N round reconstructs the
            identity secret <em>in memory only</em> (needed because the Breez
            ECDSA handshake cannot be thresholded). Cleared on lock, never
            persisted.
          </li>
          <li>
            <strong>FROST signing</strong> — the committee emulates the wallet's
            user position with threshold-generated nonces and piece-wise
            partials: no member (and no coordinator) ever holds a leaf secret
            or a nonce scalar, and the resulting partial is byte-identical to
            the single-party wallet's — validated against the shipped
            implementation across both key parities.
          </li>
          <li>
            <strong>Every fund movement</strong> — transfer preparation, FROST
            signing — opens a quorum round: the coordinator requests M
            contributions over Nostr, each member device answers under its own
            policy (payment-bound rounds verify the proposal themselves), and
            every share is verified against the <em>current</em> generation's
            commitments before it counts.
          </li>
          <li>
            <strong>Visible windows</strong> — every round request carries an
            expiry: members see whether a round is still WAITING for
            signatures or already EXPIRED, straight from the relay event.
            Expired rounds accept nothing; the payment re-requests with a
            fresh window.
          </li>
        </ul>
        <p>
          A modified client cannot bypass its own member's refusal — the round
          simply never reaches quorum. Stale shares from before a rotation are
          rejected by the commitments.
        </p>
      </>
    ),
  },
  {
    id: "settlement",
    n: "08",
    title: "Payment settlement flow",
    body: (
      <>
        <p>When a payment proposal passes, settlement is automatic: any member
        device holding wallet material coordinates the round (council orgs
        auto-open the session on demand). Manual buttons are fallbacks only:</p>
        <ol className="ml-5 list-decimal space-y-1.5">
          <li>guards re-checked — not executed, hot cap, details match the proposal;</li>
          <li>the payment is bound to its proposal id (context travels in every round);</li>
          <li>the SDK's transfer preparation runs as a <em>prepare_transfer</em> quorum round — every member device re-verifies the proposal from its own state, then contributes its share; keys derive on the shares locally (no reconstruction round), the re-key delta is split to the operators through a rotating encrypted chain (one random member transiently handles one leaf difference — auditable, never the fixed coordinator);</li>
          <li>FROST rounds with the Spark operators sign the refunds and the spending jobs (operator-commits-first);</li>
          <li>the transfer settles in ~1 second; the Execution event (9705) is published so other coordinators stand down;</li>
          <li>a small platform fee is charged; the record is public.</li>
        </ol>
        <p>
          The settlement is M-of-N twice over: the <strong>vote</strong> (M yes
          votes passed the proposal) and the <strong>quorum round</strong> (M
          devices each re-verified it and contributed). Lightning sends prefer
          Spark transfers so they settle through the same gated path.
        </p>
      </>
    ),
  },
  {
    id: "usdb",
    n: "09",
    title: "USDB & threshold Schnorr",
    body: (
      <>
        <p>
          USDB is a Bitcoin-native stablecoin on Spark. Token movements are
          BIP-340 Schnorr signatures of the wallet's identity key — and the
          identity key is Shamir-shared exactly like the seed. So USDB payments
          are <strong>threshold Schnorr</strong>:
        </p>
        <ol className="ml-5 list-decimal space-y-1.5">
          <li>each member commits to two nonce scalars (round 1);</li>
          <li>the coordinator announces the participant set + message; every binding factor and nonce contribution becomes publicly computable from the commitment set;</li>
          <li>each member returns its partial signature (its Lagrange-weighted share times the challenge);</li>
          <li>the coordinator verifies every partial against the participant's commitment-derived key <em>before</em> aggregating, then requires the aggregate nonce to have even y (BIP-340) — otherwise the round restarts with fresh nonces.</li>
        </ol>
        <p>
          No session — and no single member — holds enough identity material to
          move USDB alone. Balance and movements are displayed on the treasury
          page in dollars.
        </p>
      </>
    ),
  },
  {
    id: "vault",
    n: "10",
    title: "The reserve vault & the hot cap",
    body: (
      <>
        <p>
          The two-tier treasury: a capped <strong>hot</strong> council wallet
          for speed, and a cold <strong>reserve vault</strong> — a Taproot
          M-of-N output on Bitcoin L1 whose signers are the council's published
          x-only keys. Excess operational balance sweeps to the vault; payments
          above the hot cap settle from it; both are proposal-gated.
        </p>
        <p>
          Vault spends are PSBT flows: the coordinator builds the spend, members
          publish co-signatures (30081) until the threshold is met, the last
          signature finalizes and broadcasts. Time-locks and fee ladders back
          unilateral recovery if operators ever disappear.
        </p>
      </>
    ),
  },
  {
    id: "rotation",
    n: "11",
    title: "Rotation & revocation",
    body: (
      <>
        <p>
          Membership changes are config proposals. When one passes and applies,
          the council wallet rotates automatically: the resharing ceremony
          (§5) re-shares the seed and identity key to the new council at the
          new threshold.
        </p>
        <table className={table}>
          <thead><tr><th>Change</th><th>Effect on the wallet</th></tr></thead>
          <tbody>
            <tr><td className="font-mono">ADD MEMBER</td><td>they receive a share delivery in the ceremony; generation +1</td></tr>
            <tr><td className="font-mono">REMOVE MEMBER</td><td>no delivery reaches them; their share fails verification; they can no longer confirm, sign, or send</td></tr>
            <tr><td className="font-mono">THRESHOLD</td><td>the resharing polynomials use the new M</td></tr>
          </tbody>
        </table>
        <p>
          Rotation needs the current threshold of member devices online; it
          retries if the council is offline, and the wallet's address never
          changes across generations.
        </p>
      </>
    ),
  },
  {
    id: "crypto",
    n: "12",
    title: "Cryptography appendix",
    body: (
      <>
        <p><strong>Event signing.</strong> Every Nostr event is signed with
        Schnorr over the member key; the event id is the SHA-256 of the
        canonical serialization, so any client can verify any event.</p>
        <p><strong>NIP-44 encryption.</strong> Pairwise payloads use a
        conversation key derived from the two parties' keys (ECDH → HKDF →
        ChaCha-based scheme). Proposals, votes, wallet shares, quorum
        responses and rotation deliveries are all pairwise encrypted.</p>
        <p><strong>Shamir + Feldman VSS.</strong> A 32-byte secret is split with
        a random polynomial of degree M−1 over the secp256k1 scalar field: share
        i is f(i), and M shares reconstruct by Lagrange interpolation at 0;
        M−1 reveal nothing. Each polynomial publishes commitments
        <code className="mx-1 rounded bg-bg-elev-2 px-1 font-mono text-[12px]">{'[g^a0, g^a1, …]'}</code>,
        so a share verifies without knowing the secret:
        <code className="mx-1 rounded bg-bg-elev-2 px-1 font-mono text-[12px]">{'g^f(i) = Π C_k^i^k'}</code>.
        The wallet seed is carried as two scalars, each with its own
        polynomial. Verifying against the
        <em> current generation's</em> commitments is what makes rotation
        revocation real.</p>
        <p><strong>Threshold Schnorr (FROST-style).</strong> Members commit to
        nonce pairs (d_i, e_i) before the message is fixed; the binding factor
        ρ_i = H(i, m, commitment set) makes the nonces non-grindable; the
        partial is z_i = d_i + ρ_i·e_i + λ_i·s_i·c with λ_i the Lagrange
        coefficient over the participant set; the coordinator verifies each
        partial (z_i·G = R_i + ρ_i·c·P_i) before aggregating z = Σ z_i, and
        restarts with fresh nonces if the aggregate nonce has odd y (BIP-340).
        No member ever reconstructs the identity secret to sign.</p>
        <p><strong>Spark FROST.</strong> On Spark, every transfer is a FROST
        signature over key_aggregate = user_key + operators_shares — the user
        side is mandatory, the operator side is threshold. The council signer
        reproduces Spark's own key derivation and package formats byte-for-byte
        (the operators cannot distinguish a council wallet from a single-party
        one), while the user side itself becomes M-of-N.</p>
        <p><strong>Key derivation.</strong> All wallet keys derive from the
        account master
        <code className="mx-1 rounded bg-bg-elev-2 px-1 font-mono text-[12px]">{"m/8797555'/{account}'"}</code>:
        identity 0', leaf signing
        <code className="mx-1 rounded bg-bg-elev-2 px-1 font-mono text-[12px]">{"1'/{H(leafId)}'"}</code>,
        static deposits
        <code className="mx-1 rounded bg-bg-elev-2 px-1 font-mono text-[12px]">{"3'/{index}'"}</code>,
        and leaf keys are additively tweaked per transfer (tweak = old − new),
        so spent leaves
        die with their secret and knowledge of an old key gives nothing about
        the new one.</p>
      </>
    ),
  },
  {
    id: "threat",
    n: "13",
    title: "Threat model",
    body: (
      <>
        <table className={table}>
          <thead><tr><th>Adversary</th><th>Outcome</th></tr></thead>
          <tbody>
            <tr><td>Compromised member device</td><td>useless alone: rounds fail closed without live quorum; the seed never rests on any device</td></tr>
            <tr><td>Malicious coordinator</td><td>cannot forge a round: every member re-verifies the proposal and every share is verified before aggregation; worst case it withholds its own contribution</td></tr>
            <tr><td>Removed member</td><td>share fails verification after rotation; no delivery reaches them; cannot confirm, sign or send</td></tr>
            <tr><td>Relay operator</td><td>sees only encrypted payloads and public commitments; cannot read, forge, or reorder the record</td></tr>
            <tr><td>Spark operators (federation)</td><td>moment-in-time trust: any single operator is tolerated, keys are rotated per transfer, unilateral exit to L1 exists</td></tr>
            <tr><td>M colluding members</td><td>the theoretical limit of M-of-N: they can act — governance visibility, per-device proposal checks and the public relay record are the counterweights</td></tr>
          </tbody>
        </table>
        <p><strong>Known v1 boundaries</strong> (documented, deliberate):
        identity-key ECDSA (Breez handshake, transfer-package signatures) is
        session-scoped rather than thresholded; USDB balance should stay within
        the hot cap for this reason; receiving requires quorum (an offline
        council cannot claim inbound value — it also cannot be stolen); partial
        sends may require a leaf swap routed through the SSP.</p>
      </>
    ),
  },
];

export function DocsPage() {
  const [active, setActive] = useState(SECTIONS[0].id);

  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (visible) setActive(visible.target.id);
      },
      { rootMargin: "-96px 0px -55% 0px" },
    );
    for (const section of SECTIONS) {
      const el = document.getElementById(section.id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, []);

  return (
    <main className="min-h-screen bg-bg-void font-display text-[16px] leading-[1.65] text-ink-hi">
      <header className="sticky top-0 z-20 flex h-[68px] items-center justify-between border-b border-rule bg-bg-void/95 px-[clamp(20px,5vw,72px)] backdrop-blur">
        <Link className="font-mono text-[15px] font-semibold tracking-[.14em]" to="/" aria-label="BitMoot home">
          BIT<span className="font-light">MOOT</span>
          <b className="font-medium text-sats">.</b>
          <span className={`ml-3 hidden font-mono text-[10px] uppercase tracking-[.14em] text-ink-low sm:inline`}>PROTOCOL DOCS</span>
        </Link>
        <Link className={`${label} border-l border-rule-strong pl-6 text-ink-mid hover:text-ink-hi`} to="/">
          ← BACK
        </Link>
      </header>

      <div className="mx-auto grid max-w-[1200px] grid-cols-[220px_minmax(0,1fr)] gap-[clamp(28px,5vw,64px)] px-[clamp(20px,4vw,48px)] py-[clamp(36px,5vw,64px)] max-[900px]:grid-cols-1">
        {/* sidebar */}
        <nav aria-label="Documentation" className="sticky top-[92px] self-start max-[900px]:hidden">
          <p className={`mb-3 ${label} text-ink-low`}>CONTENTS</p>
          <ul className="space-y-[7px]">
            {SECTIONS.map((section) => (
              <li key={section.id}>
                <a
                  href={`#${section.id}`}
                  className={`flex gap-2 text-[13.5px] transition-colors ${
                    active === section.id ? "text-sats" : "text-ink-mid hover:text-ink-hi"
                  }`}
                >
                  <span className="font-mono text-[11px] leading-[1.9] text-ink-low">{section.n}</span>
                  {section.title}
                </a>
              </li>
            ))}
          </ul>
          <p className={`mt-6 border-t border-rule pt-4 ${label} text-ink-low`}>
            v1 · REGTEST-PROVEN
          </p>
        </nav>

        {/* body */}
        <article className="min-w-0">
          <p className={`mb-4 text-sats ${label}`}>
            <i className="mr-2 inline-block h-1.5 w-1.5 rounded-full bg-sats" /> PROTOCOL REFERENCE
          </p>
          <h1 className={`max-w-[720px] text-[clamp(2rem,4vw,3.2rem)] ${heading}`}>
            How BitMoot works,<br />end to end.
          </h1>
          <p className="mb-14 mt-5 max-w-[680px] text-ink-mid">
            Identity, governance, the M-of-N council wallet, the cryptography
            behind them, and every event that makes an org run — on one page.
          </p>

          <div className="space-y-[72px]">
            {SECTIONS.map((section) => (
              <section key={section.id} id={section.id} className="scroll-mt-[92px]">
                <p className={`mb-2 font-mono text-[11px] uppercase tracking-[.14em] text-sats`}>
                  {section.n}
                </p>
                <h2 className={`mb-4 text-[clamp(1.5rem,2.6vw,2.1rem)] ${heading}`}>{section.title}</h2>
                <div className="max-w-[760px] space-y-4 text-[15.5px] text-ink-mid [&_b]:font-medium [&_b]:text-ink-hi [&_code]:text-ink-hi [&_em]:text-ink-hi [&_li::marker]:text-sats [&_ol]:text-ink-mid [&_ul]:text-ink-mid">
                  {section.body}
                </div>
              </section>
            ))}
          </div>

          <footer className="mt-20 border-t border-rule pt-6">
            <p className={`mb-3 ${label} text-ink-low`}>GO DEEPER</p>
            <div className="flex flex-wrap gap-x-8 gap-y-2">
              <Link className={`${label} text-ink-mid hover:text-ink-hi`} to="/">← BitMoot home</Link>
              <a className={`${label} text-ink-mid hover:text-ink-hi`} href="https://docs.spark.money/llms.txt" target="_blank" rel="noreferrer">SPARK PROTOCOL ↗</a>
              <a className={`${label} text-ink-mid hover:text-ink-hi`} href="https://github.com/nostr-protocol/nips" target="_blank" rel="noreferrer">NOSTR NIPS ↗</a>
            </div>
          </footer>
        </article>
      </div>
    </main>
  );
}
