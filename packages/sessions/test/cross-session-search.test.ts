import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";

import { timestamp } from "@niwa-labs/core";
import { LocatorSchema, NativeSessionIdSchema, harnessId, sessionId } from "@niwa-labs/harness";
import type {
  Harness,
  HarnessBinding,
  SessionControl,
  SessionFilter,
  SessionId,
  SessionInfo,
  SessionReading,
  SessionRecord,
  SessionSourceFingerprint,
} from "@niwa-labs/harness";
import { history } from "@niwa-labs/history";
import { historyList, historySearch } from "@niwa-labs/history/records";
import { HISTORY_ACCELERATOR, plugin } from "@niwa-labs/plugin";
import type { HistoryAcceleratorOffer } from "@niwa-labs/plugin";
import { createNiwa } from "@niwa-labs/testing";

import { sessionList, sessionSearch, sessionStart, sessions } from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "niwa-sessions-accel-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const at = (n: number) => LocatorSchema.parse(`L${String(n)}`);

function makeHarnessBinding(opts: {
  id: string;
  format: string;
  root: string;
  sessions: Array<{
    native: string;
    sourcePath: string;
    mtimeMs: number;
    size: number;
    title: string;
    cwd: string;
    updatedAt: number;
    records: SessionRecord[];
  }>;
}): { binding: HarnessBinding; listCalls: number } {
  const hid = harnessId(opts.id);
  const tracker = { listCalls: 0 };
  const instance: Harness = {
    id: hid,
    kind: opts.format as never,
    machine: "local" as never,
    home: opts.root,
    sides: {
      reading: { list: true, read: true, watch: false },
      control: {
        start: true,
        resume: false,
        send: false,
        interrupt: false,
        ask: false,
        structuredOutput: false,
        launch: { model: false, modes: ["auto"] },
      },
    },
  };
  const reading: SessionReading = {
    storageGroup: () => ({ root: opts.root, format: opts.format }),
    async probe(): Promise<SessionSourceFingerprint[]> {
      return opts.sessions.map((s) => ({
        native: NativeSessionIdSchema.parse(s.native),
        sourcePath: s.sourcePath,
        mtimeMs: s.mtimeMs,
        size: s.size,
      }));
    },
    async *list(filter?: SessionFilter): AsyncIterable<SessionInfo> {
      tracker.listCalls += 1;
      const wanted = filter?.natives === undefined ? undefined : new Set(filter.natives);
      for (const s of opts.sessions) {
        if (wanted !== undefined && !wanted.has(s.native)) continue;
        yield {
          id: sessionId(hid, s.native),
          title: s.title,
          cwd: s.cwd,
          startedAt: timestamp(s.updatedAt),
          updatedAt: timestamp(s.updatedAt),
        };
      }
    },
    async *read(id: SessionId): AsyncIterable<SessionRecord> {
      const found = opts.sessions.find((s) => s.native === id.native);
      if (found !== undefined) yield* found.records;
    },
    raw: async () => undefined,
    rawSchema: { parse: (v: unknown) => v } as never,
    coverage: async () => ({ status: "not-scanned" }),
  };
  const control: SessionControl = {
    async start() {
      return {
        session: sessionId(hid, opts.sessions[0]!.native),
      };
    },
    async resume() {
      throw new Error("not implemented");
    },
    async send() {
      throw new Error("not implemented");
    },
    async interrupt() {
      throw new Error("not implemented");
    },
    async ask() {
      throw new Error("not implemented");
    },
    async *life() {},
    async state() {
      return { running: false };
    },
  };
  return {
    binding: { instance, reading, control },
    get listCalls() {
      return tracker.listCalls;
    },
  };
}

test("sessions and history share SQLite metadata cache, cross-session FTS5 search, and HISTORY_ACCELERATOR offers", async () => {
  const cwd = makeTempDir();
  const claude = makeHarnessBinding({
    id: "claude-main",
    format: "claude",
    root: join(cwd, "claude"),
    sessions: [
      {
        native: "managed-c1",
        sourcePath: join(cwd, "claude", "managed-c1.jsonl"),
        mtimeMs: 5000,
        size: 120,
        title: "Managed Claude Session",
        cwd,
        updatedAt: 5000,
        records: [{ kind: "assistant", text: "Deployed shared_cache_token successfully", locator: at(1), incomplete: false, at: 5000 }],
      },
    ],
  });
  const ncode = makeHarnessBinding({
    id: "ncode-flash",
    format: "minimax",
    root: join(cwd, "minimax"),
    sessions: [
      {
        native: "unmanaged-n1",
        sourcePath: join(cwd, "minimax", "unmanaged-n1.db"),
        mtimeMs: 6000,
        size: 140,
        title: "Unmanaged Ncode Session",
        cwd,
        updatedAt: 6000,
        records: [{ kind: "user", text: "Review shared_cache_token in ncode", locator: at(1), incomplete: false, at: 6000 }],
      },
    ],
  });

  const acceleratorPlugin = plugin("mock-accel", (api) => {
    const offer: HistoryAcceleratorOffer = {
      id: "mock-cass",
      async coverage(groups) {
        const covered = new Map<string, Record<string, never>>();
        for (const g of groups) {
          if (g.format === "claude") covered.set(g.key, {});
        }
        return { groups: covered };
      },
      async search(req) {
        const cg = req.groups.find((g) => g.format === "claude");
        if (cg === undefined) return { hits: [] };
        return {
          hits: [
            {
              storageKey: cg.key,
              native: "managed-c1",
              sourcePath: join(cwd, "claude", "managed-c1.jsonl"),
              kind: "message",
              index: 0,
              snippet: "Deployed **shared_cache_token** successfully",
              content: "Deployed shared_cache_token successfully",
              title: "Managed Claude Session",
              cwd,
              at: 5000,
            },
          ],
        };
      },
    };
    api.offer(HISTORY_ACCELERATOR, offer);
  });

  const bindings = [claude.binding, ncode.binding];
  const home = makeTempDir();
  const host = createNiwa({ home });
  host.install(history({ harnesses: bindings }));
  host.install(sessions({ harnesses: bindings }));
  host.install(acceleratorPlugin);
  await host.serve();
  try {
    // Start one managed session on claude-main so session.search attributes its Niwa s-... id.
    const started = await host.call(sessionStart, { harness: "claude-main", prompt: "", cwd });

    // Cold session.list populates the shared SQLite metadata cache.
    const listed1 = await host.call(sessionList, { managedOnly: false });
    expect(listed1.total).toBe(2);
    expect(claude.listCalls).toBe(1);
    expect(ncode.listCalls).toBe(1);

    // Warm history.list reuses the exact same SQLite cache with zero extra disk list() calls!
    const hListed = await host.call(historyList, {});
    expect(hListed.sessions).toHaveLength(2);
    expect(claude.listCalls).toBe(1);
    expect(ncode.listCalls).toBe(1);

    // Cross-session session.search merges accelerator (claude) + native FTS5 (ncode) and attaches s-... id!
    const cross = await host.call(sessionSearch, { query: "shared_cache_token" });
    expect(cross.matches).toHaveLength(2);
    const managedHit = cross.matches.find((m) => m.session?.native === "managed-c1");
    const ncodeHit = cross.matches.find((m) => m.session?.native === "unmanaged-n1");
    expect(managedHit?.sessionId).toBe(started.session);
    expect(managedHit?.ref).toBe("claude-main managed-c1");
    expect(ncodeHit?.sessionId).toBeUndefined();
    expect(ncodeHit?.ref).toBe("ncode-flash unmanaged-n1");

    // Cross-session history.search also merges both harnesses cleanly.
    const hCross = await host.call(historySearch, { query: "shared_cache_token" });
    expect(hCross.matches.map((m) => `${m.session?.harness}:${m.session?.native}`).sort()).toEqual([
      "claude-main:managed-c1",
      "ncode-flash:unmanaged-n1",
    ]);

    // Single-session search stays 100% backward compatible (omits cross-session fields).
    const single = await host.call(sessionSearch, { session: started.session, query: "shared_cache_token" });
    expect(single.matches).toHaveLength(1);
    expect(single.matches[0]?.session).toBeUndefined();
    expect(single.matches[0]?.sessionId).toBeUndefined();

    // Combining session with cross-session filters is rejected.
    await expect(
      host.call(sessionSearch, { session: started.session, harness: "claude-main", query: "shared_cache_token" }),
    ).rejects.toThrow();
  } finally {
    await host.close();
  }
});
