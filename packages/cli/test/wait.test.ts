import { describe, expect, test } from "bun:test";

import type { NiwaApi } from "@niwa-labs/client";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  WaitUsage,
  builtinHelp,
  parseDurationMs,
  parseWaitArgs,
  renderOverview,
  run,
  runWithApi,
  wait,
} from "@niwa-labs/cli";

interface RecordedCall {
  readonly action: string;
  readonly input: unknown;
  readonly signal?: AbortSignal;
}

function mockApi(
  handler: (action: string, input: unknown, opts?: { signal?: AbortSignal }) => Promise<unknown> | unknown,
): { api: NiwaApi; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const api = {
    call: async (action: string, input: unknown, opts?: { signal?: AbortSignal }) => {
      calls.push({ action, input, signal: opts?.signal });
      return await handler(action, input, opts);
    },
    describe: async () => ({ actions: [], types: [] }),
    close: async () => {},
  } as unknown as NiwaApi;
  return { api, calls };
}

describe("niwa wait duration and argument parsing", () => {
  test("parseDurationMs supports plain seconds, suffixed units, and zero", () => {
    expect(parseDurationMs("0")).toBe(0);
    expect(parseDurationMs("0s")).toBe(0);
    expect(parseDurationMs("0ms")).toBe(0);
    expect(parseDurationMs("30")).toBe(30_000);
    expect(parseDurationMs("1.5s")).toBe(1_500);
    expect(parseDurationMs("500ms")).toBe(500);
    expect(parseDurationMs("5m")).toBe(300_000);
    expect(parseDurationMs("2h")).toBe(7_200_000);
    expect(parseDurationMs("1d")).toBe(86_400_000);

    expect(() => parseDurationMs("")).toThrow(WaitUsage);
    expect(() => parseDurationMs("-5s")).toThrow(WaitUsage);
    expect(() => parseDurationMs("10w")).toThrow(WaitUsage);
    expect(() => parseDurationMs("abc")).toThrow(WaitUsage);
    expect(() => parseDurationMs("999999d")).toThrow(WaitUsage);
  });

  test("parseWaitArgs parses multiple targets, options, and rejects unknown prefixes", () => {
    const parsed = parseWaitArgs(
      ["s-abc123", "m_mission1", "run-xyz", "req-999", "--timeout", "5m", "--cursor", "12", "--channel", "review", "--ignore-requests", "--json"],
      false,
    );
    expect(parsed).toEqual({
      targets: [
        { id: "s-abc123", kind: "session" },
        { id: "m_mission1", kind: "mission" },
        { id: "run-xyz", kind: "run" },
        { id: "req-999", kind: "request" },
      ],
      timeoutMs: 300_000,
      cursor: 12,
      channel: "review",
      ignoreRequests: true,
      json: true,
    });

    const defaults = parseWaitArgs(["s-1"], false);
    expect(defaults.timeoutMs).toBe(DEFAULT_WAIT_TIMEOUT_MS);
    expect(defaults.ignoreRequests).toBe(false);
    expect(defaults.json).toBe(false);

    expect(() => parseWaitArgs([], false)).toThrow(WaitUsage);
    expect(() => parseWaitArgs(["task-123"], false)).toThrow(/unsupported target id/);
    expect(() => parseWaitArgs(["s-1", "--cursor", "-1"], false)).toThrow(/non-negative integer/);
  });

  test("wait help is registered in overview and offline help", async () => {
    expect(renderOverview()).toContain("wait <id...> [options]");
    expect(builtinHelp("wait")).toContain("niwa wait <id...>");
    const offlineHelp = await run(
      { home: "/nonexistent/niwa-home", command: "wait", args: ["--help"], json: false },
      () => {},
    );
    expect(offlineHelp.code).toBe(0);
    expect(offlineHelp.output).toContain("Target ID prefixes:");
  });
});

describe("niwa wait target routing", () => {
  test("routes s-... to session.turn-wait with full timeout (no 30s cap) and handles waiting-input, idle, completed, and timeout", async () => {
    const { api, calls } = mockApi((action, input) => {
      expect(action).toBe("session.turn-wait");
      const req = input as { session: string; timeoutMs: number };
      if (req.session === "s-done") return { status: "completed", value: "all tests pass" };
      if (req.session === "s-long") return { status: "completed", value: "x".repeat(400) };
      if (req.session === "s-ask") {
        return {
          status: "waiting-input",
          session: "s-ask",
          elapsedMs: 12,
          requests: [{ id: "req-42", question: "session.reverse", title: "Approve Bash", kind: "permission", to: { kind: "owner" } }],
          hint: "answer req-42",
        };
      }
      if (req.session === "s-idle") return { status: "idle", session: "s-idle", state: "idle", lastActivityAt: 100, hint: "idle" };
      return { status: "still-running", session: req.session, elapsedMs: 500, lastActivityAt: 100, hint: "retry" };
    });

    const done = await wait(api, ["s-done", "--timeout", "5m"], true);
    expect(calls[0]?.input).toEqual({ session: "s-done", timeoutMs: 300_000 });
    expect(done.result).toMatchObject({
      target: "s-done",
      kind: "session",
      status: "completed",
      summary: "session s-done completed: all tests pass",
    });

    // Long session output includes total char count and explicit session.read retrieval pointer (no silent truncation).
    const longRes = await wait(api, ["s-long"], false);
    expect(longRes.result.summary).toContain("400 chars");
    expect(longRes.result.summary).toContain("niwa session.read --session s-long --mode full");

    const askRes = await wait(api, ["s-ask", "--timeout", "0"], true);
    expect(askRes.result).toMatchObject({
      target: "s-ask",
      kind: "session",
      status: "waiting-input",
    });
    expect(askRes.result.summary).toContain("req-42");
    expect(askRes.result.summary).toContain("Approve Bash");

    const idleRes = await wait(api, ["s-idle"], true);
    expect(idleRes.result.status).toBe("idle");

    const timeoutRes = await wait(api, ["s-slow", "--timeout", "0"], true);
    expect(timeoutRes.result.status).toBe("timeout");
  });

  test("routes m_... via swarm.status head when --cursor omitted and returns immediately on attention or terminal state", async () => {
    let statusPayload: Record<string, unknown> = { id: "m_1", state: "running", boardSeq: 7, attention: false, attentionCount: 0 };
    const { api, calls } = mockApi((action, input) => {
      if (action === "swarm.status") return statusPayload;
      if (action === "swarm.wait") {
        const req = input as { mission: string; since: number; channel?: string; timeoutMs: number };
        expect(req.timeoutMs).toBeLessThanOrEqual(3_600_000);
        return {
          mission: req.mission,
          state: "messages",
          items: [{ seq: 8, author: "worker-1", preview: "done" }],
          through: 8,
          head: 8,
          more: false,
        };
      }
      throw new Error(`unexpected action ${action}`);
    });

    // Without --cursor: reads boardSeq=7 from swarm.status and passes full 2m timeout to swarm.wait.
    const woken = await wait(api, ["m_1", "--timeout", "2m", "--channel", "main"], true);
    expect(calls[0]).toMatchObject({ action: "swarm.status", input: { mission: "m_1" } });
    expect(calls[1]).toMatchObject({ action: "swarm.wait", input: { mission: "m_1", since: 7, channel: "main", timeoutMs: 120_000 } });
    expect(woken.result).toMatchObject({ target: "m_1", kind: "mission", status: "messages" });
    expect(woken.result.summary).toContain("1 new message(s) through #8");

    // Attention already open -> returns immediately without calling swarm.wait.
    calls.length = 0;
    statusPayload = { id: "m_1", state: "running", boardSeq: 9, attention: true, attentionCount: 2 };
    const attn = await wait(api, ["m_1"], true);
    expect(calls.map((c) => c.action)).toEqual(["swarm.status"]);
    expect(attn.result).toMatchObject({ target: "m_1", kind: "mission", status: "attention" });

    // Terminal mission -> returns immediately without calling swarm.wait.
    calls.length = 0;
    statusPayload = { id: "m_1", state: "completed", boardSeq: 10, attention: false, attentionCount: 0 };
    const terminal = await wait(api, ["m_1"], true);
    expect(calls.map((c) => c.action)).toEqual(["swarm.status"]);
    expect(terminal.result).toMatchObject({ target: "m_1", kind: "mission", status: "completed" });

    // Explicit --cursor skips swarm.status and uses since directly.
    calls.length = 0;
    const withCursor = await wait(api, ["m_1", "--cursor", "4", "--timeout", "5s"], true);
    expect(calls.map((c) => c.action)).toEqual(["swarm.wait"]);
    expect(calls[0]?.input).toEqual({ mission: "m_1", since: 4, timeoutMs: 5_000 });
    expect(withCursor.result.status).toBe("messages");
  });

  test("wakes immediately on swarm.wait attention and event states and forwards --ignore-requests", async () => {
    let mode: "attention" | "event" | "messages" = "attention";
    const { api, calls } = mockApi((action, input) => {
      if (action === "swarm.wait") {
        const req = input as Record<string, unknown>;
        if (mode === "attention") {
          return {
            mission: req["mission"],
            state: "attention",
            items: [],
            through: 5,
            head: 5,
            more: false,
            openRequests: [{ id: "req-42", title: "Approve rm -rf", kind: "permission" }],
          };
        }
        if (mode === "event") {
          return {
            mission: req["mission"],
            state: "event",
            items: [],
            through: 5,
            head: 5,
            more: false,
            events: [{ kind: "session-ended", member: "worker-1", summary: "worker-1 exited unexpectedly", at: 1 }],
          };
        }
        return {
          mission: req["mission"],
          state: "messages",
          items: [{ seq: 6, author: "worker-2", preview: "ok" }],
          through: 6,
          head: 6,
          more: false,
        };
      }
      throw new Error(`unexpected action ${action}`);
    });

    const a = await wait(api, ["m_2", "--cursor", "5", "--timeout", "5m"], true);
    expect(a.result).toMatchObject({ target: "m_2", kind: "mission", status: "attention" });
    expect(a.result.summary).toContain("req-42");
    expect(a.result.summary).toContain("Approve rm -rf");

    mode = "event";
    const e = await wait(api, ["m_2", "--cursor", "5", "--timeout", "5m"], true);
    expect(e.result).toMatchObject({ target: "m_2", kind: "mission", status: "event" });
    expect(e.result.summary).toContain("worker-1 exited unexpectedly");

    mode = "messages";
    calls.length = 0;
    const m = await wait(api, ["m_2", "--cursor", "5", "--ignore-requests", "--timeout", "5m"], true);
    expect(calls[0]?.input).toEqual({ mission: "m_2", since: 5, ignoreAttention: true, timeoutMs: 300_000 });
    expect(m.result.status).toBe("messages");
  });

  test("routes run-... to workflow.wait with positive timeoutMs even when --timeout 0", async () => {
    const { api, calls } = mockApi((action, input) => {
      expect(action).toBe("workflow.wait");
      const req = input as { run: string; timeoutMs: number };
      if (req.run === "run-paused") return { run: "run-paused", state: "paused", reason: "needs approval", requests: ["req-7"] };
      if (req.run === "run-done") return { run: "run-done", state: "finished", outcome: { status: "done" } };
      return { run: req.run, state: "running", waiting: "session s-1" };
    });

    const running = await wait(api, ["run-go", "--timeout", "0"], true);
    expect(calls[0]?.input).toEqual({ run: "run-go", timeoutMs: 1 });
    expect(running.result.status).toBe("timeout");

    const paused = await wait(api, ["run-paused", "--timeout", "30s"], true);
    expect(paused.result).toMatchObject({ target: "run-paused", kind: "run", status: "paused" });
    expect(paused.result.summary).toContain("req-7");

    const done = await wait(api, ["run-done"], true);
    expect(done.result).toMatchObject({ target: "run-done", kind: "run", status: "finished" });
  });

  test("routes req-... via request.get with journal watch and graceful polling fallback", async () => {
    // 1. Journal watch wakes as soon as search returns.
    let getCount = 0;
    const watched = mockApi((action) => {
      if (action === "request.get") {
        getCount += 1;
        return getCount === 1
          ? { id: "req-1", status: "open" }
          : { id: "req-1", status: "answered", answer: { ids: ["allow"] } };
      }
      if (action === "niwa.records.read") return { records: [], next: 42 };
      if (action === "niwa.records.search") return { records: [{ seq: 43, type: "request.answered" }], next: 44 };
      throw new Error(`unexpected ${action}`);
    });

    const resWatched = await wait(watched.api, ["req-1", "--timeout", "5s"], true);
    expect(resWatched.result).toMatchObject({ target: "req-1", kind: "request", status: "answered" });
    expect(watched.calls.some((c) => c.action === "niwa.records.search")).toBe(true);

    // 2. Fallback polling when journal search is denied/unavailable.
    let pollCount = 0;
    const polled = mockApi((action) => {
      if (action === "niwa.records.read") throw new Error("forbidden");
      if (action === "request.get") {
        pollCount += 1;
        return pollCount < 2 ? { id: "req-2", status: "open" } : { id: "req-2", status: "cancelled" };
      }
      throw new Error(`unexpected ${action}`);
    });

    const resPolled = await wait(polled.api, ["req-2", "--timeout", "2s"], true);
    expect(resPolled.result).toMatchObject({ target: "req-2", kind: "request", status: "cancelled" });
  });

  test("multi-target wait returns first wakeup and aborts remaining waiters cleanly through runWithApi", async () => {
    const signals = new Map<string, AbortSignal | undefined>();
    const { api } = mockApi(async (action, input, opts) => {
      const req = input as Record<string, unknown>;
      if (action === "session.turn-wait") {
        signals.set("session", opts?.signal);
        return await new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      if (action === "workflow.wait") {
        signals.set("run", opts?.signal);
        await Bun.sleep(25);
        return { run: String(req["run"]), state: "finished", outcome: { status: "done" } };
      }
      if (action === "swarm.status") {
        signals.set("mission", opts?.signal);
        return { id: String(req["mission"]), state: "running", boardSeq: 3, attention: false, attentionCount: 0 };
      }
      if (action === "swarm.wait") {
        signals.set("mission-wait", opts?.signal);
        return await new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      throw new Error(`unexpected ${action}`);
    });

    const cliRes = await runWithApi(
      api,
      { home: "/tmp/h", command: "wait", args: ["s-slow", "m_slow", "run-fast", "--timeout", "10s"], json: true },
      () => {},
    );
    expect(cliRes.code).toBe(0);
    const parsed = JSON.parse(cliRes.output) as { target: string; kind: string; status: string; summary: string; data: unknown; elapsedMs: number };
    expect(parsed).toMatchObject({
      target: "run-fast",
      kind: "run",
      status: "finished",
    });
    expect(typeof parsed.elapsedMs).toBe("number");
    expect(signals.get("session")?.aborted).toBe(true);
    expect(signals.get("mission-wait")?.aborted).toBe(true);

    // Text mode produces a concise readable single-line summary.
    const textRes = await runWithApi(
      api,
      { home: "/tmp/h", command: "wait", args: ["run-fast", "--timeout", "10s"], json: false },
      () => {},
    );
    expect(textRes.code).toBe(0);
    expect(textRes.output).toBe("[finished] run run-fast finished (done)");
  });
});
