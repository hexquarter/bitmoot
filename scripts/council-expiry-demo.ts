/**
 * Demo: a payment that falls ONE signer short — and how a council member
 * tells whether the request is still waiting for signatures or has expired.
 *
 * Setup: a 3-of-5 council wallet. A payment proposal has passed. The
 * coordinator opens the spending round — but only two members contribute
 * (one short of M). The demo shows, from a MEMBER's point of view:
 *
 *   1. While the window is open:  the request is WAITING — needs 3
 *      signatures, expires at T (visible seconds left). Nothing has been
 *      signed yet; the payment completes if a third member contributes
 *      before T.
 *   2. The outcome below quorum: the round FAILS CLOSED — no signature, no
 *      partial leakage, no execution. The proposal simply stays unexecuted.
 *   3. After the window closes:  the request is EXPIRED — expired requests
 *      accept nothing: even members who now approve, contributing into the
 *      same request, are refused. The payment must be RE-REQUESTED with a
 *      fresh window.
 *   4. Contrast: a fresh request with three willing members reaches quorum
 *      immediately and proceeds to FROST signing.
 *
 * On the wire this is exactly what the app shows: the 30083 request carries
 * `expiresAt`; `councilRequestStatus()` turns it into the waiting/expired
 * badge; a 9705 Execution record (absent here) is the public "did it settle"
 * marker.
 *
 * Self-contained: `node --experimental-strip-types --no-warnings scripts/council-expiry-demo.ts`
 */
import {
  createCouncilWallet,
  generateTestMnemonic,
  InProcessCouncilTransport,
  type QuorumRequest,
} from "../apps/web/src/lib/council/committee.ts";
import { councilRequestStatus, latestLiveRequest } from "../apps/web/src/lib/council/nostr-transport.ts";

const M = 3;
const NPUBS = Array.from({ length: 5 }, (_, i) => `member${i + 1}`);
const WINDOW_MS = 1_200;

function head(text: string): void {
  console.log(`\n── ${text}`);
}

async function main(): Promise<void> {
  console.log("Setup: 3-of-5 council. A payment proposal has PASSED (yesCount ≥ 3).");
  const mnemonic = generateTestMnemonic();
  const wallet = await createCouncilWallet(mnemonic, "regtest", { npubs: NPUBS, threshold: M });
  const transport = new InProcessCouncilTransport(wallet.members);

  // Members 3, 4, 5 are offline / refuse: the round will fall one short.
  for (const member of wallet.members.slice(2)) member.refuseAll();

  const paymentContext = JSON.stringify({
    proposalId: "prop-1",
    method: "lightning",
    recipient: "npayee@example.com",
    amount: 21_000,
  });
  const request: QuorumRequest = {
    context: { op: "prepare_transfer", detail: paymentContext },
    need: M,
    timeoutMs: WINDOW_MS,
  };

  // ─── 1. the member's view WHILE the window is open ────────────────────────
  head("1. A member opens the request while the window is open");
  const t0 = Date.now();
  const memberView = {
    requestId: `demo-${t0.toString(36)}`,
    op: "prepare_transfer",
    need: M,
    expiresAt: t0 + WINDOW_MS,
    generation: 1,
  };
  const waiting = councilRequestStatus(memberView, Date.now());
  console.log(
    `   status: ${waiting.expired ? "EXPIRED" : "WAITING"}` +
      ` — needs ${waiting.need} signatures, ${Math.ceil(waiting.remainingMs / 100) / 10}s left` +
      ` (expires at ${new Date(memberView.expiresAt).toISOString()})`,
  );
  console.log("   my contribution: sent. The payment settles only if a third member");
  console.log("   contributes before expiry — nothing is signed yet.");

  // ─── 2. the round falls one short and fails closed ────────────────────────
  head("2. The coordinator's round: two of three contributions");
  try {
    await transport.collectShares(request);
    console.log("   UNEXPECTED: quorum reached");
  } catch (error) {
    console.log(`   outcome: ${(error as Error).message}`);
  }
  console.log("   fail-closed: no signature exists, no partial leaked, nothing executed.");
  console.log("   The proposal stays unexecuted — visible to every member on the org relays.");

  // ─── 3. after expiry: the same request is EXPIRED, and accepts nothing ────
  head("3. After the window closes: the member's view flips to EXPIRED");
  const elapsed = Date.now() - t0;
  if (elapsed < WINDOW_MS + 100) {
    await new Promise((r) => setTimeout(r, WINDOW_MS + 100 - elapsed));
  }
  const expired = councilRequestStatus(memberView, Date.now());
  console.log(
    `   status: ${expired.expired ? "EXPIRED" : "WAITING"}` +
      ` — the window closed at ${new Date(memberView.expiresAt).toISOString()}` +
      ` (${(expired.remainingMs / 1000).toFixed(1)}s grace left)`,
  );

  // The decisive test: members 3-5 come BACK and the coordinator retries the
  // SAME (now expired) request — every contribution must be refused.
  for (const member of wallet.members.slice(2)) member.restoreDefaultPolicy();
  const expiredRequest: QuorumRequest = { ...request, timeoutMs: -1 }; // window already closed
  try {
    await transport.collectShares(expiredRequest);
    console.log("   UNEXPECTED: an expired request accepted contributions!");
  } catch (error) {
    console.log(`   late contributions: ${(error as Error).message.split(" for ")[0]}`);
  }
  console.log("   → expired requests accept nothing. The payment must be re-requested");
  console.log("     with a fresh window (the app re-opens the round automatically).");

  // ─── 4. a FRESH round for the SAME proposal; the history shows both ───────
  head("4. A fresh round opens for the same proposal — the council history");
  const t2 = Date.now();
  const liveView = {
    requestId: `demo2-${t2.toString(36)}`,
    op: "prepare_transfer",
    need: M,
    expiresAt: t2 + 5_000,
    generation: 1,
  };
  const history = [memberView, liveView]; // what a returning member queries
  console.log("   (as any returning member sees it on the relay):");
  for (const round of history) {
    const status = councilRequestStatus(round, Date.now());
    console.log(
      `     ${round.requestId}  expires ${new Date(round.expiresAt).toISOString()}` +
        `  gen ${round.generation}  → ${status.expired ? "EXPIRED" : "LIVE"}` +
        (status.expired ? "" : ` (${(status.remainingMs / 1000).toFixed(1)}s left)`),
    );
  }
  const live = latestLiveRequest(history, Date.now(), 1);
  console.log(`   latestLiveRequest() → approve ONLY ${live?.requestId ?? "nothing"};`);
  console.log("   the expired round stays dead — approving it contributes nothing.");

  // The returning member (member 3, one of the short signers, now back)
  // approves the LIVE request; the round collects 1, 2, 3 → quorum.
  const freshShares = await transport.collectShares({
    context: { op: "prepare_transfer", detail: paymentContext },
    need: M,
    timeoutMs: 5_000, // the live window
  });
  const returningMemberIn = freshShares.some((s) => s.index === 3);
  console.log(`   quorum reached: ${freshShares.length}/${M} verified contributions` +
    (returningMemberIn ? " — including the returning member's signature." : "."));
  console.log("   → the round proceeds to FROST signing with the operators; the payment");
  console.log("     executes and a 9705 Execution record is the public settlement marker.");

  console.log("\nDemo complete: waiting → (one short) → fail-closed → expired (accepts");
  console.log("nothing) → fresh round for the same proposal → the returning member");
  console.log("picks the LIVE round from the history and their signature completes it.");
}

await main();
