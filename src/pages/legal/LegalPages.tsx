import { Link } from "react-router-dom";

/**
 * Legal documents (privacy, terms, mentions légales) for the hosted BitMoot
 * service, operated by HexQuarter EURL. Content is authored as JSX; every
 * value that MUST be completed before production is wrapped in <Fill> so it
 * renders highlighted and can't be shipped unnoticed.
 */

const label = "font-mono text-xs uppercase tracking-[.12em]";

function Fill({ children }: { children: string }) {
  return (
    <span className="rounded border border-sats/60 bg-sats/10 px-1 font-mono text-[0.92em] text-sats" title="Placeholder — complete before publishing">
      {children}
    </span>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-[92px]">
      <h2 className="mb-3 text-[1.35rem] font-medium tracking-tight text-ink-hi">{title}</h2>
      <div className="max-w-[74ch] space-y-3 text-[15px] leading-[1.7] text-ink-mid [&_a]:text-sats [&_a]:hover:underline [&_b]:font-medium [&_b]:text-ink-hi [&_li::marker]:text-sats [&_code]:rounded [&_code]:border [&_code]:border-rule [&_code]:bg-bg-panel [&_code]:px-1 [&_code]:font-mono [&_code]:text-[13px] [&_code]:text-ink-hi">
        {children}
      </div>
    </section>
  );
}

function ReviewNotice() {
  return (
    <div className="my-8 rounded-lg border border-rule bg-bg-panel px-4 py-3 text-[13px]" style={{ borderLeft: "2px solid #E0B341" }}>
      <span className="mr-2 font-mono text-[10px] uppercase tracking-[.12em] text-pending">before you publish</span>
      <span className="text-ink-mid">
        Remaining values in <Fill>[brackets]</Fill> must be completed (RCS registration number, publication director, hosting provider, consumer mediator, publication date). These documents are drafted for HexQuarter EURL's hosted BitMoot service and describe its non-custodial design, but they are not legal advice — have a French lawyer review them against your actual operations before going live.
      </span>
    </div>
  );
}

function LegalShell({ title, subtitle, updated, children }: { title: string; subtitle: string; updated: string; children: React.ReactNode }) {
  return (
    <main className="min-h-screen bg-bg-void font-display text-[16px] leading-[1.65] text-ink-hi">
      <header className="sticky top-0 z-20 flex h-[68px] items-center justify-between border-b border-rule bg-bg-void/95 px-[clamp(20px,5vw,72px)] backdrop-blur">
        <Link className="font-mono text-[15px] font-semibold tracking-[.14em]" to="/" aria-label="BitMoot home">
          BIT<span className="font-light">MOOT</span>
          <b className="font-medium text-sats">.</b>
          <span className="ml-3 hidden font-mono text-[10px] uppercase tracking-[.14em] text-ink-low sm:inline">LEGAL</span>
        </Link>
        <div className="flex items-center gap-5">
          <Link className={`${label} border-l border-rule-strong pl-5 text-ink-mid hover:text-ink-hi`} to="/legal">NOTICE</Link>
          <Link className={`${label} text-ink-mid hover:text-ink-hi`} to="/legal/privacy">PRIVACY</Link>
          <Link className={`${label} text-ink-mid hover:text-ink-hi`} to="/legal/terms">TERMS</Link>
        </div>
      </header>
      <div className="mx-auto max-w-[860px] px-[clamp(20px,4vw,48px)] py-[clamp(36px,5vw,64px)]">
        <p className={`mb-4 ${label} text-sats`}>HEXQUARTER EURL · {updated}</p>
        <h1 className="mb-3 text-[clamp(1.9rem,3.4vw,2.8rem)] font-medium tracking-tight">{title}</h1>
        <p className="mb-12 max-w-[680px] text-[17px] leading-[1.6] text-ink-mid">{subtitle}</p>
        <ReviewNotice />
        <div className="space-y-12">{children}</div>
        <footer className="mt-16 flex flex-wrap gap-x-8 gap-y-2 border-t border-rule pt-6">
          <Link className={`${label} text-ink-mid hover:text-ink-hi`} to="/">← BITMOOT HOME</Link>
          <Link className={`${label} text-ink-mid hover:text-ink-hi`} to="/docs">DOCS</Link>
        </footer>
      </div>
    </main>
  );
}

/* ------------------------------------------------------------------ */
/* Mentions légales (LCEN)                                             */
/* ------------------------------------------------------------------ */

export function LegalNoticePage() {
  return (
    <LegalShell
      title="Legal notice"
      subtitle="Information required by French law (LCEN, article 6-III) for the publication of this site."
      updated="LEGAL NOTICE"
    >
      <Section id="publisher" title="Publisher (Éditeur)">
        <ul className="ml-5 list-disc space-y-1.5">
          <li>Company: <b>HexQuarter EURL</b>, a single-member limited liability company under French law</li>
          <li>Registered office: 28 Chemin du Bois Basselin, 88100 Saint-Dié-des-Vosges, France</li>
          <li>Share capital: 500 euros</li>
          <li>Registration: SIREN 941 692 360 · RCS <Fill>[Épinal — registration number]</Fill></li>
          <li>Intra-community VAT number: FR10941692360</li>
          <li>Publication director: <Fill>[legal representative's full name]</Fill></li>
          <li>Contact: <a href="mailto:legal@hexquarter.com">legal@hexquarter.com</a></li>
        </ul>
      </Section>
      <Section id="hosting" title="Hosting provider (Hébergeur)">
        <ul className="ml-5 list-disc space-y-1.5">
          <li>Host: <Fill>[hosting company name]</Fill></li>
          <li>Address: <Fill>[host's registered address]</Fill></li>
          <li>Phone / contact: <Fill>[host contact]</Fill></li>
        </ul>
      </Section>
      <Section id="service" title="About the service">
        <p>
          This site provides access to BitMoot, an open-protocol governance and self-custodial treasury application built on Nostr and the Spark network. The hosted service (web application, hosted relays, hosted round coordinator) is operated by HexQuarter EURL. The underlying software is open source under the <a href="https://github.com/hexquarter/bitmoot" target="_blank" rel="noreferrer">GNU GPLv3</a>, available at <a href="https://github.com/hexquarter/bitmoot" target="_blank" rel="noreferrer">github.com/hexquarter/bitmoot</a>.
        </p>
        <p>
          HexQuarter EURL never holds users' keys, seeds or funds, and cannot move user funds. See the <Link to="/legal/terms">Terms of Service</Link> for the self-custody arrangements and the <Link to="/legal/privacy">Privacy Policy</Link> for data processing.
        </p>
      </Section>
      <Section id="mediation" title="Consumer mediation">
        <p>
          In accordance with article L.612-1 of the French Code de la consommation, a consumer may use a consumer mediation scheme free of charge. The mediator(s) that HexQuarter EURL falls under: <Fill>[mediator's name and reference, to be designated]</Fill>. The European online dispute resolution platform is available at <a href="https://ec.europa.eu/consumers/odr" target="_blank" rel="noreferrer">ec.europa.eu/consumers/odr</a>.
        </p>
      </Section>
    </LegalShell>
  );
}

/* ------------------------------------------------------------------ */
/* Privacy policy                                                      */
/* ------------------------------------------------------------------ */

export function PrivacyPage() {
  return (
    <LegalShell
      title="Privacy Policy"
      subtitle="What the hosted BitMoot service processes, what it deliberately cannot see, and your rights — written for a product whose design goal is that we hold as little as possible."
      updated="PRIVACY POLICY · DRAFT"
    >
      <Section id="controller" title="1. Who is responsible">
        <p>
          The data controller for the hosted BitMoot service is <b>HexQuarter EURL</b>, 28 Chemin du Bois Basselin, 88100 Saint-Dié-des-Vosges, France, SIREN 941 692 360 ("HexQuarter", "we"). Contact for privacy matters: <a href="mailto:privacy@hexquarter.com">privacy@hexquarter.com</a>.
        </p>
        <p>
          BitMoot is self-custodial: your cryptographic keys are generated on your device (passkey-protected or imported by you) and are never transmitted to HexQuarter or anyone else. We therefore do not possess — and cannot access — the data that most services hold.
        </p>
      </Section>

      <Section id="data" title="2. What we process">
        <ul className="ml-5 list-disc space-y-2">
          <li><b>Account identifier.</b> Your account <em>is</em> your Nostr public key (a pseudonymous identifier). We process it to recognize your account when you use the hosted app. It is public by design of the Nostr protocol.</li>
          <li><b>Org content you publish.</b> Proposals, votes (NIP-44 encrypted to members), org configurations, round messages and feed posts are <b>signed Nostr events</b>. They are stored on Nostr relays — the hosted relays we operate and/or relays you or your org configure (which may be operated by third parties). Relays necessarily see the metadata of events addressed to them.</li>
          <li><b>Round coordination data.</b> The hosted coordinator processes the quorum rounds your org triggers: which round is open, its operation type and context (e.g. a payment amount and destination being approved), which members respond, and the partial cryptographic contributions needed to combine a signature. It processes <b>no keys</b> — partials are computed so that the complete key never exists anywhere, including on the coordinator.</li>
          <li><b>Technical logs.</b> The hosted site and coordinator keep server logs (IP address, user agent, timestamps, requested endpoints) for security and service integrity.</li>
          <li><b>Local storage on your device.</b> Session material, your relay list and settings are stored in your browser's local storage. This data stays on your device; it is not transmitted to us.</li>
          <li><b>Support communications.</b> If you contact us for support, we process what you send us to answer you.</li>
        </ul>
        <p>
          We do <b>not</b> process: your name (unless you publish it yourself in a profile), email address, phone number, payment card data, private keys, seeds, decrypted votes, or behavioral/tracking data. We do not use third-party analytics or advertising cookies.
        </p>
      </Section>

      <Section id="basis" title="3. Why we process it (legal bases)">
        <ul className="ml-5 list-disc space-y-1.5">
          <li><b>Contract</b> (art. 6(1)(b) GDPR): processing your account identifier and round data to provide the service you asked for.</li>
          <li><b>Legitimate interest</b> (art. 6(1)(f) GDPR): server logs for the security, integrity and availability of the hosted infrastructure; abuse prevention.</li>
          <li><b>Legal obligation</b> (art. 6(1)(c) GDPR): keeping accounting records for the protocol fees we collect, where applicable.</li>
        </ul>
        <p>
          Where processing relies on your consent (if any optional feature requires one), you may withdraw it at any time.
        </p>
      </Section>

      <Section id="retention" title="4. How long we keep it">
        <ul className="ml-5 list-disc space-y-1.5">
          <li>Server logs: <Fill>[12 months]</Fill>, then deleted or anonymized.</li>
          <li>Round coordination data: kept only while the round is open, plus <Fill>[30 days]</Fill> of operational history for service integrity.</li>
          <li>Support communications: for the duration of the exchange, then <Fill>[12 months]</Fill>.</li>
          <li>Nostr events: relays store events under their own policy. Deleting an org event publishes a NIP-09 deletion request; relays that honor it remove their copy. Because Nostr is a network of independent relays, <b>we cannot guarantee the erasure of events you published to third-party relays</b> — publishing to a relay is, by design, making data available to that relay's operator.</li>
        </ul>
      </Section>

      <Section id="recipients" title="5. Who else is involved">
        <ul className="ml-5 list-disc space-y-1.5">
          <li><b>Nostr relays</b> — ours and any your org configures. Third-party relay operators process your org's events under their own policies; the Nostr protocol is permissionless and public by design.</li>
          <li><b>Spark operators.</b> Wallet operations run through the Spark operator network per the protocol. Operators hold keyshares of your org's wallet but cannot sign anything alone; the committee threshold applies to them as to any party.</li>
          <li><b>Infrastructure providers</b> — the hosting provider for the hosted service: <Fill>[host name]</Fill>. They process technical data on our instructions.</li>
        </ul>
        <p>
          We do not sell data, and we do not share it for advertising. Transfers outside the EU, if any arise (e.g. hosting or infrastructure locations), are covered by <Fill>[adequacy decision / standard contractual clauses — specify]</Fill>.
        </p>
      </Section>

      <Section id="rights" title="6. Your rights">
        <p>
          Under the GDPR you may request access, rectification, erasure, restriction, portability of your data, and object to processing based on legitimate interest. Contact <a href="mailto:privacy@hexquarter.com">privacy@hexquarter.com</a>. You may also lodge a complaint with the CNIL (the French supervisory authority, cnil.fr) or the authority of your residence.
        </p>
        <p>
          Two honest limits of a self-custodial, relay-based product: (1) we hold so little about you that "access to your data" mostly means your own signed events, which you already possess and can export from the app at any time; (2) events published to third-party relays are under those operators' control, and erasure requests are honored by each relay on a best-effort basis.
        </p>
      </Section>

      <Section id="security" title="7. Security">
        <p>
          Sensitive payloads are end-to-end encrypted (NIP-44) between the devices concerned. Keys never leave your device (passkey-protected derivation, or a key you imported). Wallet keys are held as M-of-N shares across council members and, for wallet operations, the operator network — no single party, including HexQuarter, can sign or move funds. We still recommend standard personal operational security: protect your recovery key, keep device passcodes on.
        </p>
      </Section>

      <Section id="changes" title="8. Changes">
        <p>
          We will publish any change to this policy on this page with a new effective date, and — for material changes to how the hosted service processes data — notify through the app. <Fill>[Effective date: to set at publication]</Fill>
        </p>
      </Section>
    </LegalShell>
  );
}

/* ------------------------------------------------------------------ */
/* Terms of service                                                    */
/* ------------------------------------------------------------------ */

export function TermsPage() {
  return (
    <LegalShell
      title="Terms of Service"
      subtitle="The rules for using the hosted BitMoot service — self-custody first: we provide the coordination infrastructure, your council holds the keys, and nobody's server can move your money."
      updated="TERMS OF SERVICE · DRAFT"
    >
      <Section id="scope" title="1. Who provides what">
        <p>
          These terms govern the <b>hosted BitMoot service</b> — the web application, hosted Nostr relays and the hosted round coordinator — provided by <b>HexQuarter EURL</b>, 28 Chemin du Bois Basselin, 88100 Saint-Dié-des-Vosges, France, SIREN 941 692 360 ("HexQuarter", "we"). Contact: <a href="mailto:legal@hexquarter.com">legal@hexquarter.com</a>.
        </p>
        <p>
          The BitMoot protocol and its reference implementation are <b>open source under the GNU GPLv3</b> (<a href="https://github.com/hexquarter/bitmoot" target="_blank" rel="noreferrer">github.com/hexquarter/bitmoot</a>) and can be used entirely outside this service. Nothing in these terms restricts self-hosting or forking; the fee schedule is identical either way because it is computed by your own devices.
        </p>
      </Section>

      <Section id="self-custody" title="2. Self-custody: the core of the deal">
        <ul className="ml-5 list-disc space-y-2">
          <li><b>Your keys are yours.</b> Account keys are generated on your device (passkey-derived or imported by you) and never leave it. Org wallet keys exist only as M-of-N shares distributed across council members and the operator network. HexQuarter never holds a complete wallet key, a seed phrase, or any device capable of signing alone.</li>
          <li><b>We cannot move your funds.</b> Every movement of the org's treasury requires live approval (quorum) from M council members. There is no admin override, no recovery service, no "password reset" for money.</li>
          <li><b>You carry key responsibility.</b> Losing your personal key (passkey or recovery key) without backup means losing access — for you and, if enough members lose theirs, for the org. Keep your recovery key safe. HexQuarter cannot recover it.</li>
          <li><b>Advanced (DKG) wallets.</b> When the org is created in advanced mode, the wallet key is generated jointly by the founding council (distributed key generation) and never exists anywhere in full. This is the recommended configuration; the standard mode exists for instant one-person setups.</li>
        </ul>
      </Section>

      <Section id="fees" title="3. Fees">
        <p>
          Joining, governing, holding and self-hosting are free — there is no subscription and no engagement. The protocol fee applies to <b>outbound payments</b> made through the org wallet: <b>1% on payments under one bitcoin, 0.3% on payments of one bitcoin or more, always capped at 1,000,000 sats</b> per payment (the USDB equivalent applies to USDB transfers). The fee is shown on every proposal before the vote, is paid in bitcoin from the org's own wallet, and is collected by HexQuarter as the operator of the hosted network.
        </p>
        <p>
          The fee schedule may change; changes take effect when published on this page and in the app. You are never charged retroactively: the fee in force for a given payment is the one displayed on the proposal that authorizes it — every payment is priced before it is signed. Network fees (Lightning routing, on-chain miner fees) are separate and paid to the networks, not to us.
        </p>
      </Section>

      <Section id="eligibility" title="4. Who may use the service">
        <ul className="ml-5 list-disc space-y-1.5">
          <li>You are at least 18 years old and legally capable of entering contracts.</li>
          <li>You use the service for a lawful organization (company, association, club, DAO-like structure) whose members you are entitled to represent or invite.</li>
          <li>You do not use the service for money laundering, terrorism financing, sanctions evasion, fraud, or any illegal activity; you comply with the tax and regulatory obligations that apply to your org.</li>
          <li>You are responsible for the members you invite to your org, and for the accuracy of your org's configuration (threshold, member list).</li>
        </ul>
      </Section>

      <Section id="risks" title="5. Digital-asset risks you accept">
        <p>
          Bitcoin and digital-asset rails carry risks that are not ours to remove: <b>price volatility</b> of bitcoin; <b>irreversibility</b> of transactions (a payment sent to a wrong address cannot be recalled by us or anyone); <b>network conditions</b> (congestion, fee spikes, relay or operator outages); and the <b>technical maturity</b> of the Spark network and of threshold cryptography itself. Use the operational cap and the reserve vault design to size your exposure sensibly.
        </p>
        <p>
          HexQuarter provides software and infrastructure, <b>not</b> investment, legal, tax or accounting advice, and does not manage assets on your behalf.
        </p>
      </Section>

      <Section id="availability" title="6. Availability and changes">
        <p>
          The hosted service is provided on a best-effort basis. We aim for high availability but do not guarantee uninterrupted operation: quorum rounds require relays and, where configured, the coordinator to be reachable. Because the protocol is open, your org can operate on its own relays and self-hosted coordination at any time — the hosted service is never a single point of failure <em>for the protocol itself</em>, only for convenience.
        </p>
        <p>
          We may update the service, including changing or discontinuing features, with notice in the app for material changes. Maintenance windows will be communicated when planned.
        </p>
      </Section>

      <Section id="liability" title="7. Liability">
        <p>
          To the maximum extent permitted by law, HexQuarter's total liability arising from the service is capped at the protocol fees your org paid to HexQuarter in the twelve months before the event. We are not liable for indirect losses, lost profits, or losses caused by events outside our reasonable control — including the user-side risks described in section 2 (key loss) and section 5 (digital-asset risks).
        </p>
        <p>
          Nothing in these terms limits liability that cannot be limited by law, including in cases of intent or gross negligence, or the statutory rights of consumers.
        </p>
      </Section>

      <Section id="ip" title="8. Intellectual property">
        <p>
          The BitMoot protocol software is open source under the <b>GNU GPLv3</b> (<a href="https://github.com/hexquarter/bitmoot" target="_blank" rel="noreferrer">github.com/hexquarter/bitmoot</a>); you use it under that license. The "BitMoot" name, logo and site content are the property of HexQuarter EURL. You retain all rights to your org's content and your signed events.
        </p>
      </Section>

      <Section id="termination" title="9. Term, suspension and termination">
        <ul className="ml-5 list-disc space-y-1.5">
          <li>These terms apply while you use the hosted service. You may stop at any time; your org can continue on self-hosted infrastructure.</li>
          <li>We may suspend or restrict the hosted service for an org in case of unlawful use, abuse of the infrastructure, or a serious security threat — with notice as soon as reasonably possible. Suspension of the hosted convenience never blocks your org's access to its funds, which remain self-custodial.</li>
          <li>Org data (signed events) persists on relays under their own policies; deletion follows the process described in the <Link to="/legal/privacy">Privacy Policy</Link>.</li>
        </ul>
      </Section>

      <Section id="law" title="10. Governing law and disputes">
        <p>
          These terms are governed by French law. Disputes fall under the jurisdiction of the French courts — for consumers, the courts of their place of residence as provided by mandatory law, and the European online dispute resolution platform is available at <a href="https://ec.europa.eu/consumers/odr" target="_blank" rel="noreferrer">ec.europa.eu/consumers/odr</a>. We ask you to contact us first: most things are fixable in one conversation.
        </p>
      </Section>

      <Section id="changes-tos" title="11. Changes to these terms">
        <p>
          These terms can be updated at any time — there is no engagement on either side, and the protocol itself is open, so nothing holds you to a version you disagree with. Changes take effect when published on this page; the version in force on the date you used the service governs that use. <Fill>[Effective date: to set at publication]</Fill>
        </p>
      </Section>
    </LegalShell>
  );
}
