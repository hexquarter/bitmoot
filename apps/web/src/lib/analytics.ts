// PostHog product analytics. The SDK is dynamically imported so builds without
// configuration ship none of its weight, and produce no network traffic.

// Tolerant of non-Vite runtimes (node test runners): import.meta.env may not exist.
const viteEnv = (import.meta as { env?: Record<string, string | undefined> }).env ?? {};
const apiKey = viteEnv.VITE_POSTHOG_KEY?.trim() || null;
const apiHost = viteEnv.VITE_POSTHOG_HOST?.trim() || null;

type PostHog = typeof import("posthog-js")["default"];

let client: PostHog | null = null;
let enabled = false;
let pendingIdentity: { distinctId: string; properties?: Record<string, unknown> } | null = null;
let pendingReset = false;
type LogLevel = "info" | "warn" | "error";
type LogProperties = NonNullable<Parameters<PostHog["logger"]["info"]>[1]>;
const pendingLogs: Array<{ level: LogLevel; message: string; properties?: LogProperties }> = [];
const pendingEvents: Array<{ event: string; properties?: Record<string, unknown> }> = [];

function writeLog(level: LogLevel, message: string, properties?: LogProperties): void {
  client?.logger[level](message, properties);
}

function flushPendingLogs(): void {
  for (const log of pendingLogs.splice(0)) writeLog(log.level, log.message, log.properties);
}

function flushPendingEvents(): void {
  for (const item of pendingEvents.splice(0)) client?.capture(item.event, item.properties);
}

function applyPendingIdentity(): void {
  if (!client) return;
  if (pendingReset) {
    client.reset();
    pendingReset = false;
  }
  if (pendingIdentity) {
    client.identify(pendingIdentity.distinctId, pendingIdentity.properties);
    pendingIdentity = null;
  }
}

export function initAnalytics(): void {
  if (!apiKey || !apiHost) {
    if (import.meta.env.DEV) {
      const missingVariable = !apiKey ? "VITE_POSTHOG_KEY" : "VITE_POSTHOG_HOST";
      throw new Error(
        `${missingVariable} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${missingVariable} is configured`,
      );
    }
    return;
  }

  if (enabled) return;
  enabled = true;
  void import("posthog-js")
    .then((posthog) => {
      posthog.default.init(apiKey, {
        api_host: apiHost,
        // SPA: capture $pageview on pushState/replaceState navigations instead of
        // full page loads.
        capture_pageview: "history_change",
        capture_pageleave: true,
        capture_exceptions: true,
        logs: {
          serviceName: "bitmoot-web",
          environment: import.meta.env.MODE,
        },
      });
      client = posthog.default;
      applyPendingIdentity();
      flushPendingLogs();
      flushPendingEvents();
      logPostHog("info", "PostHog log capture initialized", { runtime: "browser" });
    })
    .catch(() => {
      enabled = false;
      pendingLogs.length = 0;
      pendingEvents.length = 0;
    });
}

export function captureEvent(event: string, properties?: Record<string, unknown>): void {
  if (client) {
    client.capture(event, properties);
    return;
  }
  if (enabled) pendingEvents.push({ event, properties });
}

export function logPostHog(
  level: LogLevel,
  message: string,
  properties?: LogProperties,
): void {
  if (client) {
    writeLog(level, message, properties);
    return;
  }
  if (enabled) pendingLogs.push({ level, message, properties });
}

export function identifyUser(distinctId: string, properties?: Record<string, unknown>): void {
  pendingIdentity = { distinctId, properties };
  applyPendingIdentity();
}

export function resetIdentity(): void {
  pendingIdentity = null;
  pendingReset = true;
  applyPendingIdentity();
}
