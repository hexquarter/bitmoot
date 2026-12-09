/**
 * Hand-authored SVG diagrams for the docs — sequence and architecture
 * drawings styled to the console palette (hairline rules, mono labels,
 * Bitcoin-orange accents). No diagram runtime; every diagram is a plain
 * React component with a fixed viewBox that scales to its container.
 */

const ink = "#A6ABB3";
const inkHi = "#F4F5F6";
const inkLow = "#6E747C";
const rule = "#34383E";
const sats = "#F7931A";
const nostr = "#A78BFA";
const stable = "#34C48C";

/** A labelled actor box at the top/bottom of a sequence diagram. */
function Actor({ x, y, w, label, sub, color = ink }: { x: number; y: number; w: number; label: string; sub?: string; color?: string }) {
  return (
    <g>
      <rect x={x} y={y} width={w} height={sub ? 44 : 30} rx={6} fill="#1A1D21" stroke={rule} />
      <text x={x + w / 2} y={y + 19} textAnchor="middle" fill={color} fontSize={12} fontFamily="JetBrains Mono, monospace">
        {label}
      </text>
      {sub && (
        <text x={x + w / 2} y={y + 34} textAnchor="middle" fill={inkLow} fontSize={10} fontFamily="JetBrains Mono, monospace">
          {sub}
        </text>
      )}
    </g>
  );
}

/** A sequence arrow with a step number and label. */
function Msg({ x1, x2, y, n, label, color = ink, dashed = false }: { x1: number; x2: number; y: number; n: number; label: string; color?: string; dashed?: boolean }) {
  const dir = x2 > x1 ? 1 : -1;
  const head = x2 - dir * 7;
  return (
    <g>
      <line x1={x1} y1={y} x2={head} y2={y} stroke={color} strokeWidth={1.2} strokeDasharray={dashed ? "4 4" : undefined} markerEnd="url(#arrow)" />
      <circle cx={(x1 + x2) / 2 - (label.length * 3.4 + 20)} cy={y} r={8} fill="#0D0E10" stroke={color} strokeWidth={1} />
      <text x={(x1 + x2) / 2 - (label.length * 3.4 + 20)} y={y + 3.5} textAnchor="middle" fill={color} fontSize={9.5} fontFamily="JetBrains Mono, monospace">
        {n}
      </text>
      <text x={(x1 + x2) / 2} y={y - 7} textAnchor="middle" fill={inkHi} fontSize={11} fontFamily="JetBrains Mono, monospace">
        {label}
      </text>
    </g>
  );
}

/** A lifeline with an optional activity bar. */
function Life({ x, y1, y2 }: { x: number; y1: number; y2: number }) {
  return <line x1={x} y1={y1} x2={x} y2={y2} stroke={rule} strokeWidth={1} strokeDasharray="3 5" />;
}

function Defs() {
  return (
    <defs>
      <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
        <path d="M 0 1 L 9 5 L 0 9 z" fill={ink} />
      </marker>
    </defs>
  );
}

function Frame({ vb = "0 0 800 330", title, children }: { vb?: string; title: string; children: React.ReactNode }) {
  return (
    <figure className="my-6 overflow-x-auto rounded-lg border border-rule bg-bg-panel px-4 py-4">
      <svg viewBox={vb} role="img" aria-label={title} className="mx-auto block w-full min-w-[640px] max-w-[860px]">
        <Defs />
        {children}
      </svg>
      <figcaption className="mt-2 text-center font-mono text-[10px] uppercase tracking-[.12em] text-ink-low">{title}</figcaption>
    </figure>
  );
}

/* ------------------------------------------------------------------ */
/* DKG founding ceremony                                               */
/* ------------------------------------------------------------------ */

export function DkgCeremonyDiagram() {
  const y0 = 74;
  return (
    <Frame title="DKG founding ceremony — 3-of-5">
      <Actor x={20} y={16} w={150} label="device A" sub="member 1" />
      <Actor x={250} y={16} w={150} label="device B" sub="member 2" />
      <Actor x={480} y={16} w={150} label="device C" sub="member 3" />
      <Actor x={660} y={16} w={130} label="relays" sub="Nostr" color={nostr} />
      <Life x={95} y1={60} y2={y0 + 210} />
      <Life x={325} y1={60} y2={y0 + 210} />
      <Life x={555} y1={60} y2={y0 + 210} />
      <Life x={725} y1={60} y2={y0 + 210} />

      <Msg x1={95} x2={725} y={y0 + 16} n={1} label="30083 request · op dkg_create" color={nostr} />
      <Msg x1={95} x2={725} y={y0 + 56} n={2} label="30089 contribution: gᵃⁱ, Yᵢ (Feldman)" color={nostr} />
      <Msg x1={325} x2={725} y={y0 + 88} n={2} label="30089 contribution" color={nostr} />
      <Msg x1={555} x2={725} y={y0 + 120} n={2} label="30089 contribution" color={nostr} />
      <Msg x1={725} x2={95} y={y0 + 156} n={3} label="wrapped shares (NIP-44, seals)" color={nostr} dashed />
      <Msg x1={725} x2={325} y={y0 + 156} n={3} label="" color={nostr} dashed />
      <Msg x1={725} x2={555} y={y0 + 156} n={3} label="" color={nostr} dashed />

      <rect x={20} y={y0 + 182} width={770} height={44} rx={6} fill="#131611" stroke={stable} strokeDasharray="4 4" />
      <text x={405} y={y0 + 200} textAnchor="middle" fill={stable} fontSize={11} fontFamily="JetBrains Mono, monospace">
        every device verifies every commitment, confirms its share, then publishes
      </text>
      <text x={405} y={y0 + 216} textAnchor="middle" fill={inkHi} fontSize={11} fontFamily="JetBrains Mono, monospace">
        30082 CouncilConfig — purposes only · NO seed · NO commitments
      </text>
    </Frame>
  );
}

/* ------------------------------------------------------------------ */
/* Threshold ECDSA round                                               */
/* ------------------------------------------------------------------ */

export function ThresholdEcdsaDiagram() {
  const y0 = 74;
  return (
    <Frame title="Threshold ECDSA signing round — partials combine, keys never do">
      <Actor x={20} y={16} w={140} label="member 1" />
      <Actor x={230} y={16} w={140} label="member 2" />
      <Actor x={440} y={16} w={140} label="member 3" />
      <Actor x={640} y={16} w={150} label="coordinator" sub="dumb combiner" color={sats} />
      <Life x={90} y1={60} y2={y0 + 260} />
      <Life x={300} y1={60} y2={y0 + 260} />
      <Life x={510} y1={60} y2={y0 + 260} />
      <Life x={715} y1={60} y2={y0 + 260} />

      <Msg x1={90} x2={715} y={y0 + 14} n={1} label="open round (HTTP): digest, op, quorum" color={sats} />
      <Msg x1={715} x2={90} y={y0 + 46} n={2} label="30083 round request (p-tagged)" color={nostr} />
      <Msg x1={90} x2={715} y={y0 + 78} n={3} label="announce: Rᵢ = rᵢ·G" />
      <Msg x1={300} x2={715} y={y0 + 78} n={3} label="" />
      <Msg x1={90} x2={300} y={y0 + 112} n={4} label="mta1: Paillier masked a·Γ" />
      <Msg x1={300} x2={90} y={y0 + 142} n={5} label="mta2: β re-masked" />
      <Msg x1={90} x2={715} y={y0 + 174} n={6} label="weights: wᵢ = kᵢ·uᵢ − Σβ" />
      <Msg x1={300} x2={715} y={y0 + 174} n={6} label="" />
      <Msg x1={510} x2={715} y={y0 + 174} n={6} label="" />
      <Msg x1={715} x2={90} y={y0 + 206} n={7} label="mta3: c = u·(Σw)⁻¹ (public)" color={nostr} />
      <Msg x1={90} x2={715} y={y0 + 238} n={8} label="partial: σᵢ = c·z + r·kᵢ" color={stable} />
      <Msg x1={300} x2={715} y={y0 + 238} n={8} label="" color={stable} />
      <Msg x1={510} x2={715} y={y0 + 238} n={8} label="" color={stable} />

      <rect x={20} y={y0 + 256} width={770} height={40} rx={6} fill="#131611" stroke={stable} strokeDasharray="4 4" />
      <text x={405} y={y0 + 275} textAnchor="middle" fill={stable} fontSize={11} fontFamily="JetBrains Mono, monospace">
        coordinator sums M partials into σ — the result verifies under the identity key
      </text>
      <text x={405} y={y0 + 290} textAnchor="middle" fill={inkLow} fontSize={10} fontFamily="JetBrains Mono, monospace">
        30088 result · no device, and never the coordinator, holds x
      </text>
    </Frame>
  );
}

/* ------------------------------------------------------------------ */
/* Claim chain (v2 deposit claim through the committee)                */
/* ------------------------------------------------------------------ */

export function ClaimChainDiagram() {
  const y0 = 70;
  return (
    <Frame title="Deposit claim — the operator leaf never leaves the committee">
      <Actor x={20} y={16} w={170} label="spark operator" sub="static deposit domain" />
      <Actor x={280} y={16} w={170} label="claim request" sub="incoming transfer" />
      <Actor x={540} y={16} w={230} label="member devices" sub="purpose-2 shares" />
      <Life x={105} y1={60} y2={y0 + 180} />
      <Life x={365} y1={60} y2={y0 + 180} />
      <Life x={655} y1={60} y2={y0 + 180} />

      <Msg x1={105} x2={365} y={y0 + 14} n={1} label="leaf nonce + proof chain" />
      <Msg x1={365} x2={655} y={y0 + 48} n={2} label="30083 · claim_decrypt round" color={nostr} />
      <Msg x1={655} x2={365} y={y0 + 84} n={3} label="each device: ECDH own share → partial point" color={stable} />
      <Msg x1={365} x2={655} y={y0 + 120} n={4} label="sum partial points (homomorphic)" />
      <Msg x1={655} x2={365} y={y0 + 152} n={5} label="derived leaf secret — to the SDK, in memory" color={sats} dashed />

      <rect x={20} y={y0 + 168} width={750} height={38} rx={6} fill="#131611" stroke={stable} strokeDasharray="4 4" />
      <text x={395} y={y0 + 186} textAnchor="middle" fill={stable} fontSize={11} fontFamily="JetBrains Mono, monospace">
        ECIES over the leaf: every member's partial ECDH combines into the full shared secret
      </text>
      <text x={395} y={y0 + 200} textAnchor="middle" fill={inkLow} fontSize={10} fontFamily="JetBrains Mono, monospace">
        the identity key was never reconstructed — the leaf secret exists once, in RAM, for one claim
      </text>
    </Frame>
  );
}

/* ------------------------------------------------------------------ */
/* Payment flow                                                        */
/* ------------------------------------------------------------------ */

export function PaymentFlowDiagram() {
  const y0 = 70;
  return (
    <Frame title="Outbound payment — proposal, quorum, transfer, capped fee">
      <Actor x={20} y={16} w={150} label="proposer" />
      <Actor x={240} y={16} w={170} label="org members" sub="M-of-N council" />
      <Actor x={480} y={16} w={150} label="committee" sub="threshold rounds" color={sats} />
      <Actor x={690} y={16} w={110} label="spark" sub="operators" color={nostr} />
      <Life x={95} y1={60} y2={y0 + 214} />
      <Life x={325} y1={60} y2={y0 + 214} />
      <Life x={555} y1={60} y2={y0 + 214} />
      <Life x={745} y1={60} y2={y0 + 214} />

      <Msg x1={95} x2={325} y={y0 + 14} n={1} label="37000 proposal: pay X to recipient R" />
      <Msg x1={325} x2={95} y={y0 + 44} n={2} label="30052 votes (encrypted, signed)" color={nostr} />
      <Msg x1={325} x2={555} y={y0 + 76} n={3} label="prepare_transfer quorum round" color={sats} />
      <Msg x1={555} x2={325} y={y0 + 106} n={4} label="re-verified by every device first" />
      <Msg x1={555} x2={745} y={y0 + 138} n={5} label="signed transfer leaves the committee" color={stable} />
      <Msg x1={745} x2={555} y={y0 + 168} n={6} label="lightning / spark / USDB — seconds" />

      <rect x={20} y={y0 + 190} width={780} height={40} rx={6} fill="#131611" stroke={sats} strokeDasharray="4 4" />
      <text x={410} y={y0 + 208} textAnchor="middle" fill={sats} fontSize={11} fontFamily="JetBrains Mono, monospace">
        tiered protocol fee: 1% under 1 BTC, 0.3% above — CAPPED at 1M sats (~500 USDB) per payment
      </text>
      <text x={410} y={y0 + 223} textAnchor="middle" fill={inkLow} fontSize={10} fontFamily="JetBrains Mono, monospace">
        big L1 sweeps stay affordable · the fee is visible on every proposal before any vote
      </text>
    </Frame>
  );
}

/* ------------------------------------------------------------------ */
/* Coordinator round (service view)                                    */
/* ------------------------------------------------------------------ */

export function CoordinatorRoundDiagram() {
  const y0 = 70;
  return (
    <Frame title="Coordinator round — open, watch, combine, publish">
      <Actor x={20} y={16} w={160} label="initiator" sub="wallet / device" />
      <Actor x={270} y={16} w={180} label="coordinator" sub="HTTP :8090" color={sats} />
      <Actor x={540} y={16} w={120} label="relays" sub="Nostr" color={nostr} />
      <Actor x={700} y={16} w={110} label="members" sub="M devices" />
      <Life x={100} y1={60} y2={y0 + 250} />
      <Life x={360} y1={60} y2={y0 + 250} />
      <Life x={600} y1={60} y2={y0 + 250} />
      <Life x={755} y1={60} y2={y0 + 250} />

      <Msg x1={100} x2={360} y={y0 + 14} n={1} label="POST /v1/rounds" color={sats} />
      <Msg x1={360} x2={600} y={y0 + 46} n={2} label="30083 request (p-tagged subset)" color={nostr} />
      <Msg x1={755} x2={600} y={y0 + 80} n={3} label="approve under local policy" />
      <Msg x1={600} x2={360} y={y0 + 114} n={4} label="30084 announce → mta → partial" />
      <Msg x1={360} x2={360} y={y0 + 146} n={5} label="" color={sats} />
      <circle cx={360} cy={y0 + 146} r={13} fill="#131611" stroke={sats} strokeDasharray="3 3" />
      <text x={360} y={y0 + 150} textAnchor="middle" fill={sats} fontSize={9.5} fontFamily="JetBrains Mono, monospace">
        Σσ
      </text>
      <text x={360} y={y0 + 178} textAnchor="middle" fill={inkHi} fontSize={11} fontFamily="JetBrains Mono, monospace">
        combine at quorum
      </text>
      <Msg x1={360} x2={600} y={y0 + 208} n={6} label="30088 result (verified publish)" color={nostr} />
      <Msg x1={600} x2={100} y={y0 + 236} n={7} label="signature — verify under the identity key" color={stable} />

      <rect x={20} y={y0 + 256} width={790} height={38} rx={6} fill="#131611" stroke={sats} strokeDasharray="4 4" />
      <text x={415} y={y0 + 274} textAnchor="middle" fill={sats} fontSize={11} fontFamily="JetBrains Mono, monospace">
        rotation: an unanswered subset is replaced (new wire round id) — progress never depends on one device
      </text>
      <text x={415} y={y0 + 289} textAnchor="middle" fill={inkLow} fontSize={10} fontFamily="JetBrains Mono, monospace">
        the coordinator validates every result before adopting a foreign combiner's work
      </text>
    </Frame>
  );
}

/* ------------------------------------------------------------------ */
/* Architecture (four layers)                                          */
/* ------------------------------------------------------------------ */

export function ArchitectureDiagram() {
  return (
    <Frame title="BitMoot stack — governance in the open, custody in thresholds">
      <g fontFamily="JetBrains Mono, monospace">
        {[
          { y: 14, label: "GOVERNANCE", desc: "proposals · encrypted votes · org feed", kind: "37000 · 30052 · 30078", color: nostr },
          { y: 74, label: "IDENTITY", desc: "passkey-derived Nostr keys · signed events", kind: "NIP-01 · NIP-44", color: ink },
          { y: 134, label: "COUNCIL WALLET", desc: "M-of-N thresholds · lightning · spark · USDB", kind: "30083 · 30084 · 30088", color: sats },
          { y: 194, label: "RESERVE VAULT", desc: "taproot multisig · L1 sweeps · capped fees", kind: "30080 · 30081", color: stable },
        ].map((layer) => (
          <g key={layer.label}>
            <rect x={16} y={layer.y} width={768} height={48} rx={6} fill="#121417" stroke={rule} />
            <rect x={16} y={layer.y} width={3} height={48} rx={1.5} fill={layer.color} />
            <text x={34} y={layer.y + 20} fill={inkHi} fontSize={12} fontWeight={600}>
              {layer.label}
            </text>
            <text x={34} y={layer.y + 37} fill={inkLow} fontSize={10.5}>
              {layer.desc}
            </text>
            <text x={768} y={layer.y + 29} textAnchor="end" fill={layer.color} fontSize={10}>
              {layer.kind}
            </text>
          </g>
        ))}
        <text x={400} y={262} textAnchor="middle" fill={inkLow} fontSize={10.5}>
          every layer is open protocol — self-host the relays, the coordinator and the spark operators
        </text>
      </g>
    </Frame>
  );
}
