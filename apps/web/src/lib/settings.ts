import { useSyncExternalStore } from "react";

/**
 * App-wide settings (network, relay list, active org).
 * Persisted in localStorage, exposed as a tiny external store so React
 * components can subscribe with `useSettings()`.
 */

export type SparkNetwork = "MAINNET" | "REGTEST";

export interface Settings {
  network: SparkNetwork;
  relays: string[];
  /** Blossom media servers (BUD-01/02) used for image/video uploads. */
  blossomServers?: string[];
  /** npub (bech32) of the organization workspace the app is pointed at. */
  activeOrgNpub?: string;
  /** Optional esplora-compatible API base for on-chain vault ops. */
  explorerApiBase?: string;
  /** Show raw Nostr events, signatures, and PSBT data in governance views. */
  advancedMode?: boolean;
}

const KEY = "bitmoot.settings.v1";

/**
 * Hosted relay first — it accepts the application-specific kinds and is the
 * durable home for org history. Public relays are backups only: most reject
 * or prune custom kinds, so they serve standard-kinded data (profiles,
 * encrypted payload envelopes) rather than the org record.
 */
export const DEFAULT_RELAYS = [
  "wss://relay.bitmoot.xyz",
  "wss://relay.damus.io",
  "wss://nos.lol",
];

/** The pre-hosted-relay defaults; clients still on this exact list are
 *  migrated up (their choice predates relay.bitmoot.xyz existing). */
const V1_DEFAULT_RELAYS = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://relay.snort.social",
];

export const DEFAULT_BLOSSOM_SERVERS = ["https://blossom.primal.net", "https://blossom.nostr.build"];

const DEFAULTS: Settings = {
  network: "MAINNET",
  relays: [...DEFAULT_RELAYS],
  blossomServers: [...DEFAULT_BLOSSOM_SERVERS],
};

function load(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULTS };
    const parsed = JSON.parse(raw) as Partial<Settings>;
    // A saved list identical to the old public-only defaults predates the
    // hosted relay — migrate it wholesale. Any custom list is respected.
    const savedRelays =
      Array.isArray(parsed.relays) && parsed.relays.length
        ? JSON.stringify(parsed.relays) === JSON.stringify(V1_DEFAULT_RELAYS)
          ? [...DEFAULT_RELAYS]
          : parsed.relays.filter((r) => typeof r === "string")
        : [...DEFAULT_RELAYS];
    const settings: Settings = {
      network: parsed.network === "REGTEST" ? "REGTEST" : "MAINNET",
      relays: savedRelays,
      blossomServers: Array.isArray(parsed.blossomServers)
        ? parsed.blossomServers.filter((r) => typeof r === "string" && r.length)
        : [...DEFAULT_BLOSSOM_SERVERS],
      activeOrgNpub: typeof parsed.activeOrgNpub === "string" ? parsed.activeOrgNpub : undefined,
      explorerApiBase:
        typeof parsed.explorerApiBase === "string" ? parsed.explorerApiBase : undefined,
      advancedMode: parsed.advancedMode === true,
    };
    return settings;
  } catch {
    return { ...DEFAULTS };
  }
}

let state: Settings = load();
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export function getSettings(): Settings {
  return state;
}

export function setSettings(patch: Partial<Settings>) {
  state = { ...state, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    /* storage unavailable */
  }
  emit();
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useSettings(): Settings {
  return useSyncExternalStore(subscribe, getSettings, getSettings);
}

/** Subscribe to settings changes outside of React. */
export function subscribeSettings(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Bitcoin L1 network for vault/explorer operations. */
export function bitcoinNetwork(s: Settings = state): "mainnet" | "testnet" | "regtest" {
  return s.network === "REGTEST" ? "regtest" : "mainnet";
}
