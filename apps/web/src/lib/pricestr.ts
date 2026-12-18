import { useEffect, useState } from "react";
import { SimplePool, verifyEvent } from "nostr-tools";
import type { Event as NostrEvent } from "nostr-tools";
import { relays } from "./nostr.ts";

/** The PriceStr feed (hexquarter/pricestr): a median-aggregated BTC/USD
 *  price, median-signed and published as a Nostr event. No API key, no
 *  backend — the price arrives over the same relays the org already uses. */
const KIND = 30078;
const TAG = "pricestr";
const PRICE_RELAYS = [
  "wss://relay.pricestr.xyz",
  "wss://nos.lol",
  "wss://relay.damus.io",
  "wss://relay.primal.net",
];
/** How long a price stays trusted before we stop quoting it. The feed
 *  publishes every ~10s; anything older than 5 minutes is stale enough to
 *  hide rather than misprice a treasury balance. */
const MAX_AGE_MS = 5 * 60 * 1000;

interface PricestrContent {
  median: number;
  sources?: Record<string, number>;
}

let subscription: { stop(): void } | null = null;
const listeners = new Set<(price: BtcUsd) => void>();

export interface BtcUsd {
  /** USD per BTC. */
  usdPerBtc: number;
  /** Event timestamp (seconds), not reception time. */
  at: number;
  /** Exchange sources behind the median. */
  sources: number;
}

let latest: BtcUsd | null = null;

function handleEvent(event: NostrEvent) {
  if (!verifyEvent(event)) return;
  // Only ever newer: relays replay old events on (re)subscribe.
  if (latest && event.created_at <= latest.at) return;
  let parsed: PricestrContent;
  try {
    parsed = JSON.parse(event.content) as PricestrContent;
  } catch {
    return; // malformed content
  }
  const median = Number(parsed.median);
  if (!Number.isFinite(median) || median <= 0) return;
  latest = {
    usdPerBtc: median,
    at: event.created_at,
    sources: parsed.sources ? Object.keys(parsed.sources).length : 0,
  };
  for (const fn of listeners) fn(latest);
}

/** One shared relay subscription for the whole app. Falls back to the app's
 *  own relays only if the dedicated price relays are all unreachable — the
 *  events are mirror-published broadly. */
function ensureSubscription() {
  if (subscription) return;
  const pool = new SimplePool();
  let open = true;
  pool.subscribeMany(
    [...PRICE_RELAYS, ...relays()],
    { kinds: [KIND], "#t": [TAG], limit: 1 },
    {
      onevent: handleEvent,
      onclose() {
        // Relays dropped — allow a future caller to re-subscribe.
        if (open) {
          open = false;
          subscription = null;
        }
      },
    },
  );
  subscription = {
    stop() {
      open = false;
      pool.close(PRICE_RELAYS);
    },
  };
}

/** BTC/USD from the signed PriceStr Nostr feed, or null until the first
 *  verified event arrives (and after it goes stale — never show a wrong
 *  price just to fill the slot). */
export function useBtcUsd(): BtcUsd | null {
  // Lazy initializer, not an effect setState: a price that arrived before
  // this component mounts is readable straight from module state.
  const [price, setPrice] = useState<BtcUsd | null>(() =>
    latest && Date.now() - latest.at * 1000 <= MAX_AGE_MS ? latest : null,
  );

  useEffect(() => {
    if (!subscription) ensureSubscription();
    const update = (p: BtcUsd) => setPrice(p);
    listeners.add(update);
    // Drop a stale price from display.
    const tick = setInterval(() => {
      setPrice((current) => {
        if (current && Date.now() - current.at * 1000 > MAX_AGE_MS) return null;
        return current;
      });
    }, 30_000);
    return () => {
      listeners.delete(update);
      clearInterval(tick);
    };
  }, []);

  return price;
}

/** Format sats as a USD approximation given a price, or null without one. */
export function satsToUsd(sats: bigint | number, price: BtcUsd | null): string | null {
  if (!price) return null;
  const usd = (Number(sats) / 1e8) * price.usdPerBtc;
  return usd.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}
