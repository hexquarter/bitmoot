import { useEffect, useMemo, useRef, useState } from "react";
import { Link, NavLink, useNavigate } from "react-router-dom";
import { DOC_PAGES, searchDocs, type SearchHit } from "../../docs/content";

/**
 * Shared chrome for the docs area: sticky header, grouped page sidebar,
 * and a ⌘K search dialog over the client-side index (built from the docs
 * corpus itself — no server, no runtime markdown).
 */

const label = "font-mono text-xs uppercase tracking-[.12em]";

function useSearchOpen() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
      }
      if (e.key === "/" && !open && !(e.target as HTMLElement)?.closest("input,textarea")) {
        e.preventDefault();
        setOpen(true);
      }
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  return [open, setOpen] as const;
}

function SearchDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const hits = useMemo(() => searchDocs(query), [query]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setSelected(0);
      setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);
  useEffect(() => setSelected(0), [query]);

  if (!open) return null;
  const go = (hit: SearchHit) => {
    onClose();
    navigate(`/docs/${hit.slug}#${hit.sectionId}`);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 px-4 pt-[14vh] backdrop-blur-sm" onClick={onClose}>
      <div
        className="w-full max-w-[560px] overflow-hidden rounded-xl border border-rule-strong bg-bg-void shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Search the docs"
      >
        <div className="flex items-center gap-3 border-b border-rule px-4">
          <span className="font-mono text-[13px] text-ink-low">⌕</span>
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") { e.preventDefault(); setSelected((s) => Math.min(s + 1, hits.length - 1)); }
              if (e.key === "ArrowUp") { e.preventDefault(); setSelected((s) => Math.max(s - 1, 0)); }
              if (e.key === "Enter" && hits[selected]) go(hits[selected]);
            }}
            placeholder="Search the docs…"
            className="h-12 w-full bg-transparent font-mono text-[14px] text-ink-hi outline-none placeholder:text-ink-low"
          />
          <kbd className="border border-rule px-1.5 py-0.5 font-mono text-[10px] text-ink-low">ESC</kbd>
        </div>
        <ul className="max-h-[46vh] overflow-y-auto py-2">
          {query.trim().length >= 2 && hits.length === 0 && (
            <li className="px-4 py-6 text-center text-[13.5px] text-ink-low">Nothing matches "{query}".</li>
          )}
          {hits.map((hit, i) => (
            <li key={`${hit.slug}#${hit.sectionId}`}>
              <button
                onClick={() => go(hit)}
                onMouseEnter={() => setSelected(i)}
                className={`block w-full px-4 py-2.5 text-left ${i === selected ? "bg-bg-inset" : ""}`}
              >
                <span className="flex items-baseline gap-2">
                  <span className={`font-mono text-[10px] uppercase tracking-[.1em] ${i === selected ? "text-sats" : "text-ink-low"}`}>
                    {hit.pageTitle}
                  </span>
                  <span className="text-[13.5px] text-ink-hi">{hit.heading}</span>
                </span>
                <span className="mt-0.5 block truncate text-[12.5px] text-ink-low">{hit.snippet}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className="flex items-center justify-between border-t border-rule px-4 py-2">
          <span className={`${label} text-ink-low`}>{hits.length} RESULT{hits.length === 1 ? "" : "S"}</span>
          <span className={`${label} text-ink-low`}>↑↓ NAVIGATE · ⏎ OPEN</span>
        </div>
      </div>
    </div>
  );
}

export function DocsLayout({ children }: { children: React.ReactNode }) {
  const [searchOpen, setSearchOpen] = useSearchOpen();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const groups = useMemo(() => {
    const map = new Map<string, typeof DOC_PAGES>();
    for (const page of DOC_PAGES) {
      const list = map.get(page.group) ?? [];
      list.push(page);
      map.set(page.group, list);
    }
    return [...map.entries()];
  }, []);

  const navContent = (
    <>
      {groups.map(([group, pages]) => (
        <div key={group} className="mb-6">
          <p className={`mb-2 ${label} text-ink-low`}>{group}</p>
          <ul className="space-y-[3px]">
            {pages.map((page) => (
              <li key={page.slug}>
                <NavLink
                  to={`/docs/${page.slug}`}
                  onClick={() => setMobileNavOpen(false)}
                  className={({ isActive }) =>
                    `flex gap-2.5 rounded px-2 py-1 text-[13.5px] transition-colors ${
                      isActive ? "bg-bg-inset text-sats" : "text-ink-mid hover:text-ink-hi"
                    }`
                  }
                >
                  <span className="font-mono text-[11px] leading-[1.8] text-ink-low">{page.n}</span>
                  {page.title}
                </NavLink>
              </li>
            ))}
          </ul>
        </div>
      ))}
      <div className="mt-8 border-t border-rule pt-4">
        <p className={`${label} text-ink-low`}>HOSTED BY DEFAULT</p>
        <p className="mt-2 text-[12.5px] leading-[1.6] text-ink-low">
          The hosted path gets you live in one sitting — or run the relay, coordinator and operators yourself. Regtest-proven.
        </p>
      </div>
    </>
  );

  return (
    <main className="min-h-screen bg-bg-void font-display text-[16px] leading-[1.65] text-ink-hi">
      <header className="sticky top-0 z-20 flex h-[68px] items-center justify-between border-b border-rule bg-bg-void/95 px-[clamp(20px,5vw,72px)] backdrop-blur">
        <div className="flex items-center gap-3">
          {/* Mobile: collapse the page sidebar behind a disclosure button. */}
          <button
            className="flex h-10 w-10 items-center justify-center border border-rule text-ink-mid hover:text-ink-hi max-[900px]:flex hidden"
            aria-expanded={mobileNavOpen}
            aria-label="Toggle documentation menu"
            onClick={() => setMobileNavOpen((v) => !v)}
          >
            <span className="font-mono text-[17px] leading-none">{mobileNavOpen ? "×" : "≡"}</span>
          </button>
          <Link className="font-mono text-[15px] font-semibold tracking-[.14em]" to="/" aria-label="BitMoot home">
            BIT<span className="font-light">MOOT</span>
            <b className="font-medium text-sats">.</b>
            <span className="ml-3 hidden font-mono text-[10px] uppercase tracking-[.14em] text-ink-low sm:inline">PROTOCOL DOCS</span>
          </Link>
        </div>
        <div className="flex items-center gap-5">
          <button
            onClick={() => setSearchOpen(true)}
            className="flex items-center gap-2 rounded-md border border-rule px-3 py-1.5 font-mono text-[12px] text-ink-low transition-colors hover:border-rule-strong hover:text-ink-mid"
            aria-label="Search docs (Command K)"
          >
            <span>⌕ Search</span>
            <kbd className="hidden border border-rule px-1 text-[10px] sm:inline">⌘K</kbd>
          </button>
          <Link className={`${label} border-l border-rule-strong pl-5 text-ink-mid hover:text-ink-hi max-[640px]:hidden`} to="/">
            ← BACK
          </Link>
        </div>
      </header>

      {/* Mobile drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-30 max-[900px]:block hidden" onClick={() => setMobileNavOpen(false)}>
          <div className="absolute inset-0 bg-black/50" />
          <nav
            aria-label="Documentation"
            className="absolute inset-y-0 left-0 w-[280px] max-w-[85vw] overflow-y-auto border-r border-rule bg-bg-void px-4 py-5"
            onClick={(e) => e.stopPropagation()}
          >
            {navContent}
          </nav>
        </div>
      )}

      <div className="mx-auto grid max-w-[1240px] grid-cols-[250px_minmax(0,1fr)] gap-[clamp(28px,5vw,64px)] px-[clamp(20px,4vw,48px)] py-[clamp(32px,4vw,56px)] max-[900px]:grid-cols-1">
        <nav aria-label="Documentation" className="sticky top-[92px] max-h-[calc(100vh-110px)] self-start overflow-y-auto max-[900px]:hidden">
          {navContent}
        </nav>

        <div className="min-w-0">{children}</div>
      </div>

      <SearchDialog open={searchOpen} onClose={() => setSearchOpen(false)} />
    </main>
  );
}
