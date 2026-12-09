#!/usr/bin/env node
/**
 * strfry writePolicy plugin — the relay's write boundary.
 *
 * strfry invokes this program per EVENT and reads one line from stdout:
 *   "accept"              → store the event
 *   "reject:<reason>"     → drop the event
 * Signature verification happens INSIDE strfry (ingester threads) before
 * this runs — here we enforce what strfry doesn't:
 *
 *   1. KIND ALLOWLIST — application kinds only. This relay is not a
 *      general-purpose Nostr relay; anything outside the protocol's kinds
 *      is rejected, so the storage can never fill with foreign content.
 *   2. SIZE GUARD — a second, explicit cap on the wire payload.
 *   3. PER-KEY VOLUME BOUNDS — a sliding window per author pubkey, kept in
 *      a small state file (strfry may spawn one plugin process per event,
 *      so state must survive between invocations).
 *
 * Protocol kinds reference: docs/runbooks.md §9 and src/lib/nostr.ts.
 */

const fs = require("node:fs");
const path = require("node:path");

/** Application kinds + housekeeping (NIP-09 deletes, NIP-42 auth). */
const ALLOWED_KINDS = new Set([
  // Governance + identity
  30078, 30082, 37000, 30052, 9703, 9705,
  // Council wallet + rounds
  30079, 30080, 30081, 30083, 30084, 30085, 30086, 30087, 30088, 30089,
  // Profiles (NIP-01) so member names render in the app
  0,
  // Housekeeping
  5, 22242,
]);

const MAX_EVENT_BYTES = 64 * 1024;
const WINDOW_MS = 60_000;
const MAX_EVENTS_PER_KEY_PER_WINDOW = 240; // round bursts stay far below this
const STATE_PATH = process.env.POLICY_STATE_PATH || path.join(__dirname, "policy-state.json");

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    return { keys: {} };
  }
}

function saveState(state) {
  // Atomic-ish write; a lost state file only resets the rate window.
  try {
    fs.writeFileSync(STATE_PATH + ".tmp", JSON.stringify(state));
    fs.renameSync(STATE_PATH + ".tmp", STATE_PATH);
  } catch {
    /* volume bounds are best-effort; the allowlist is the hard rule */
  }
}

function main() {
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  process.stdin.on("end", () => {
    let message;
    try {
      message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return reject("unparseable plugin input");
    }
    const event = message.event;
    if (!event || typeof event.kind !== "number" || !event.pubkey) return reject("no event");

    // 1. Kind allowlist — the hard rule.
    if (!ALLOWED_KINDS.has(event.kind)) {
      return reject(`kind ${event.kind} not allowed on this relay`);
    }

    // 2. Size guard (strfry's own maxEventSize also applies).
    const bytes = Buffer.byteLength(JSON.stringify(event), "utf8");
    if (bytes > MAX_EVENT_BYTES) return reject(`event too large (${bytes} bytes)`);

    // 3. Per-key sliding window.
    const now = Date.now();
    const state = loadState();
    state.keys = state.keys || {};
    // Prune stale entries every ~64 writes to keep the file small.
    if ((event.created_at & 63) === 0) {
      for (const [key, entry] of Object.entries(state.keys)) {
        if (now - entry.windowStart > WINDOW_MS) delete state.keys[key];
      }
    }
    const entry = state.keys[event.pubkey] || { windowStart: now, count: 0 };
    if (now - entry.windowStart > WINDOW_MS) {
      entry.windowStart = now;
      entry.count = 0;
    }
    entry.count += 1;
    state.keys[event.pubkey] = entry;
    saveState(state);
    if (entry.count > MAX_EVENTS_PER_KEY_PER_WINDOW) {
      return reject("rate limit");
    }

    process.stdout.write("accept\n");
  });
}

function reject(reason) {
  process.stdout.write(`reject:${reason}\n`);
  process.exit(0);
}

main();
