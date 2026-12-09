/**
 * RoundDO — one Durable Object per signing round.
 *
 * State lives here (the Worker itself stays stateless): round parameters,
 * collected announces/partials, and the combined signature. The DO holds
 * outbound WebSocket connections to the relays for the round's lifetime,
 * watches the round's traffic, and uses DO alarms for subset rotation and
 * expiry (no setInterval in Workers).
 *
 * The combiner is deliberately dumb: partials are summed and verified —
 * the complete identity key never exists here.
 */

import { finalizeEvent, verifyEvent } from "nostr-tools";
import type { Event } from "nostr-tools";
import { secp256k1 } from "@noble/curves/secp256k1";
import { mod } from "@noble/curves/abstract/modular";
import { bytesToHex, eventToRoundMessage, hexToBytes, scalarToBytes, type EcdsaRoundMessage } from "./wire";

/** Worker bindings (shared by the entry handler and the DO). */
export interface Env {
  /** Durable Object binding: one instance per round id. */
  ROUND: DurableObjectNamespace;
  /** Comma-separated relay URLs (primary hosted relay first). */
  RELAYS?: string;
  /** The combiner's Nostr identity key, hex-encoded (wrangler secret). */
  COORDINATOR_KEY?: string;
}

const CURVE_N = secp256k1.CURVE.n;
const ROTATE_EVERY_MS = 20_000;

export interface RoundInit {
  roundId: string;
  digestHex: string;
  identityPubkeyHex: string;
  councilPubkeys: string[];
  need: number;
  op?: string;
  timeoutMs?: number;
}

interface RoundState {
  roundId: string;
  wireRoundId: string;
  digestHex: string;
  identityPubkeyHex: string;
  councilPubkeys: string[];
  need: number;
  op: string;
  participants: number[];
  expiresAt: number;
  status: "open" | "signed" | "failed";
  /** Partial sigmas keyed by share index (hex strings). */
  partials: Record<string, string>;
  /** Announced nonce points keyed by share index (hex, 33-byte compact). */
  announces: Record<string, string>;
  signatureHex?: string;
  wireRoundIdsSeen?: string[];
  /** The last combine failure, if any (surfaced via /status for ops). */
  combineError?: string;
}

export class RoundDO implements DurableObject {
  private env: Env;
  private state: DurableObjectState;
  private round: RoundState | null = null;
  private sockets: Set<WebSocket> = new Set();
  /** Protected publishes awaiting the NIP-42 auth dance, by event id. */
  private pendingProtected: Map<string, Event> = new Map();
  private debugCapture: string[] | null = null;
  /** Diagnostics: how many relay frames/events the DO has processed. */
  private framesSeen = 0;
  private eventsSeen = 0;
  private rejected: Record<string, number> = {};
  private coordinatorSk: Uint8Array;
  private relays: string[];

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    this.relays = (env.RELAYS ?? "wss://relay.damus.io").split(",").map((s) => s.trim()).filter(Boolean);
    const keyHex = (env.COORDINATOR_KEY ?? "").trim();
    if (!keyHex) throw new Error("COORDINATOR_KEY secret is not set");
    this.coordinatorSk = hexToBytes(keyHex);
    // A fresh DO isolate re-attaches to its persisted round (crash recovery).
    void this.state.storage.get<RoundState>("round").then((round) => {
      if (round && !this.round) {
        this.round = round;
        if (round.status === "open") void this.attach();
      }
    });
  }

  /* ---------------------------------------------------------------- */
  /* Request surface (called by the Worker via the DO stub)            */
  /* ---------------------------------------------------------------- */

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/init" && request.method === "POST") {
      return this.init(await request.json<RoundInit>());
    }
    if (url.pathname === "/status") return this.status();
    if (url.pathname === "/signature") return this.signature();
    return new Response("not found", { status: 404 });
  }

  private async init(params: RoundInit): Promise<Response> {
    if (this.round) {
      // Idempotent: re-POSTing an existing round returns its state.
      return Response.json({ ok: true, restarted: true, ...this.publicState() });
    }
    if (!params.roundId || !params.digestHex || !params.identityPubkeyHex || !params.councilPubkeys?.length) {
      return Response.json({ error: "missing round parameters" }, { status: 400 });
    }
    const subset = params.councilPubkeys.map((_, i) => i + 1).slice(0, params.need);
    this.round = {
      roundId: params.roundId,
      wireRoundId: `${params.roundId}-s${subset.join("")}`,
      digestHex: params.digestHex,
      identityPubkeyHex: params.identityPubkeyHex,
      councilPubkeys: params.councilPubkeys,
      need: params.need,
      op: params.op ?? "sign_ecdsa_auth",
      participants: subset,
      expiresAt: Date.now() + (params.timeoutMs ?? 120_000),
      status: "open",
      partials: {},
      announces: {},
    };
    await this.persist();
    this.debugCapture = [];
    await this.attach();
    await this.scheduleNextAlarm();
    return Response.json({ ok: true, debug: this.debugCapture, ...this.publicState() });
  }

  private async status(): Promise<Response> {
    if (!this.round) return Response.json({ error: "unknown round" }, { status: 404 });
    return Response.json(this.publicState());
  }

  private async signature(): Promise<Response> {
    if (!this.round) return Response.json({ error: "unknown round" }, { status: 404 });
    if (!this.round.signatureHex) return Response.json({ error: "round not signed yet" }, { status: 409 });
    return new Response(hexToBytes(this.round.signatureHex), {
      headers: { "Content-Type": "application/octet-stream" },
    });
  }

  private publicState() {
    const round = this.round!;
    return {
      roundId: round.roundId,
      wireRoundId: round.wireRoundId,
      status: round.status,
      frames: this.framesSeen,
      eventsSeen: this.eventsSeen,
      rejected: this.rejected,
      sockets: this.sockets.size,
      partials: Object.keys(round.partials).length,
      need: round.need,
      participants: round.participants,
      // API parity with the Node coordinator: `signature` (hex) when signed.
      signature: round.signatureHex,
      combineError: round.combineError,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Relay watching                                                    */
  /* ---------------------------------------------------------------- */

  private async attach(): Promise<void> {
    const round = this.round;
    if (!round || round.status !== "open") return;
    await Promise.allSettled(this.relays.map((relay) => this.attachOne(relay, round)));
  }

  private async attachOne(relayUrl: string, round: RoundState): Promise<{ relay: string; ok: boolean; detail: string }> {
    try {
      // Outbound WebSocket client: fetch with an Upgrade header. The fetch
      // API requires an http(s) URL — ws(s):// is converted.
      const httpUrl = relayUrl.replace(/^wss?:\/\//, (m) => (m.startsWith("wss") ? "https://" : "http://"));
      const response = await fetch(httpUrl, { headers: { Upgrade: "websocket" } });
      const ws = response.webSocket;
      if (!ws) throw new Error("relay did not upgrade");
      ws.accept();
      this.sockets.add(ws);
      ws.addEventListener("message", (message) => {
        try {
          this.onRelayFrame(String(message.data), round.roundId);
        } catch (error) {
          console.error(`[round ${round.roundId}] frame error:`, String(error).slice(0, 160));
        }
      });
      ws.addEventListener("close", () => this.sockets.delete(ws));
      // Subscribe: live round traffic + the result kind for this API id.
      if (this.debugCapture) this.debugCapture.push(`attached: ws opened to ${relayUrl}`);
      ws.send(JSON.stringify(["REQ", `watch-${round.roundId.slice(-12)}`, { kinds: [30084] }, { kinds: [30088], "#d": [round.roundId] }]));
      // Publish the protected round request to this relay (NIP-70: the relay
      // challenges, we auth with the coordinator key, then it accepts).
      const request = this.requestEvent(round);
      (request as { protected?: boolean }).protected = true;
      this.pendingProtected.set(request.id, request);
      console.error(`[round ${round.roundId}] publishing protected request ${request.id.slice(0, 8)} to ${relayUrl}`);
      ws.send(JSON.stringify(["EVENT", request]));
      return { relay: relayUrl, ok: true, detail: "ws opened + REQ/EVENT sent" };
    } catch (error) {
      const detail = String(error).slice(0, 200);
      if (this.debugCapture) this.debugCapture.push(`attach FAILED ${relayUrl}: ${detail}`);
      return { relay: relayUrl, ok: false, detail };
    }
  }

  private onRelayFrame(frame: string, roundId: string): void {
    this.framesSeen++;
    let command: unknown[];
    try {
      command = JSON.parse(frame);
    } catch {
      return; // NOTICE / garbage
    }
    if (!Array.isArray(command)) return;
    const [type] = command;

    if (type === "AUTH") {
      console.error(`[round ${roundId}] NIP-42 challenge received — authenticating`);
      // strfry's NIP-70 flow: a protected event from an unauthed connection
      // gets a challenge. Sign the auth event with the coordinator's key.
      const challenge = String(command[1] ?? "");
      const authEvent = finalizeEvent(
        {
          kind: 22242,
          created_at: Math.floor(Date.now() / 1000),
          tags: [["relay", this.authRelayUrl(roundId)], ["challenge", challenge]],
          content: "",
        },
        this.coordinatorSk,
      );
      for (const ws of this.sockets) {
        try {
          ws.send(JSON.stringify(["AUTH", authEvent]));
        } catch {
          /* dead socket */
        }
      }
      return;
    }

    if (type === "OK") {
      const [, id, ok, reason] = command as [string, string, boolean, string?];
      const pending = id ? this.pendingProtected.get(id) : undefined;
      if (!ok && pending && typeof reason === "string" && reason.startsWith("auth-required:")) {
        console.error(`[round ${roundId}] auth-required for ${id.slice(0, 8)} — retrying after auth`);
        // The auth event was just sent (the challenge precedes this OK) —
        // retry the protected publish on this connection.
        void (async () => {
          await new Promise((r) => setTimeout(r, 500));
          for (const ws of this.sockets) {
            try {
              ws.send(JSON.stringify(["EVENT", pending]));
            } catch {
              /* dead socket */
            }
          }
        })();
      }
      return;
    }

    if (type !== "EVENT" || this.round?.roundId !== roundId || this.round.status !== "open") return;
    const event = command[2] as Event | undefined;
    if (!event?.id) return;
    this.eventsSeen++;
    void this.onEvent(event);
  }

  /** The WS URL a relay sees us as publishing to (for the auth event's relay tag). */
  private authRelayUrl(roundId: string): string {
    void roundId;
    // The auth event's relay tag should name the relay as WE know it. All
    // relays in the list are the same deployment identity; use the primary.
    return this.relays[0] ?? "wss://relay.bitmoot.xyz";
  }

  private async onEvent(event: Event): Promise<void> {
    const round = this.round;
    if (!round || round.status !== "open") return;

    if (event.kind === 30088) {
      // Another combiner finished first — adopt its signature ONLY after
      // verification (a stale or forged result must never pass).
      try {
        if (verifyEvent(event)) {
          const content = JSON.parse(event.content) as { signatureHex: string };
          const candidate = hexToBytes(content.signatureHex);
          if (secp256k1.verify(candidate, hexToBytes(round.digestHex), hexToBytes(round.identityPubkeyHex), { prehash: false })) {
            await this.complete(candidate);
          }
        }
      } catch {
        // Foreign result failed verification — ignored.
      }
      return;
    }

    if (event.kind !== 30084) return;
    if (!verifyEvent(event)) { this.rejected["sig"] = (this.rejected["sig"] ?? 0) + 1; return; }
    const message: EcdsaRoundMessage | null = eventToRoundMessage(event);
    if (!message) { this.rejected["codec"] = (this.rejected["codec"] ?? 0) + 1; return; }
    if (message.roundId !== round.wireRoundId) { this.rejected["roundId"] = (this.rejected["roundId"] ?? 0) + 1; return; }

    if (message.kind === "announce" && !round.announces[message.from]) {
      round.announces[message.from] = message.R;
      // Persist EVERY state change: the DO can be evicted mid-round (idle
      // pressure), and the recreated instance restores from storage — losing
      // unpersisted announces breaks the combine quorum later.
      await this.persist();
    }
    if (message.kind === "partial" && !round.partials[message.from]) {
      round.partials[message.from] = message.sigma;
      const enough = Object.keys(round.partials).length >= round.need && Object.keys(round.announces).length >= round.need;
      if (enough) {
        try {
          await this.complete(this.combine(round));
        } catch (error) {
          round.combineError = `${String(error).slice(0, 120)} | R={${Object.entries(round.announces).map(([k, v]) => `${k}:${v.slice(0, 20)}`).join(", ")}} | sigma={${Object.entries(round.partials).map(([k, v]) => `${k}:${v.slice(0, 20)}`).join(", ")}}`;
          await this.persist();
        }
      } else {
        await this.persist();
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Combining                                                         */
  /* ---------------------------------------------------------------- */

  private combine(round: RoundState): Uint8Array {
    if (Object.keys(round.partials).length < round.need || Object.keys(round.announces).length < round.need) {
      throw new Error("combine called before quorum");
    }
    round.combineError = `inputs: R={` +
      Object.entries(round.announces).map(([k, v]) => `${k}:${v.slice(0, 16)}`).join(", ") + `} sigma={` +
      Object.entries(round.partials).map(([k, v]) => `${k}:${v.slice(0, 16)}`).join(", ") + `}`;
    let sigma = 0n;
    for (const value of Object.values(round.partials)) sigma = mod(sigma + BigInt("0x" + value), CURVE_N);
    let sum = secp256k1.ProjectivePoint.ZERO;
    for (const point of Object.values(round.announces)) {
      sum = sum.add(secp256k1.ProjectivePoint.fromHex(point));
    }
    const r = mod(sum.x, CURVE_N);
    if (r === 0n || sigma === 0n) throw new Error("degenerate signature — retry the round");
    const s = sigma > CURVE_N / 2n ? CURVE_N - sigma : sigma;
    const signature = new Uint8Array(64);
    signature.set(scalarToBytes(r), 0);
    signature.set(scalarToBytes(s), 32);
    if (!secp256k1.verify(signature, hexToBytes(round.digestHex), hexToBytes(round.identityPubkeyHex), { prehash: false })) {
      throw new Error("combined signature failed verification");
    }
    return signature;
  }

  private async complete(signature: Uint8Array): Promise<void> {
    const round = this.round!;
    round.status = "signed";
    round.signatureHex = bytesToHex(signature);
    await this.persist();
    // Publish the verified result (both API and wire ids in d tags).
    const result = finalizeEvent(
      {
        kind: 30088,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["d", round.roundId], ["d", round.wireRoundId], ["-", ""]],
        content: JSON.stringify({ v: 1, roundId: round.roundId, signatureHex: round.signatureHex }),
      },
      this.coordinatorSk,
    );
    (result as { protected?: boolean }).protected = true;
    for (const ws of this.sockets) {
      try {
        ws.send(JSON.stringify(["EVENT", result]));
      } catch {
        /* one dead socket must not stop the others */
      }
    }
    await this.closeSockets();
  }

  /* ---------------------------------------------------------------- */
  /* Rotation + expiry (DO alarm instead of setInterval)               */
  /* ---------------------------------------------------------------- */

  private async scheduleNextAlarm(): Promise<void> {
    const round = this.round;
    if (!round || round.status !== "open") return;
    const nextRotate = Date.now() + ROTATE_EVERY_MS;
    await this.state.storage.setAlarm(Math.min(nextRotate, round.expiresAt + 1_000));
  }

  async alarm(): Promise<void> {
    const round = this.round;
    if (!round || round.status !== "open") return;
    if (Date.now() > round.expiresAt) {
      round.status = "failed";
      await this.persist();
      await this.closeSockets();
      return;
    }
    // Rotate ONLY when the current subset produced NOTHING: a round that
    // already announced is progressing — rotating would reset the parties'
    // MtA state mid-flight and never converge.
    if (Object.keys(round.announces).length === 0) {
      const all = round.councilPubkeys.map((_, i) => i + 1);
      const pos = all.indexOf(round.participants[0]);
      const nextSet = [...all.slice(pos + 1), ...all.slice(0, pos + 1)].slice(0, round.need);
      if (nextSet.join() !== round.participants.join()) {
        round.participants = nextSet;
        // A NEW wire round id per subset: every party rebuilds with ONE
        // agreed Lagrange set — mixed sets break the threshold math.
        round.wireRoundId = `${round.roundId}-s${nextSet.join("")}`;
        round.partials = {};
        round.announces = {};
        this.rejected = {};
        await this.persist();
        // REBUILD THE CONNECTIONS: the old sockets may be stale/dead (idle
        // drops through the proxy chain), and the fresh subscribe replays
        // nothing (the new wire id has no history) while re-publishing the
        // rotated request with a clean NIP-42 auth.
        await this.closeSockets();
        await this.attach();
      }
    }
    await this.scheduleNextAlarm();
  }

  /* ---------------------------------------------------------------- */
  /* Helpers                                                           */
  /* ---------------------------------------------------------------- */

  private requestEvent(round: RoundState): Event {
    return finalizeEvent(
      {
        kind: 30083,
        created_at: Math.floor(Date.now() / 1000),
        // d = the WIRE round id (the parties' key); the result carries both.
        tags: [["d", round.wireRoundId], ...round.councilPubkeys.map((p) => ["p", p]), ["-", ""]],
        content: JSON.stringify({
          v: 1,
          requestId: round.wireRoundId,
          op: round.op,
          detail: JSON.stringify({
            roundId: round.wireRoundId,
            digestHex: round.digestHex,
            participants: round.participants,
            identityPubkeyHex: round.identityPubkeyHex,
          }),
          expiresAt: round.expiresAt,
        }),
      },
      this.coordinatorSk,
    );
  }

  private async persist(): Promise<void> {
    await this.state.storage.put("round", this.round);
  }

  private async closeSockets(): Promise<void> {
    for (const ws of this.sockets) {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    }
    this.sockets.clear();
  }
}
