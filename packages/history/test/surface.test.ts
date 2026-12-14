import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { recordId, seq, timestamp } from "@niwa-labs/core";
import type { PrincipalId, StoredRecord } from "@niwa-labs/core";
import { LocatorSchema, harnessId, sessionId, type Harness, type SessionReading } from "@niwa-labs/harness";
import type { HistoryAcceleratorOffer, PluginDb, PluginDbTransaction } from "@niwa-labs/plugin";
import { target, type Commit, type ReadContext } from "@niwa-labs/surface/contract";

import { HistoryIndex } from "../src/index-db.ts";
import { listSessions, searchSessions, type ReadingBinding } from "../src/read.ts";
import { HistorySessionPaused, HistorySessionSeen } from "../src/records.ts";
import { HISTORY_MIGRATIONS, HistoryStore } from "../src/store.ts";
import { createHistorySurface, historyUiModule } from "../src/surface.ts";
import historyUiBundle from "../src/ui/index.tsx";

function testStore(): { readonly store: HistoryStore; readonly client: PluginDb["client"] } {
  const sqlite = new Database(":memory:");
  for (const migration of HISTORY_MIGRATIONS) {
    if (migration.sql) sqlite.exec(migration.sql);
  }
  const client = drizzle(sqlite);
  const db: PluginDb = {
    migrate: () => undefined,
    client,
    drizzle: client,
    sqlite,
    open: true,
    appliedMigrations: () => [],
    transaction: <T>(fn: (tx: PluginDbTransaction) => T) =>
      fn(Object.assign(Object.create(client), { client, sqlite }) as PluginDbTransaction),
  };
  return { store: new HistoryStore(db), client };
}

function makeAuth(overrides: Partial<ReadContext> = {}): ReadContext {
  return {
    caller: { kind: "host" },
    principal: { kind: "owner", id: "owner" as PrincipalId },
    grant: "unlimited",
    policy: "p1",
    audience: "owner",
    scope: { kind: "global" },
    isOwner: true,
    canCall: () => true,
    canEmit: () => true,
    ...overrides,
  };
}

function makeRecord(type: string, data: unknown, n = 1): StoredRecord {
  return {
    id: recordId(`rec-${String(n)}`),
    seq: seq(n),
    at: timestamp(1_700_000_000_000 + n),
    type: type as StoredRecord["type"],
    data,
    actor: { kind: "host" },
    cause: null,
  };
}

function fakeBinding(id: string, root: string): ReadingBinding {
  const hId = harnessId(id);
  const reading: SessionReading = {
    storageGroup: () => ({ format: id, root }),
    async probe() {
      return [
        {
          native: "sess-1" as never,
          sourcePath: `${root}/sess-1.jsonl`,
          mtimeMs: 1_700_000_001_000,
          size: 120,
        },
      ];
    },
    async *list() {
      yield {
        id: sessionId(hId, "sess-1"),
        title: "Indexed sample session",
        cwd: "/srv/workspace/demo",
        startedAt: timestamp(1_700_000_000_000),
        updatedAt: timestamp(1_700_000_001_000),
      };
    },
    async *read() {
      yield {
        kind: "user",
        text: "hello indexed transcript",
        at: timestamp(1_700_000_000_500),
        locator: LocatorSchema.parse("line:1"),
      };
    },
    raw: async () => undefined,
    rawSchema: { parse: (v: unknown) => v } as never,
    coverage: async () => ({ status: "not-scanned" }),
  };
  const instance: Harness = {
    id: hId,
    kind: id as never,
    machine: "local" as never,
    home: root,
    sides: { reading: { list: true, read: true, watch: false } },
  };
  return {
    instance,
    reading,
  };
}

describe("history surface", () => {
  test("HistoryIndex.stats() returns O(1) counts and open flag before and after close", async () => {
    const index = new HistoryIndex(":memory:");
    expect(index.stats()).toEqual({ cachedSessions: 0, indexedSessions: 0, open: true });

    const binding = fakeBinding("codex", "/srv/harnesses/codex");
    await listSessions([binding], {}, index);
    expect(index.stats()).toEqual({ cachedSessions: 1, indexedSessions: 0, open: true });

    const searchRes = await searchSessions([binding], { query: "indexed" }, { index });
    expect(searchRes.matches.length).toBe(1);
    expect(index.stats()).toEqual({ cachedSessions: 1, indexedSessions: 1, open: true });

    await index.close();
    expect(index.stats()).toEqual({ cachedSessions: 0, indexedSessions: 0, open: false });
  });

  test("history.index source and slice reflect watches, index stats, and accelerator health", async () => {
    const { store, client } = testStore();
    const index = new HistoryIndex(":memory:");
    const binding = fakeBinding("claude", "/srv/private/harnesses/claude");
    await searchSessions([binding], { query: "indexed" }, { index });

    store.recordSeen(client, sessionId(harnessId("claude"), "sess-1"), 4242);

    const healthyAcc: HistoryAcceleratorOffer = {
      id: "cass",
      coverage: async (groups) => ({
        groups: new Map(groups.map((g) => [g.key, {}])),
      }),
      search: async () => ({ hits: [] }),
    };

    const { source, slices } = createHistorySurface({
      store,
      getIndex: () => index,
      getAccelerators: () => [healthyAcc],
      bindings: [binding],
    });

    const snap = await source.snapshot("default", { seq: 3, at: 5000 });
    expect(snap.rows).toHaveLength(1);
    const row = snap.rows[0]!;
    expect(row.id).toBe("index");
    expect(row.open).toBe(true);
    expect(row.cachedSessions).toBe(1);
    expect(row.indexedSessions).toBe(1);
    expect(row.activeWatchCount).toBe(1);
    expect(row.watchDirectories).toEqual(["/srv/private/harnesses/claude"]);
    expect(row.accelerators).toEqual([
      { id: "cass", status: "healthy", coveredGroups: 1, totalGroups: 1 },
    ]);

    // Lookup returns row only for key "index".
    const miss = await source.lookup(["other"], { seq: 4, at: 5001 });
    expect(miss.rows).toEqual([]);
    const hit = await source.lookup(["index"], { seq: 4, at: 5001 });
    expect(hit.rows).toHaveLength(1);

    const auth = makeAuth();
    const safe = source.visible(auth, row)!;
    expect(safe.redacted).toBe(false);
    expect(safe.watchDirectories).toEqual(["/srv/private/harnesses/claude"]);

    const slice = slices[0]!;
    expect(slice.id).toBe("history.index");
    const item = slice.project(safe, { auth, scope: { kind: "global" }, audience: "owner", now: 5000 })!;
    expect(item.open).toEqual(target.screen("history.search"));
    expect(item.severity).toBe("info");
    expect(item.measures).toContainEqual({ kind: "count", value: 1, total: 1, label: "indexed" });
    expect(item.measures).toContainEqual({ kind: "count", value: 1, label: "dirs" });
    expect(item.measures).toContainEqual({ kind: "count", value: 1, label: "watching" });
    expect(item.subtitle).toContain("cass: ok");
    expect(item.subtitle).toContain("/srv/private/harnesses/claude");

    // Degraded accelerator raises severity to notice.
    const failingAcc: HistoryAcceleratorOffer = {
      id: "cass",
      coverage: async () => {
        throw new Error("socket offline");
      },
      search: async () => ({ hits: [] }),
    };
    const degradedSurface = createHistorySurface({
      store,
      getIndex: () => index,
      getAccelerators: () => [failingAcc],
      bindings: [binding],
    });
    const degradedRow = (await degradedSurface.source.snapshot("default", { seq: 5, at: 6000 })).rows[0]!;
    expect(degradedRow.accelerators[0]?.status).toBe("degraded");
    const degradedSafe = degradedSurface.source.visible(auth, degradedRow)!;
    const degradedItem = degradedSurface.slices[0]!.project(degradedSafe, {
      auth,
      scope: { kind: "global" },
      audience: "owner",
      now: 6000,
    })!;
    expect(degradedItem.severity).toBe("notice");

    await index.close();
  });

  test("visible() enforces auth-before-count and redacts watch paths for publicLine and model", async () => {
    const { store } = testStore();
    const index = new HistoryIndex(":memory:");
    const secretDir = "/var/private/owner-transcripts/claude";
    const binding = fakeBinding("claude", secretDir);

    const { source, slices } = createHistorySurface({
      store,
      getIndex: () => index,
      getAccelerators: () => [],
      bindings: [binding],
    });
    const row = (await source.snapshot("default", { seq: 1, at: 1000 })).rows[0]!;

    // Unauthorized caller returns null.
    const unauth = makeAuth({
      isOwner: false,
      audience: "model",
      canCall: () => false,
    });
    expect(source.visible(unauth, row)).toBeNull();

    // Authorized caller with history.search or history.list on publicLine / model gets redacted paths.
    for (const [audience, action] of [
      ["publicLine", "history.search"],
      ["model", "history.list"],
    ] as const) {
      const granted = makeAuth({
        isOwner: false,
        audience,
        canCall: (a) => a === action,
      });
      const safe = source.visible(granted, row)!;
      expect(safe.redacted).toBe(true);
      expect(safe.watchDirectories).toBeUndefined();
      expect(safe.watchDirectoryCount).toBe(1);
      expect(JSON.stringify(safe)).not.toContain(secretDir);

      const item = slices[0]!.project(safe, {
        auth: granted,
        scope: { kind: "global" },
        audience,
        now: 1000,
      })!;
      expect(JSON.stringify(item)).not.toContain(secretDir);
    }

    await index.close();
  });

  test("affected() invalidates on history.*, session.started, and session.ended only", () => {
    const { store } = testStore();
    const { source } = createHistorySurface({
      store,
      getIndex: () => undefined,
      getAccelerators: () => [],
    });

    const unrelated: Commit = {
      seq: 1,
      records: [makeRecord("git.root.registered", { id: "root-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, 1)],
    };
    expect(source.affected(unrelated)).toEqual([]);

    for (const type of [HistorySessionSeen.name, HistorySessionPaused.name, "session.started", "session.ended"]) {
      const commit: Commit = {
        seq: 2,
        records: [makeRecord(type, {}, 2)],
      };
      expect(source.affected(commit)).toEqual([{ kind: "keys", keys: ["index"] }]);
    }
  });

  test("UI_MODULE manifest screen IDs, entry, and layouts match UiModuleBundle", () => {
    const mod = historyUiModule();
    expect(mod.id).toBe("history");
    expect(existsSync(mod.entry)).toBe(true);
    expect(historyUiBundle.id).toBe("history");
    expect(mod.screens.map((s) => s.id).sort()).toEqual(Object.keys(historyUiBundle.screens).sort());
    expect(mod.screens[0]?.id).toBe("history.search");
    expect(mod.screens[0]?.layouts).toEqual(["full", "pane"]);
  });
});
