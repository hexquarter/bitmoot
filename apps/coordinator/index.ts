/**
 * BitMoot Council Coordinator — the "dumb combiner" service.
 *
 * WHAT IT IS: a relay+combiner for threshold rounds. It opens signing rounds
 * on Nostr on a device's behalf, watches the members' broadcast partials,
 * sums them, verifies the result against the round's published identity
 * key, and publishes the signature.
 *
 * WHAT IT CANNOT DO: learn the key. Every value it collects is either a
 * public curve point, a Paillier ciphertext addressed to a member's own
 * key, or a per-round uniform additive share — the combiner holds no
 * decryption keys, and the partials only ever sum to the signature itself.
 * Refusing to combine is a liveness DoS at most; the members' policies
 * (not the coordinator) gate what gets signed.
 *
 * API (browser-friendly; CORS open):
 *   GET  /health                     → { ok, relays, rounds }
 *   POST /v1/rounds                  → open a round
 *        { digestHex, identityPubkeyHex, councilPubkeys: string[],
 *          need, op?, detail?, timeoutMs? }
 *      → { roundId, expiresAt }
 *   GET  /v1/rounds/:id              → { roundId, status, partials, need, signature? }
 *   GET  /v1/rounds/:id/signature    → raw 64-byte signature (octet-stream)
 *
 * Run:  npx tsx coordinator/index.ts
 * Env:  COORDINATOR_PORT (8090), COORDINATOR_RELAYS (ws://localhost:7777),
 *       COORDINATOR_KEY (hex; generated + persisted otherwise).
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { SimplePool, finalizeEvent, generateSecretKey } from "nostr-tools";
import type { Event } from "nostr-tools";
import { secp256k1 } from "@noble/curves/secp256k1";
import { mod } from "@noble/curves/abstract/modular";
import { CURVE_N, scalarToBytes } from "../web/src/lib/council/shamir.ts";
import { eventToRoundMessage } from "../web/src/lib/council/ecdsa-round-nostr.ts";
import { normalizeAuthEvent } from "../web/src/lib/nostr.ts";

const PORT = Number(process.env.COORDINATOR_PORT ?? 8090);
const RELAYS = (process.env.COORDINATOR_RELAYS ?? "ws://127.0.0.1:7790").split(",").map((s) => s.trim());
const KEY_FILE = process.env.COORDINATOR_KEY_FILE ?? "./.coordinator-key";

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function loadKey(): Uint8Array {
  if (process.env.COORDINATOR_KEY) return hexToBytes(process.env.COORDINATOR_KEY.trim());
  if (existsSync(KEY_FILE)) return hexToBytes(readFileSync(KEY_FILE, "utf8").trim());
  const key = generateSecretKey();
  writeFileSync(KEY_FILE, Buffer.from(key).toString("hex"));
  console.log(`[coordinator] generated identity key → ${KEY_FILE}`);
  return key;
}

const pool = new SimplePool({
  // NIP-42: the hosted relay gates writes behind auth (protected events).
  // The coordinator authenticates with ITS OWN identity key.
  automaticallyAuth: () => (authTemplate) => Promise.resolve(finalizeEvent(normalizeAuthEvent(authTemplate), coordinatorSk)),
});
const coordinatorSk = loadKey();
const coordinatorPk = secp256k1.getPublicKey(coordinatorSk, true);

interface Round {
  /** The API-facing id (stable across the subset rotations). */
  roundId: string;
  /** The CURRENT wire round id — a NEW id per subset rotation, so every
   *  member's party agrees on one Lagrange set (mixed sets break the math). */
  wireRoundId: string;
  digest: Uint8Array;
  identityPubkey: Uint8Array;
  need: number;
  participants: number[];
  expiresAt: number;
  status: "open" | "signed" | "failed";
  partials: Map<number, string>;
  announces: Map<number, Uint8Array>;
  signature?: Uint8Array;
}

const rounds = new Map<string, Round>();
const roundBodies = new Map<string, { op?: string; councilPubkeys: string[] }>();

function json(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
}

/** NIP-70: the hosted relay only accepts protected events. The flag is
 *  added after signing (deliberately not part of the id hash). */
function markProtected(event: Event): Event {
  (event as { protected?: boolean }).protected = true;
  return event;
}

/** Publish with the NIP-42 auth retry (sign auth event with our key). */
async function publishProtected(event: Event): Promise<void> {
  markProtected(event);
  const results = pool.publish(RELAYS, event, {
    onauth: (authTemplate) => Promise.resolve(finalizeEvent(normalizeAuthEvent(authTemplate), coordinatorSk)),
  });
  await Promise.allSettled(results);
}

function roundRequestEvent(round: Round, participants: number[], councilPubkeys: string[], op?: string) {
  return finalizeEvent(
    {
      kind: 30083,
      created_at: Math.floor(Date.now() / 1000),
      // d = the WIRE round id (the parties' key); the result carries both.
      tags: [
        ["d", round.wireRoundId],
        ...councilPubkeys.map((p) => ["p", p]),
        ["-", ""],
      ],
      content: JSON.stringify({
        v: 1,
        requestId: round.wireRoundId,
        op: op ?? "sign_ecdsa_auth",
        detail: JSON.stringify({
          roundId: round.wireRoundId,
          digestHex: Buffer.from(round.digest).toString("hex"),
          participants,
          identityPubkeyHex: Buffer.from(round.identityPubkey).toString("hex"),
        }),
        expiresAt: round.expiresAt,
      }),
    },
    coordinatorSk,
  );
}

/** Opens a round: publishes the request and starts watching for partials. */
async function openRound(body: {
  digestHex?: string;
  identityPubkeyHex?: string;
  councilPubkeys?: string[];
  need?: number;
  op?: string;
  timeoutMs?: number;
}): Promise<Round> {
  if (!body.digestHex || !body.identityPubkeyHex || !body.councilPubkeys?.length || !body.need) {
    throw new Error("round needs digestHex, identityPubkeyHex, councilPubkeys, need");
  }
  const roundId = `cr-${Date.now().toString(36)}-${Buffer.from(coordinatorPk.slice(0, 8)).toString('hex')}`;
  const round: Round = {
    roundId,
    wireRoundId: `${roundId}-s${body.councilPubkeys.map((_, i) => i + 1).slice(0, body.need).join("")}`,
    digest: hexToBytes(body.digestHex),
    identityPubkey: hexToBytes(body.identityPubkeyHex),
    need: body.need,
    participants: body.councilPubkeys.map((_, i) => i + 1).slice(0, body.need),
    expiresAt: Date.now() + (body.timeoutMs ?? 120_000),
    status: "open",
    partials: new Map(),
    announces: new Map(),
  };
  rounds.set(roundId, round);
  roundBodies.set(roundId, { op: body.op, councilPubkeys: body.councilPubkeys });
  await publishProtected(roundRequestEvent(round, round.participants, body.councilPubkeys, body.op));
  watchRound(round);
  return round;
}

/** Watches the round's messages; combines + publishes at quorum. */
function watchRound(round: Round): void {
  const body = roundBodies.get(round.roundId)!;
  // NOTE: no "#d" filter on 30084 — the wire round id CHANGES on every
  // subset rotation, and a stale filter would hide the new rounds' partials
  // forever. Subscribe to all round traffic; filter in code.
  // Single-object filters (see the listener note in nostr-transport.ts —
  // array filters produce a nested-array wire frame that strict relays
  // like strfry reject). Two subs: round messages + the result kind.
  const handleWatchEvent = (event: Event) => {
    void (async () => {
      try {
        if (event.kind === 30088) {
          // Another combiner finished first — adopt its signature ONLY
          // after verification (a stale/foreign result must never pass).
          const content = JSON.parse(event.content) as { signatureHex: string };
          if (round.status === "open") {
            const candidate = hexToBytes(content.signatureHex);
            if (secp256k1.verify(candidate, round.digest, round.identityPubkey, { prehash: false })) {
              round.signature = candidate;
              round.status = "signed";
              sub1.close();
              sub2.close();
            }
          }
          return;
        }
        if (round.status !== "open") return;
        const message = eventToRoundMessage(event);
        if (process.env.COORDINATOR_TRACE) {
          const roundNow = message ? message.roundId?.slice(-12) : "unparsed";
          console.error(`[coordinator] got 30084: parsed=${message ? message.kind : "no"} round=${roundNow ?? "?"} want=${round.wireRoundId.slice(-12)}`);
        }
        if (!message || message.roundId !== round.wireRoundId) return;
        if (message.kind === "announce") round.announces.set(message.from, hexToBytes(message.R));
        if (message.kind === "partial") {
          round.partials.set(message.from, message.sigma);
          if (round.partials.size >= round.need && round.announces.size >= round.need) {
            round.status = "signed";
            const signature = combine(round);
            round.signature = signature;
            sub1.close();
            sub2.close();
            const result = finalizeEvent(
              {
                kind: 30088,
                created_at: Math.floor(Date.now() / 1000),
                tags: [["d", round.roundId], ["d", round.wireRoundId], ["-", ""]],
                content: JSON.stringify({
                  v: 1,
                  roundId: round.roundId,
                  signatureHex: Buffer.from(signature).toString("hex"),
                }),
              },
              coordinatorSk,
            );
            await publishProtected(result);
            console.error(`[coordinator] round ${round.roundId} signed (${round.partials.size} partials)`);
          }
        }
      } catch (error) {
        console.error("[coordinator] round message error:", String(error).slice(0, 200));
      }
    })();
  };
  const sub1 = pool.subscribeMany(
    RELAYS,
    { kinds: [30084] } as never,
    { onevent: handleWatchEvent },
  );
  const sub2 = pool.subscribeMany(
    RELAYS,
    { kinds: [30088], "#d": [round.roundId] } as never,
    { onevent: handleWatchEvent },
  );
  // Rotate the participant subset while the round is open: a member of the
  // current subset that never answered gets replaced by the next in line.
  const retryTimer = setInterval(() => {
    void (async () => {
      if (round.status !== "open") {
        clearInterval(retryTimer);
        return;
      }
      if (Date.now() > round.expiresAt) {
        round.status = "failed";
        clearInterval(retryTimer);
        return;
      }
      const all = body.councilPubkeys.map((_, i) => i + 1);
      // Rotate ONLY when the current subset produced NOTHING (offline
      // members): a round that already announced is PROGRESSING — rotating
      // would reset the parties' MtA state mid-flight and never converge.
      if (round.announces.size > 0) return;
      const currentPos = all.indexOf(round.participants[0]);
      const nextSet = [...all.slice(currentPos + 1), ...all.slice(0, currentPos + 1)].slice(0, round.need);
      if (nextSet.join() !== round.participants.join()) {
        round.participants = nextSet;
        // A NEW wire round id per subset: every party rebuilds with ONE
        // agreed Lagrange set — mixed sets break the threshold math.
        round.wireRoundId = `${round.roundId}-s${nextSet.join("")}`;
        round.partials.clear();
        round.announces.clear();
        await publishProtected(roundRequestEvent(round, nextSet, body.councilPubkeys, body.op));
      }
    })();
  }, 20_000);
}

/** Combines the collected partials into the 64-byte signature (verified). */
function combine(round: Round): Uint8Array {
  if (round.partials.size < round.need || round.announces.size < round.need) {
    throw new Error("combine called before quorum");
  }
  let sigma = 0n;
  for (const [, value] of round.partials) sigma = mod(sigma + BigInt("0x" + value), CURVE_N);
  let sum = secp256k1.ProjectivePoint.ZERO;
  for (const [, point] of round.announces) {
    sum = sum.add(secp256k1.ProjectivePoint.fromHex(
      Array.from(point).map((b) => b.toString(16).padStart(2, "0")).join(""),
    ));
  }
  const r = mod(sum.x, CURVE_N);
  if (r === 0n || sigma === 0n) throw new Error("degenerate signature — retry the round");
  const s = sigma > CURVE_N / 2n ? CURVE_N - sigma : sigma;
  const signature = new Uint8Array(64);
  signature.set(scalarToBytes(r), 0);
  signature.set(scalarToBytes(s), 32);
  const ok = secp256k1.verify(signature, round.digest, round.identityPubkey, { prehash: false });
  if (!ok) throw new Error("combined signature failed verification");
  return signature;
}

function handleHealth(res: ServerResponse): void {
  json(res, 200, {
    ok: true,
    identity: coordinatorPk,
    relays: RELAYS,
    rounds: rounds.size,
  });
}

async function handleRoundPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const body = JSON.parse(await readBody(req));
    const round = await openRound(body);
    json(res, 200, { roundId: round.roundId, wireRoundId: round.wireRoundId, expiresAt: round.expiresAt });
  } catch (error) {
    json(res, 400, { error: (error as Error).message });
  }
}

function handleRoundGet(res: ServerResponse, id: string): void {
  const round = rounds.get(id);
  if (!round) return json(res, 404, { error: "unknown round" });
  json(res, 200, {
    roundId: round.roundId,
    status: round.status,
    partials: round.partials.size,
    need: round.need,
    participants: round.participants,
    signature: round.signature ? Buffer.from(round.signature).toString("hex") : undefined,
  });
}

const server = createServer((req, res) => {
  void (async () => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      return res.end();
    }
    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/health") return handleHealth(res);
    if (req.method === "POST" && url === "/v1/rounds") return handleRoundPost(req, res);
    const roundMatch = url.match(/^\/v1\/rounds\/([a-z0-9-]+)(\/signature)?$/);
    if (req.method === "GET" && roundMatch) {
      const round = rounds.get(roundMatch[1]);
      if (!round) return json(res, 404, { error: "unknown round" });
      if (roundMatch[2]) {
        if (!round.signature) return json(res, 409, { error: "round not signed yet" });
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        return res.end(Buffer.from(round.signature));
      }
      return handleRoundGet(res, roundMatch[1]);
    }
    json(res, 404, { error: "not found" });
  })().catch((error) => {
    json(res, 500, { error: (error as Error).message });
  });
});

server.listen(PORT, () => {
  console.log(`[coordinator] listening on :${PORT}`);
  console.log(`[coordinator] relays: ${RELAYS.join(", ")}`);
  console.log(`[coordinator] identity: ${coordinatorPk}`);
});
