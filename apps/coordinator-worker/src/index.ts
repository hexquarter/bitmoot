/**
 * Worker entry: the same HTTP API the app already speaks
 * (POST /v1/rounds, GET /v1/rounds/:id, GET /v1/rounds/:id/signature,
 * GET /health) — stateless, delegating every round to its RoundDO.
 */

import { secp256k1 } from "@noble/curves/secp256k1";
import { RoundDO, type Env } from "./round";
import { hexToBytes } from "./wire";

export { RoundDO };
export type { Env };

function identityPubkey(env: Env): string {
  const keyHex = (env.COORDINATOR_KEY ?? "").trim();
  if (!keyHex) throw new Error("COORDINATOR_KEY secret is not set");
  return bytesToHex(secp256k1.getPublicKey(hexToBytes(keyHex), true));
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    }
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      try {
        return json({ ok: true, identity: identityPubkey(env), relays: (env.RELAYS ?? "").split(",") });
      } catch (error) {
        return json({ ok: false, error: (error as Error).message }, 500);
      }
    }

    if (url.pathname === "/v1/rounds" && request.method === "POST") {
      try {
        const body = (await request.json()) as {
          digestHex?: string;
          identityPubkeyHex?: string;
          councilPubkeys?: string[];
          need?: number;
          op?: string;
          timeoutMs?: number;
        };
        if (!body.digestHex || !body.identityPubkeyHex || !body.councilPubkeys?.length || !body.need) {
          return json({ error: "digestHex, identityPubkeyHex, councilPubkeys and need are required" }, 400);
        }
        // API round id: stable across subset rotations (the wire id changes).
        const identityTail = body.identityPubkeyHex.slice(-16);
        const roundId = `cr-${crypto.randomUUID().slice(0, 8)}-${identityTail}`;
        const stub = env.ROUND.get(env.ROUND.idFromName(roundId));
        const response = await stub.fetch("https://do/init", {
          method: "POST",
          body: JSON.stringify({
            roundId,
            digestHex: body.digestHex,
            identityPubkeyHex: body.identityPubkeyHex,
            councilPubkeys: body.councilPubkeys,
            need: body.need,
            op: body.op,
            timeoutMs: body.timeoutMs,
          }),
        });
        const result = (await response.json()) as { error?: string };
        if (!response.ok) return json({ error: result.error ?? "round init failed" }, 400);
        return json({ roundId, ...result });
      } catch (error) {
        return json({ error: (error as Error).message }, 400);
      }
    }

    const match = url.pathname.match(/^\/v1\/rounds\/([a-z0-9-]+)(\/signature)?$/);
    if (request.method === "GET" && match) {
      const stub = env.ROUND.get(env.ROUND.idFromName(match[1]));
      const response = await stub.fetch(`https://do${match[2] ?? "/status"}`);
      return response;
    }

    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
