/**
 * A minimal Nostr relay for local development and tests — part of the
 * monorepo's runnable stack.
 *
 * Implements the NIP-01 core (EVENT publish + REQ subscription + CLOSE),
 * EOSE, and in-memory storage with proper filter matching (kinds, ids,
 * authors, #p/#e/#d tags, since/until/limit). Logs EVERY frame in and out
 * (trace mode: RELAY_TRACE=1) — built so wire-format debugging is visible.
 *
 * Run:  npx tsx scripts/dev-relay.ts          (default ws://0.0.0.0:7790)
 * Env:  RELAY_PORT (7790), RELAY_TRACE=1 (frame log)
 */

import { createServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";

const PORT = Number(process.env.RELAY_PORT ?? 7790);

interface StoredEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

const events = new Map<string, StoredEvent>();
/** Keyed by a per-connection composite id: clients reuse sub ids ("sub:1").
 *  The clientSubId is what the relay MUST echo — the client's own openSubs
 *  map knows only the id it sent. */
const subscriptions = new Map<string, { ws: WebSocket; filters: Filter[]; clientSubId: string }>();

interface Filter {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  "#e"?: string[];
  "#p"?: string[];
  "#d"?: string[];
  since?: number;
  until?: number;
  limit?: number;
}

function matches(event: StoredEvent, filter: Filter): boolean {
  if (filter.ids?.length && !filter.ids.some((p) => event.id.startsWith(p))) return false;
  if (filter.authors?.length && !filter.authors.some((a) => event.pubkey.startsWith(a))) return false;
  if (filter.kinds?.length && !filter.kinds.includes(event.kind)) return false;
  for (const [key, values] of Object.entries(filter)) {
    if (!key.startsWith("#") || !Array.isArray(values) || !values.length) continue;
    const tagName = key.slice(1);
    const eventValues = event.tags.filter((t) => t[0] === tagName).map((t) => t[1]);
    if (!values.some((v) => eventValues.includes(v))) return false;
  }
  if (filter.since !== undefined && event.created_at < filter.since) return false;
  if (filter.until !== undefined && event.created_at > filter.until) return false;
  return true;
}

function select(filters: Filter[]): StoredEvent[] {
  const matched: StoredEvent[] = [];
  for (const event of events.values()) {
    if (filters.some((f) => matches(event, f))) matched.push(event);
  }
  matched.sort((a, b) => b.created_at - a.created_at);
  const limit = Math.max(...filters.map((f) => f.limit ?? 500));
  return matched.slice(0, limit === Number.POSITIVE_INFINITY ? matched.length : limit);
}

function send(ws: WebSocket, message: unknown[]): void {
  const frame = JSON.stringify(message);
  if (process.env.RELAY_TRACE) console.log(`[relay →] ${frame.slice(0, 140)}`);
  ws.send(frame);
}

function handleClient(ws: WebSocket): void {
  const clientNonce = Math.random().toString(36).slice(2);
  const clientSubs = new Set<string>();
  ws.on("message", (data: Buffer, isBinary: boolean) => {
    const frame = data.toString("utf8");
    if (process.env.RELAY_TRACE) console.log(`[relay ${new Date().toISOString().slice(11, 23)} c=${clientNonce.slice(0, 6)} ←] ${frame.slice(0, 140)}`);
    let command: unknown[];
    try {
      command = JSON.parse(frame);
      if (!Array.isArray(command) || typeof command[0] !== "string") throw new Error("not an array command");
    } catch {
      console.log(`[relay] UNPARSEABLE (${isBinary ? "binary" : "text"}): ${frame.slice(0, 120)}`);
      return;
    }
    const [type] = command;
    try {
      if (type === "EVENT") {
        const event = command[1] as StoredEvent;
        if (!event.id || !event.pubkey || !event.tags || typeof event.kind !== "number") {
          send(ws, ["OK", event?.id ?? "", false, "invalid event"]);
          return;
        }
        const duplicate = events.has(event.id);
        try {
          const parsed = JSON.parse(frame) as [string, { content?: string }];
          const inner = parsed[1] ? JSON.parse(parsed[1].content ?? "{}") as { roundId?: string; kind?: string } : {};
          if (inner.kind) console.log(`[relay] round ${inner.roundId?.slice(-8)} ← ${inner.kind} from... `);
        } catch { /* not a round message */ }
        events.set(event.id, event);
        send(ws, ["OK", event.id, true, duplicate ? "duplicate:" : ""]);
        if (!duplicate) {
          let delivered = 0;
          for (const [key, sub] of subscriptions) {
            // Deliver to EVERY matching subscription — including the sender's
            // own (pools subscribe and publish over one connection).
            if (sub.filters.some((f) => matches(event, f))) {
              try {
                delivered++;
                void key;
                // Echo the CLIENT's sub id — not the internal composite key.
                send(sub.ws, ["EVENT", sub.clientSubId, event]);
              } catch {
                // One dead socket must not abort the broadcast for the rest.
                subscriptions.delete(key);
              }
            }
          }
          if (process.env.RELAY_TRACE) console.log(`[relay ${new Date().toISOString().slice(11, 23)}] event ${event.id.slice(0, 8)} delivered to ${delivered}/${subscriptions.size} subs`);
        }
      } else if (type === "REQ") {
        const subId = command[1] as string;
        // Filters arrive EITHER as bare objects (["REQ", id, f1, f2]) or as a
        // single array parameter (["REQ", id, [f1, f2]]) — unwrap before
        // matching, or tag filters (#p/#e/since) are silently ignored.
        const rawFilters = command.slice(2) as unknown[];
        const filters = (rawFilters.length === 1 && Array.isArray(rawFilters[0]) ? rawFilters[0] : rawFilters) as Filter[];
        const key = `${clientNonce}:${subId}`;
        clientSubs.add(key);
        subscriptions.set(key, { ws, filters, clientSubId: subId });
        for (const event of select(filters)) {
          send(ws, ["EVENT", subId, event]);
        }
        send(ws, ["EOSE", subId]);
      } else if (type === "CLOSE") {
        // Remove ONLY this connection's subscription for this id. Sub ids are
        // only unique PER CONNECTION (every pool numbers subs "sub:1", ...) —
        // matching by id across clients would kill other clients' live subs.
        const subId = command[1] as string;
        const key = `${clientNonce}:${subId}`;
        subscriptions.delete(key);
        clientSubs.delete(key);
      } else {
        send(ws, ["NOTICE", `unknown command ${type}`]);
      }
    } catch (error) {
      console.error("[relay] handler error:", (error as Error).message);
    }
  });
  ws.on("close", () => {
    for (const key of clientSubs) subscriptions.delete(key);
  });
}

const http = createServer((req, res) => {
  if (req.headers.upgrade?.toLowerCase() === "websocket") return;
  if (req.url === "/stats") {
    const byKind: Record<string, number> = {};
    for (const e of events.values()) byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ events: events.size, byKind, subs: subscriptions.size }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("BitMoot dev relay (NIP-01 subset)\n");
});

const wss = new WebSocketServer({ server: http });
wss.on("connection", (ws) => {
  console.log(`[relay ${new Date().toISOString().slice(11, 23)}] client connected`);
  // Keep-alive: idle sockets behind NATs/proxies die silently; a periodic
  // ping keeps them open (native WS clients auto-pong).
  const ping = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, 25_000);
  ws.on("close", (code: number, reason: Buffer) => {
    clearInterval(ping);
    console.log(`[relay ${new Date().toISOString().slice(11, 23)}] client disconnected code=${code} reason=${reason.toString("utf8").slice(0, 60)}`);
  });
  handleClient(ws);
});

http.listen(PORT, () => {
  console.log(`[relay] listening on ws://0.0.0.0:${PORT} (${events.size} events in memory)`);
});
