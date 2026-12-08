import { Link } from "react-router-dom";
import { DOC_PAGES } from "../../docs/content";
import { DocsLayout } from "./DocsLayout";

/** /docs — the landing page: every doc, grouped, with a search hint. */
export function DocsHome() {
  return (
    <DocsLayout>
      <article className="min-w-0">
        <p className="mb-4 font-mono text-xs uppercase tracking-[.12em] text-sats">
          <i className="mr-2 inline-block h-1.5 w-1.5 rounded-full bg-sats" /> PROTOCOL DOCS
        </p>
        <h1 className="max-w-[720px] font-medium tracking-tight text-[clamp(2rem,4vw,3.2rem)]">
          How BitMoot works,<br />end to end.
        </h1>
        <p className="mb-12 mt-5 max-w-[660px] text-ink-mid">
          Identity, governance, the M-of-N council wallet, the cryptography
          behind them, and every event that makes an org run. Search with{" "}
          <kbd className="border border-rule px-1.5 py-0.5 font-mono text-[10px] text-ink-mid">⌘K</kbd>.
        </p>

        <div className="grid gap-4 sm:grid-cols-2">
          {DOC_PAGES.map((page) => (
            <Link
              key={page.slug}
              to={`/docs/${page.slug}`}
              className="group rounded-lg border border-rule bg-bg-panel p-5 transition-colors hover:border-rule-strong"
            >
              <p className="mb-2 flex items-baseline justify-between font-mono text-[10px] uppercase tracking-[.12em] text-ink-low">
                {page.group}
                <span className="text-sats opacity-0 transition-opacity group-hover:opacity-100">READ →</span>
              </p>
              <p className="mb-1.5 flex items-baseline gap-2.5 text-[17px] font-medium text-ink-hi">
                <span className="font-mono text-[11px] text-ink-low">{page.n}</span>
                {page.title}
              </p>
              <p className="text-[13.5px] leading-[1.6] text-ink-mid">{page.lede}</p>
            </Link>
          ))}
        </div>
      </article>
    </DocsLayout>
  );
}
