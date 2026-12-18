import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, chmod as chmodAsync, mkdir as mkdirAsync, rm as rmAsync, writeFile as writeFileAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { promptFromText, turnFailure } from "@niwa-labs/harness";
import type { LifeEvent, SessionId } from "@niwa-labs/harness";

import {
  CODEX_RATE_LIMIT_SOURCE,
  CodexRateLimitCache,
  codexControl,
  unixSecondsToResetMs,
} from "../src/control.ts";
import type { CodexSessionControl } from "../src/control.ts";
import { incomingOf } from "../src/incoming.ts";
import { readFrame } from "../src/protocol/index.ts";

// Captured protocol fixture proving `resetsAt` is Unix seconds while `emittedAtMs` is Unix ms.
const CAPTURED_LINES = readFileSync(
  new URL("./fixtures/codex-app-server/captured.jsonl", import.meta.url),
  "utf8",
)
  .split("\n")
  .filter((line) => line !== "");

const NOW_SEC = 1_795_200_000;
const NOW_MS = NOW_SEC * 1000;

describe("Codex Unix-seconds reset conversion", () => {
  test("pins units against captured protocol fixture and converts seconds -> ms exactly once", () => {
    const rateLine = CAPTURED_LINES.find((line) => line.includes('"account/rateLimits/updated"'));
    expect(rateLine).toBeDefined();
    const frame = readFrame(rateLine!);
    expect(frame.kind).toBe("notification");
    if (frame.kind !== "notification") return;
    const incoming = incomingOf(frame.notification);
    expect(incoming.kind).toBe("rate-limits");
    if (incoming.kind !== "rate-limits") return;

    const resetsAtSec = incoming.snapshot.primary?.resetsAtSec;
    expect(resetsAtSec).toBe(1_795_347_625);
    expect(incoming.emittedAtMs).toBe(1_795_130_681_743);
    expect(unixSecondsToResetMs(resetsAtSec, incoming.emittedAtMs!)).toBe(1_795_347_625_000);
  });

  test("rejects non-finite, fractional, relative, ms-scaled, past, and over-horizon values", () => {
    expect(unixSecondsToResetMs(undefined, NOW_MS)).toBeUndefined();
    expect(unixSecondsToResetMs(Number.NaN, NOW_MS)).toBeUndefined();
    expect(unixSecondsToResetMs(Number.POSITIVE_INFINITY, NOW_MS)).toBeUndefined();
    expect(unixSecondsToResetMs(NOW_SEC + 60.5, NOW_MS)).toBeUndefined();
    // Relative seconds (< 2020)
    expect(unixSecondsToResetMs(300, NOW_MS)).toBeUndefined();
    // Already milliseconds (> 2100 in seconds) — prevents double *1000 bug
    expect(unixSecondsToResetMs((NOW_SEC + 300) * 1000, NOW_MS)).toBeUndefined();
    // Past / now
    expect(unixSecondsToResetMs(NOW_SEC, NOW_MS)).toBeUndefined();
    expect(unixSecondsToResetMs(NOW_SEC - 10, NOW_MS)).toBeUndefined();
    // Implausibly far future (> 35d default horizon)
    expect(unixSecondsToResetMs(NOW_SEC + 60 * 60 * 24 * 60, NOW_MS)).toBeUndefined();
    // Valid future timestamp
    expect(unixSecondsToResetMs(NOW_SEC + 180, NOW_MS)).toBe((NOW_SEC + 180) * 1000);
  });
});

describe("CodexRateLimitCache", () => {
  test("never uses a future reset from a healthy window", () => {
    const cache = new CodexRateLimitCache();
    cache.record(
      {
        limitId: "codex",
        primary: { usedPercent: 15, resetsAtSec: NOW_SEC + 600 },
        secondary: { usedPercent: 99, resetsAtSec: NOW_SEC + 3600 },
        individualLimit: { limit: "100", used: "40", remainingPercent: 60, resetsAtSec: NOW_SEC + 7200 },
      },
      NOW_MS,
    );

    const bare = turnFailure("rate-limit", { code: "rateLimitExceeded" });
    expect(cache.enrichFailure(bare, "gpt-5-codex", NOW_MS + 1000)).toEqual(bare);
  });

  test("uses exhausted primary/secondary windows and chooses latest reset when both are exhausted", () => {
    const cache = new CodexRateLimitCache();
    cache.record(
      {
        limitId: "codex",
        primary: { usedPercent: 100, resetsAtSec: NOW_SEC + 600 },
        secondary: { usedPercent: 100, resetsAtSec: NOW_SEC + 7200 },
      },
      NOW_MS,
    );

    const enriched = cache.enrichFailure(
      turnFailure("rate-limit", { code: "rateLimitExceeded" }),
      "gpt-5-codex",
      NOW_MS + 10_000,
    );
    expect(enriched).toEqual({
      kind: "rate-limit",
      code: "rateLimitExceeded",
      retryAfterMs: 7_190_000,
      limit: {
        class: "quota",
        scope: "account",
        resetAtMs: (NOW_SEC + 7200) * 1000,
        observedAtMs: NOW_MS,
        source: CODEX_RATE_LIMIT_SOURCE,
        limitId: "codex",
        confidence: "verified",
      },
    });
  });

  test("ignores healthy secondary window even when primary is exhausted", () => {
    const cache = new CodexRateLimitCache();
    cache.record(
      {
        limitId: "codex",
        primary: { usedPercent: 100, resetsAtSec: NOW_SEC + 300 },
        secondary: { usedPercent: 40, resetsAtSec: NOW_SEC + 86_400 },
      },
      NOW_MS,
    );

    const enriched = cache.enrichFailure(
      turnFailure("rate-limit", { code: "httpConnectionFailed:429" }),
      undefined,
      NOW_MS,
    );
    expect(enriched.retryAfterMs).toBe(300_000);
    expect(enriched.limit?.resetAtMs).toBe((NOW_SEC + 300) * 1000);
  });

  test("handles exhausted individualLimit, spendControlReached, and rateLimitReachedType scopes", () => {
    const cache = new CodexRateLimitCache();
    cache.record(
      {
        limitId: "spend-1",
        normalModelSlug: "gpt-5-codex",
        individualLimit: { limit: "50", used: "50", remainingPercent: 0, resetsAtSec: NOW_SEC + 1800 },
        spendControlReached: true,
        rateLimitReachedType: "workspace_member_usage_limit_reached",
      },
      NOW_MS,
    );

    const enriched = cache.enrichFailure(
      turnFailure("quota", { code: "usageLimitExceeded" }),
      "gpt-5-codex",
      NOW_MS + 5_000,
    );
    expect(enriched).toEqual({
      kind: "quota",
      code: "usageLimitExceeded",
      retryAfterMs: 1_795_000,
      limit: {
        class: "quota",
        scope: "account",
        resetAtMs: (NOW_SEC + 1800) * 1000,
        observedAtMs: NOW_MS,
        source: CODEX_RATE_LIMIT_SOURCE,
        limitId: "spend-1",
        confidence: "verified",
      },
    });

    // Credits depleted without a timed window still attaches untimed account quota scope (no guessed retryAfterMs).
    const creditsCache = new CodexRateLimitCache();
    creditsCache.record(
      {
        limitId: "ws-credits",
        rateLimitReachedType: "workspace_owner_credits_depleted",
      },
      NOW_MS,
    );
    const creditsFailure = creditsCache.enrichFailure(
      turnFailure("rate-limit", { code: "rateLimitExceeded" }),
      undefined,
      NOW_MS,
    );
    expect(creditsFailure.retryAfterMs).toBeUndefined();
    expect(creditsFailure.limit).toEqual({
      class: "quota",
      scope: "account",
      observedAtMs: NOW_MS,
      source: CODEX_RATE_LIMIT_SOURCE,
      limitId: "ws-credits",
      confidence: "verified",
    });
  });

  test("matches normalModelSlug when present and never leaks across unrelated models", () => {
    const cache = new CodexRateLimitCache();
    cache.record(
      {
        limitId: "codex_model",
        normalModelSlug: "gpt-5-codex",
        primary: { usedPercent: 100, resetsAtSec: NOW_SEC + 900 },
      },
      NOW_MS,
    );

    const matched = cache.enrichFailure(
      turnFailure("rate-limit", { code: "rateLimitExceeded" }),
      "GPT-5-Codex",
      NOW_MS,
    );
    expect(matched.retryAfterMs).toBe(900_000);
    expect(matched.limit?.scope).toBe("model");

    const mismatched = turnFailure("rate-limit", { code: "rateLimitExceeded" });
    expect(cache.enrichFailure(mismatched, "gpt-5-mini", NOW_MS)).toEqual(mismatched);
    expect(cache.enrichFailure(mismatched, undefined, NOW_MS)).toEqual(mismatched);
  });

  test("falls back when competing buckets are ambiguous", () => {
    const cache = new CodexRateLimitCache();
    cache.record(
      { limitId: "bucket-a", primary: { usedPercent: 100, resetsAtSec: NOW_SEC + 60 } },
      NOW_MS,
    );
    cache.record(
      { limitId: "bucket-b", primary: { usedPercent: 100, resetsAtSec: NOW_SEC + 3600 } },
      NOW_MS,
    );

    const bare = turnFailure("rate-limit", { code: "rateLimitExceeded" });
    expect(cache.enrichFailure(bare, "gpt-5-codex", NOW_MS)).toEqual(bare);
  });

  test("accepts late update to extend existing reset, clears when healthy, and rejects stale/expired entries", () => {
    const cache = new CodexRateLimitCache({ maxStaleMs: 60_000 });
    cache.record(
      { limitId: "codex", primary: { usedPercent: 100, resetsAtSec: NOW_SEC + 120 } },
      NOW_MS,
      NOW_MS,
    );
    // Out-of-order older emittedAtMs is ignored.
    cache.record(
      { limitId: "codex", primary: { usedPercent: 100, resetsAtSec: NOW_SEC + 999 } },
      NOW_MS + 1000,
      NOW_MS - 5000,
    );
    expect(cache.resolve(undefined, NOW_MS + 1000)?.limit.resetAtMs).toBe((NOW_SEC + 120) * 1000);

    // Newer matching late update extends the reset deadline.
    cache.record(
      { limitId: "codex", primary: { usedPercent: 100, resetsAtSec: NOW_SEC + 300 } },
      NOW_MS + 2000,
      NOW_MS + 2000,
    );
    expect(cache.resolve(undefined, NOW_MS + 2000)?.limit.resetAtMs).toBe((NOW_SEC + 300) * 1000);

    // Past maxStaleMs -> rejected as stale.
    expect(cache.resolve(undefined, NOW_MS + 2000 + 61_000)).toBeUndefined();

    // Past resetAtMs -> expired.
    const longCache = new CodexRateLimitCache({ maxStaleMs: 600_000 });
    longCache.record(
      { limitId: "codex", primary: { usedPercent: 100, resetsAtSec: NOW_SEC + 30 } },
      NOW_MS,
    );
    expect(longCache.resolve(undefined, (NOW_SEC + 30) * 1000)).toBeUndefined();

    // Subsequent healthy update clears the exhausted bucket.
    cache.record(
      { limitId: "codex", primary: { usedPercent: 20, resetsAtSec: NOW_SEC + 300 } },
      NOW_MS + 3000,
      NOW_MS + 3000,
    );
    expect(cache.resolve(undefined, NOW_MS + 3000)).toBeUndefined();

    // Stale emittedAtMs on arrival is dropped.
    cache.record(
      { limitId: "stale-bucket", primary: { usedPercent: 100, resetsAtSec: NOW_SEC + 300 } },
      NOW_MS + 10_000,
      NOW_MS - 120_000,
    );
    expect(cache.resolve(undefined, NOW_MS + 10_000)).toBeUndefined();
  });

  test("clears cache and advances epoch on auth change", () => {
    const cache = new CodexRateLimitCache();
    expect(cache.epoch).toBe(0);
    cache.record(
      { limitId: "codex", primary: { usedPercent: 100, resetsAtSec: NOW_SEC + 600 } },
      NOW_MS,
    );
    expect(cache.resolve(undefined, NOW_MS)).toBeDefined();

    cache.clearOnAuthChange();
    expect(cache.epoch).toBe(1);
    expect(cache.resolve(undefined, NOW_MS)).toBeUndefined();
  });

  test("does not enrich non-limit failures such as auth or context-limit", () => {
    const cache = new CodexRateLimitCache();
    cache.record(
      { limitId: "codex", primary: { usedPercent: 100, resetsAtSec: NOW_SEC + 600 } },
      NOW_MS,
    );
    const authErr = turnFailure("auth", { code: "unauthorized" });
    expect(cache.enrichFailure(authErr, undefined, NOW_MS)).toEqual(authErr);
  });
});

describe("codexControl live rateLimits integration", () => {
  const disposables: CodexSessionControl[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(disposables.splice(0).map((c) => c.dispose()));
    await Promise.all(tempDirs.splice(0).map((d) => rmAsync(d, { recursive: true, force: true })));
  });

  async function makeFakeCodexBinary(dir: string): Promise<string> {
    const framesPath = fileURLToPath(new URL("./fixtures/codex-frames.ts", import.meta.url));
    const script = `#!/usr/bin/env bun
import { turnStarted } from ${JSON.stringify(framesPath)};
const THREAD = "11111111-2222-3333-4444-555555555555";
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
const notify = (method, params) => send({ method, params });
let turns = 0;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { userAgent: "fake-codex" } });
    } else if (msg.method === "thread/start") {
      send({ id: msg.id, result: { thread: { id: THREAD }, model: "gpt-5-codex" } });
    } else if (msg.method === "turn/start") {
      turns += 1;
      const turnId = "turn-" + turns;
      send({ id: msg.id, result: { turn: { id: turnId } } });
      notify("turn/started", turnStarted(THREAD, turnId).params);
      const resetSec = Math.floor(Date.now() / 1000) + 180;
      if (turns === 1) {
        notify("account/rateLimits/updated", {
          rateLimits: {
            limitId: "codex",
            limitName: null,
            normalModelSlug: "gpt-5-codex",
            primary: { usedPercent: 100, resetsAt: resetSec, windowDurationMins: 300 },
            secondary: null,
            credits: null,
            individualLimit: null,
            spendControlReached: null,
            planType: "plus",
            rateLimitReachedType: "rate_limit_reached",
          },
        });
        notify("turn/completed", {
          threadId: THREAD,
          turn: {
            id: turnId,
            items: [],
            status: "failed",
            error: { message: "rate limit exceeded", codexErrorInfo: "rateLimitExceeded" },
          },
        });
      } else if (turns === 2) {
        notify("account/updated", { authMode: "apikey", planType: "enterprise" });
        notify("turn/completed", {
          threadId: THREAD,
          turn: {
            id: turnId,
            items: [],
            status: "failed",
            error: { message: "429 after auth switch", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } },
          },
        });
      }
    }
  }
});
`;
    const binPath = join(dir, "fake-codex");
    await writeFileAsync(binPath, script, "utf8");
    await chmodAsync(binPath, 0o755);
    return binPath;
  }

  function collectTurns(control: CodexSessionControl, id: SessionId, count: number): Promise<LifeEvent[]> {
    return (async () => {
      const events: LifeEvent[] = [];
      let ended = 0;
      for await (const event of control.life(id)) {
        events.push(event);
        if (event.kind === "turn-ended" && ++ended >= count) break;
      }
      return events;
    })();
  }

  test("enriches rateLimitExceeded from live account/rateLimits/updated and clears cache on account/updated", async () => {
    const dir = await mkdtemp(join(tmpdir(), "niwa-codex-rate-limits-"));
    tempDirs.push(dir);
    await mkdirAsync(join(dir, "home"), { recursive: true });
    const binary = await makeFakeCodexBinary(dir);

    const control = codexControl({ harness: "codex-test", binary, home: join(dir, "home") });
    disposables.push(control);

    const started = await control.start({ prompt: promptFromText("turn one"), cwd: dir });
    const watched = collectTurns(control, started.session, 2);

    // Wait briefly for turn 1 to finish before sending turn 2.
    const firstTurnDone = async () => {
      for (let i = 0; i < 100; i += 1) {
        if ((await control.state(started.session)) === "idle") return;
        await Bun.sleep(20);
      }
    };
    await firstTurnDone();
    await control.send(started.session, "turn two");

    const events = await watched;
    const ended = events.filter((e): e is Extract<LifeEvent, { kind: "turn-ended" }> => e.kind === "turn-ended");
    expect(ended).toHaveLength(2);

    // Turn 1: enriched from exhausted account/rateLimits/updated.
    expect(ended[0]!.outcome).toBe("failed");
    expect(ended[0]!.failure?.kind).toBe("rate-limit");
    expect(ended[0]!.failure?.code).toBe("rateLimitExceeded");
    expect(ended[0]!.failure?.retryAfterMs).toBeGreaterThan(150_000);
    expect(ended[0]!.failure?.retryAfterMs).toBeLessThanOrEqual(185_000);
    expect(ended[0]!.failure?.limit).toMatchObject({
      class: "quota",
      scope: "model",
      source: CODEX_RATE_LIMIT_SOURCE,
      limitId: "codex",
      confidence: "verified",
    });

    // Turn 2: account/updated cleared cache, so 429 falls back cleanly without stale retryAfterMs/limit.
    expect(ended[1]!.outcome).toBe("failed");
    expect(ended[1]!.failure).toEqual({ kind: "rate-limit", code: "httpConnectionFailed:429", delivery: "delivered" });
  });
});
