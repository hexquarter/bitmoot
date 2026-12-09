/**
 * Self-contained round wire codec for the Worker.
 *
 * Deliberately DUPLICATED (not imported from apps/web) so the Worker
 * bundles nothing from the app's relay/settings stack. The e2e suites run
 * BOTH implementations against each other — coordinator-e2e.ts exercises
 * the Node coordinator and the worker smoke test exercises this one, so
 * any drift between the two codecs fails loudly.
 */

import type { Event } from "nostr-tools";

/** The 30084 wire message set (mirrors threshold-ecdsa.ts). */
export type EcdsaRoundMessage =
  | { roundId: string; from: number; kind: "announce"; R: string; pk: string }
  | { roundId: string; from: number; kind: "mta1"; enc: string }
  | { roundId: string; from: number; to: number; kind: "mta2"; enc: string }
  | { roundId: string; from: number; kind: "weights"; w: string }
  | { roundId: string; from: number; kind: "mta3"; enc: string }
  | { roundId: string; from: number; to: number; kind: "mta4"; enc: string }
  | { roundId: string; from: number; kind: "partial"; sigma: string };

/** Parses a 30084 CouncilResponse into a round message (v1 codec). */
export function eventToRoundMessage(event: Event): EcdsaRoundMessage | null {
  try {
    const parsed = JSON.parse(event.content) as { v: number } & EcdsaRoundMessage;
    // The d tag is `${roundId}:${from}:${kind}:${ts}` (NIP-33 replacement
    // protection) — the message's roundId is its first segment.
    const dTag = event.tags.find((t) => t[0] === "d")?.[1] ?? "";
    if (parsed.v !== 1 || !parsed.kind || !dTag.startsWith(`${parsed.roundId}:`)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 32-byte big-endian encoding of a scalar (mod-curve-n). */
export function scalarToBytes(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let v = value;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}
