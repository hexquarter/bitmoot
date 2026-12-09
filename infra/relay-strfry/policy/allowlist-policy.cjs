#!/usr/bin/env node
/**
 * strfry writePolicy plugin — the relay's write boundary.
 *
 * Protocol (strfry docs/plugins.md): line-based JSON on stdin/stdout.
 * Input per line: { type: "new", event, receivedAt, sourceType,
 * sourceInfo, authed? } — `authed` is the NIP-42 authenticated pubkey.
 * Output per line: { id, action: "accept"|"reject"|"shadowReject", msg? }.
 *
 * Signature verification happens INSIDE strfry (ingester threads) before
 * this runs. Here we enforce:
 *
 *   1. NIP-42 AUTH FOR WRITES — an event is only accepted when the
 *      connection completed auth AND the authenticated key equals the
 *      event's author. Anonymous or identity-mismatched writes: rejected.
 *   2. KIND ALLOWLIST — application kinds only (plus NIP-01 profiles and
 *      housekeeping). This relay is not a general-purpose relay.
 *   3. SIZE GUARD — an explicit cap on the wire payload.
 *   4. PER-KEY VOLUME BOUNDS — a sliding window in a small state file.
 *
 * Kinds reference: docs/runbooks.md §9 and apps/web/src/lib/nostr.ts.
 */

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const ALLOWED_KINDS = new Set([
  // Governance + identity
  30078, 30082, 37000, 30052, 9703, 9705,
  // Council wallet + rounds
  30079, 30080, 30081, 30083, 30084, 30085, 30086, 30087, 30088, 30089,
  // Profiles (NIP-01) so member names render in the app
  0,
  // Housekeeping (NIP-09 deletes, NIP-42 auth events)
  5, 22242,
]);

const MAX_EVENT_BYTES = 64 * 1024;
const WINDOW_MS = 60_000;
const MAX_EVENTS_PER_KEY_PER_WINDOW = 240; // round bursts stay far below this
const STATE_PATH = process.env.POLICY_STATE_PATH || path.join(__dirname, "policy-state.json");

const state = (() => {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    return { keys: {} };
  }
})();

function persistState() {
  try {
    fs.writeFileSync(STATE_PATH + ".tmp", JSON.stringify(state));
    fs.renameSync(STATE_PATH + ".tmp", STATE_PATH);
  } catch {
    /* volume bounds are best-effort; the allowlist + auth are the hard rules */
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on("line", (line) => {
  if (process.env.POLICY_DEBUG) fs.appendFileSync(STATE_PATH + ".debug", line + "\n");
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return; // strfry logs unparseable plugin output; nothing to answer
  }
  const respond = (action, msg) => {
    const res = { id: req.event && req.event.id, action };
    if (msg) res.msg = msg;
    console.log(JSON.stringify(res));
  };

  if (req.type !== "new" || !req.event) return respond("reject", "plugin: unexpected request");
  const event = req.event;

  // 1. AUTHENTICATED WRITES ONLY. strfry's NIP-70 gate runs in the ingester
  //    BEFORE this plugin for events carrying the ["-", ""] tag: it
  //    challenges unauthed connections and requires authed == author. So
  //    reaching this plugin with `authed` set proves an authenticated
  //    author; anything else is refused.
  // The auth event itself (kind 22242) must pass — it IS the auth.
  if (event.kind !== 22242 && !req.authed) {
    return respond("reject", "auth-required: authenticate to publish");
  }
  if (!Array.isArray(event.tags) || !event.tags.some((t) => t[0] === "-")) {
    return respond("reject", "protected events only: events must carry the NIP-70 marker");
  }

  // 2. Kind allowlist — the hard rule.
  if (!ALLOWED_KINDS.has(event.kind)) {
    return respond("reject", `kind ${event.kind} not allowed on this relay`);
  }

  // 3. Size guard (strfry's own maxEventSize also applies).
  const bytes = Buffer.byteLength(JSON.stringify(event), "utf8");
  if (bytes > MAX_EVENT_BYTES) return respond("reject", `event too large (${bytes} bytes)`);

  // 4. Per-key sliding window (rate bounding for authenticated keys).
  const now = Date.now();
  state.keys = state.keys || {};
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
  persistState();
  if (entry.count > MAX_EVENTS_PER_KEY_PER_WINDOW) {
    return respond("reject", "rate limit");
  }

  respond("accept");
});
