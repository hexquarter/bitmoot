import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { DOC_PAGES, docBySlug } from "../../docs/content";
import { DocsLayout } from "./DocsLayout";

/** /docs/:slug — one doc page: scrollspy sections, prev/next pager. */
export function DocArticle() {
  const { slug } = useParams();
  const page = docBySlug(slug);
  const [active, setActive] = useState(page?.sections[0]?.id ?? "");

  useEffect(() => {
    if (!page) return;
    setActive(page.sections[0].id);
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (visible) setActive(visible.target.id);
      },
      { rootMargin: "-96px 0px -55% 0px" },
    );
    for (const section of page.sections) {
      const el = document.getElementById(section.id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [page]);

  if (!page) {
    return (
      <DocsLayout>
        <article className="min-w-0">
          <h1 className="mb-4 font-medium tracking-tight text-[2rem]">No such page.</h1>
          <p className="text-ink-mid">
            <Link className="text-sats hover:underline" to="/docs">Back to the docs index</Link>.
          </p>
        </article>
      </DocsLayout>
    );
  }

  const position = DOC_PAGES.findIndex((p) => p.slug === page.slug);
  const prev = position > 0 ? DOC_PAGES[position - 1] : undefined;
  const next = position < DOC_PAGES.length - 1 ? DOC_PAGES[position + 1] : undefined;

  return (
    <DocsLayout>
      <article className="min-w-0">
        <p className="mb-4 flex items-center gap-2 font-mono text-xs uppercase tracking-[.12em] text-sats">
          <Link to="/docs" className="text-ink-low hover:text-ink-mid">DOCS</Link>
          <span className="text-ink-low">/</span>
          <i className="inline-block h-1.5 w-1.5 rounded-full bg-sats" />
          {page.group}
        </p>
        <h1 className="max-w-[720px] font-medium tracking-tight text-[clamp(1.9rem,3.4vw,2.8rem)]">{page.title}</h1>
        <p className="mb-12 mt-4 max-w-[680px] text-[17px] leading-[1.6] text-ink-mid">{page.lede}</p>

        {/* on this page */}
        {page.sections.length > 1 && (
          <nav aria-label="On this page" className="mb-12 rounded-lg border border-rule bg-bg-panel px-5 py-4">
            <p className="mb-2 font-mono text-[10px] uppercase tracking-[.12em] text-ink-low">ON THIS PAGE</p>
            <ul className="space-y-1">
              {page.sections.map((section) => (
                <li key={section.id}>
                  <a
                    href={`#${section.id}`}
                    className={`text-[13.5px] transition-colors ${
                      active === section.id ? "text-sats" : "text-ink-mid hover:text-ink-hi"
                    }`}
                  >
                    {section.title}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        )}

        <div className="space-y-[64px]">
          {page.sections.map((section) => (
            <section key={section.id} id={section.id} className="scroll-mt-[92px]">
              <h2 className="mb-4 text-[clamp(1.4rem,2.4vw,1.9rem)] font-medium tracking-tight text-ink-hi">{section.title}</h2>
              <div className="max-w-[780px] space-y-4 text-[15.5px] text-ink-mid [&_a]:text-sats [&_a]:hover:underline [&_b]:font-medium [&_b]:text-ink-hi [&_code]:rounded [&_code]:border [&_code]:border-rule [&_code]:bg-bg-panel [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[13px] [&_code]:text-ink-hi [&_em]:text-ink-hi [&_li::marker]:text-sats">
                {section.body}
              </div>
            </section>
          ))}
        </div>

        {/* prev / next */}
        <footer className="mt-16 grid gap-3 border-t border-rule pt-8 sm:grid-cols-2">
          <div className="flex flex-wrap gap-x-6 gap-y-2">
            <Link className={`${"font-mono text-xs uppercase tracking-[.12em]"} text-ink-low hover:text-ink-hi`} to="/legal">Legal notice</Link>
            <Link className="font-mono text-xs uppercase tracking-[.12em] text-ink-low hover:text-ink-hi" to="/legal/privacy">Privacy</Link>
            <Link className="font-mono text-xs uppercase tracking-[.12em] text-ink-low hover:text-ink-hi" to="/legal/terms">Terms</Link>
          </div>
          {prev ? (
            <Link to={`/docs/${prev.slug}`} className="group rounded-lg border border-rule p-4 transition-colors hover:border-rule-strong">
              <p className="mb-1 font-mono text-[10px] uppercase tracking-[.12em] text-ink-low">← PREVIOUS</p>
              <p className="text-[14.5px] text-ink-hi">{prev.title}</p>
            </Link>
          ) : <span />}
          {next && (
            <Link to={`/docs/${next.slug}`} className="group rounded-lg border border-rule p-4 text-right transition-colors hover:border-rule-strong">
              <p className="mb-1 font-mono text-[10px] uppercase tracking-[.12em] text-ink-low">NEXT →</p>
              <p className="text-[14.5px] text-ink-hi">{next.title}</p>
            </Link>
          )}
        </footer>
      </article>
    </DocsLayout>
  );
}
