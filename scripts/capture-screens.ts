/**
 * Captures the docs' product screenshots by walking the real UI headlessly:
 * sign in with a fresh nsec, create an org, and photograph every step of the
 * governance + treasury journey. Run: npx tsx scripts/capture-screens.ts
 * (dev server must be running; output goes to src/assets/docs/*.png)
 */
import { chromium } from "playwright";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { mkdirSync } from "node:fs";

const BASE = process.env.DOCS_SHOT_BASE ?? "http://localhost:5175";
const OUT = "src/assets/docs";
mkdirSync(OUT, { recursive: true });

const sk = generateSecretKey();
const nsec = nip19.nsecEncode(sk);
console.log("session npub:", nip19.npubEncode(getPublicKey(sk)).slice(0, 16) + "…");

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const shots: string[] = [];
async function shot(name: string) {
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${OUT}/${name}.png` });
  shots.push(name);
  console.log("captured", name);
}
async function tryShot(name: string, fn: () => Promise<void>) {
  try { await fn(); await shot(name); } catch (e) { console.log("SKIP", name, String(e).slice(0, 90)); }
}

// 1 — sign in with the recovery key (behind the "Advanced sign-in" toggle)
await page.goto(`${BASE}/auth`, { waitUntil: "networkidle" });
await page.getByRole("button", { name: /advanced sign-in/i }).click();
await page.getByPlaceholder("nsec1…").fill(nsec);
await page.getByRole("button", { name: /use recovery key/i }).click();
await page.waitForURL(/\/app/, { timeout: 20_000 });

// 2 — onboarding: the create form (hosted journey step 1)
await tryShot("01-create-org", async () => {
  await page.getByRole("button", { name: /start a group/i }).first().click();
  await page.getByPlaceholder("Plebs Label").fill("Northstar Club");
  await page.getByPlaceholder(/music co-op/i).fill("An investment club with a 3-of-5 council.");
  // DKG wallet: every founding member is a key holder — no seed ever.
  // NOTE: both wallet toggle buttons match /no seed ever/i (accessible-name
  // quirk) — match #0 is Standard, #1 is Advanced.
  await page.getByRole("button", { name: /no seed ever/i }).nth(1).click();
  await page.locator("input[type=number]").first().fill("3");
  const councilNpubs = [1, 2, 3, 4].map((i) => nip19.npubEncode(getPublicKey(generateSecretKey()))).join(", ");
  await page.getByPlaceholder("npub1…, npub1…").first().fill(councilNpubs);
});

// 3 — create the org (starts the founding ceremony) and capture the result
await tryShot("02-ceremony", async () => {
  await page.getByRole("button", { name: /create organization/i }).first().click();
  await page.waitForTimeout(3_500);
});

// 4 — the app surfaces; treasury first (the ceremony panel lives there)
for (const [name, segment] of [
  ["03-treasury", "treasury"],
  ["04-proposals", "proposals"],
  ["05-members", "members"],
  ["06-payments", "payments"],
  ["07-feed", "feed"],
] as const) {
  await tryShot(name, async () => {
    await page.goto(`${BASE}/app/${segment}`, { waitUntil: "networkidle" });
  });
}

// 5 — mobile view of the docs (nav collapsed)
const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
await mobile.goto(`${BASE}/docs`, { waitUntil: "networkidle" });
await mobile.getByRole("button", { name: /toggle documentation menu/i }).click();
await mobile.waitForTimeout(600);
await mobile.screenshot({ path: `${OUT}/08-docs-mobile.png` });
shots.push("08-docs-mobile");
console.log("captured 08-docs-mobile");

await browser.close();
console.log("done:", shots.join(", "));
