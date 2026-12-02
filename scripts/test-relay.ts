import { WebSocketServer, type WebSocket } from "ws";
import { createHash } from "node:crypto";
import type { Event } from "nostr-tools";

/**
 * A minimal in-process NIP-01 relay for council tests.
 *
 * Speaks just enough of the protocol to exercise the real client stack:
 * EVENT (with NIP-01 id computation + stored), REQ (filter evaluation:
 * ids, authors, kinds, since, until, generic tag filters, limit), EOSE,
 * CLOSE. Runs on localhost so tests stay deterministic and offline.
 */

interface StoredEvent extends Event {
  raw: string;
}

export interface TestRelay {
  url: string;
  close(): Promise<void>;
  /** All events the relay has accepted, in arrival order. */
  events(): Event[];
}

export async function startTestRelay(port = 0): Promise<TestRelay> {
  const wss = new WebSocketServer({ port });
  const portReady = new Promise<number>((resolve) => {
    wss.on("listening", () => {
      resolve((wss.address() as { port: number }).port);
    });
  });
  const port_ = await portReady;

  const store: StoredEvent[] = [];
  type Sub = { id: string; socket: WebSocket; filters: RelayFilter[] };
  const subs = new Map<string, Sub[]>();
  const keyOf = new WeakMap<WebSocket, string>();
  let connectionCounter = 0;

  wss.on("connection", (socket: WebSocket) => {
    const connId = socketKey(socket);
    if (process.env.RELAY_DEBUG) console.log(`[relay] ${connId} client connected`);
    socket.on("message", (data: unknown) => {      let msg: unknown[];
      try {
        msg = JSON.parse(String(data)) as unknown[];
      } catch {
        return;
      }
      if (process.env.RELAY_DEBUG) {
        console.log(`[relay ${connId}] msg:`, String(data).slice(0, 160));
      }
      const type = msg[0];
      if (type === "EVENT") {
        const event = msg[1] as Event & { sig: string };
        if (!event || typeof event.id !== "string") {
          send(socket, ["OK", "", false, "invalid:event"]);
          return;
        }
        const expectedId = eventId(event as unknown as Event);
        if (expectedId !== event.id) {
          if (process.env.RELAY_DEBUG) console.log(`[relay] REJECT ${event.id?.slice(0, 8)} expected ${expectedId.slice(0, 8)}`);
          send(socket, ["OK", event.id ?? "", false, "invalid:id"]);
          return;
        }
        const stored: StoredEvent = { ...(event as Event), raw: JSON.stringify(event) };
        if (!store.some((e) => e.id === stored.id)) store.push(stored);
        if (process.env.RELAY_DEBUG) {
          console.log(`[relay] accepted ${stored.kind} id ${stored.id.slice(0, 8)} subs=${[...subs.values()].flat().length} tags=${JSON.stringify(stored.tags)}`);
        }
        send(socket, ["OK", stored.id, true, ""]);
        for (const sub of [...subs.values()].flat()) {
          const matched = sub.filters.some((f) => matches(f, stored));
          if (process.env.RELAY_DEBUG) {
            console.log(`[relay ${connId}] broadcast ${stored.id.slice(0, 8)} to ${sub.id}: ${matched ? "MATCH" : "no"}`);
          }
          if (matched) {
            send(sub.socket, ["EVENT", sub.id, stored]);
          }
        }
        return;
      }
      if (type === "REQ") {
        const subId = String(msg[1]);
        // Clients may send filters as separate args or as one array arg.
        const rawFilters = (msg.slice(2) as unknown[]).flatMap((f) =>
          Array.isArray(f) && f.length > 0 && typeof f[0] === "object" ? f : [f],
        );
        const filters = (rawFilters as RelayFilter[]).map(normalize);
        const existing = subs.get(socketKey(socket)) ?? [];
        existing.push({ id: subId, socket, filters });
        subs.set(socketKey(socket), existing);
        const matched = store.filter((e) => filters.some((f) => matches(f, e)));
        for (const e of matched) send(socket, ["EVENT", subId, e]);
        send(socket, ["EOSE", subId]);
        return;
      }
      if (type === "CLOSE") {
        // Scoped to the requesting connection: sub ids are per-connection in
        // nostr clients, so a query closing "sub:1" on one socket must not
        // cancel a subscription named "sub:1" on another.
        const closeId = String(msg[1]);
        const key = socketKey(socket);
        subs.set(
          key,
          (subs.get(key) ?? []).filter((s) => s.id !== closeId),
        );
        return;
      }
    });
    socket.on("close", () => {
      subs.delete(socketKey(socket));
    });
  });

  function socketKey(socket: WebSocket): string {
    let key = keyOf.get(socket);
    if (!key) {
      key = `c${++connectionCounter}`;
      keyOf.set(socket, key);
    }
    return key;
  }

  function send(socket: WebSocket, message: unknown[]): void {
    if (socket.readyState === 1) socket.send(JSON.stringify(message));
  }

  return {
    url: `ws://localhost:${port_}`,
    close: () => new Promise((resolve) => wss.close(() => resolve())),
    events: () => store.map((e) => e as Event),
  };
}

/** NIP-01 event id: sha256 of the canonical serialization. */
function eventId(event: Event): string {
  const serialized = JSON.stringify([
    0,
    event.pubkey,
    event.created_at,
    event.kind,
    event.tags,
    event.content,
  ]);
  return createHash("sha256").update(serialized).digest("hex");
}

interface RelayFilter {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  since?: number;
  until?: number;
  tags: Record<string, string[]>;
  limit?: number;
}

function normalize(raw: Record<string, unknown>): RelayFilter {
  const tags: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith("#") && Array.isArray(value)) {
      tags[key.slice(1)] = value.map(String);
    }
  }
  return {
    ids: raw.ids as string[] | undefined,
    authors: raw.authors as string[] | undefined,
    kinds: raw.kinds as number[] | undefined,
    since: raw.since as number | undefined,
    until: raw.until as number | undefined,
    tags,
    limit: raw.limit as number | undefined,
  };
}

function matches(filter: RelayFilter, event: Event): boolean {
  if (process.env.RELAY_DEBUG) {
    console.log(
      `[relay] matches? kinds=${JSON.stringify(filter.kinds)} event.kind=${event.kind} #p=${JSON.stringify(filter.tags.p)}`,
    );
  }
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.since !== undefined && event.created_at < filter.since) return false;
  if (filter.until !== undefined && event.created_at > filter.until) return false;
  for (const [name, values] of Object.entries(filter.tags)) {
    const eventValues = event.tags
      .filter((t) => t[0] === name)
      .map((t) => t.slice(1));
    if (!eventValues.some((v) => values.includes(v[0]))) return false;
  }
  return true;
}
