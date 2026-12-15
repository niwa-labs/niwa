import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { seq } from "@niwa-labs/core";
import type { Action, JournalReader, StoredRecord, Timestamp } from "@niwa-labs/core";
import { harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import type { Harness, SessionControl, SessionInfo, SessionReading, SessionStorageGroup } from "@niwa-labs/harness";
import type { PluginApi } from "@niwa-labs/plugin";
import { z } from "zod";

import { dbInsertSession, dbRecordActivity, dbRecordBelonging, dbRecordTurnEnded, dbRecordTurnStarted } from "../src/db.ts";
import { harnessDiscovery } from "../src/discover.ts";
import {
  SessionActivity,
  SessionBelongs,
  SessionStarted,
  SessionTurnEnded,
  SessionTurnStarted,
  sessions,
} from "../src/index.ts";

let counter = 0;
function stored(type: string, data: object, at: number): StoredRecord {
  counter += 1;
  return {
    id: `r${counter}`,
    seq: seq(counter),
    stream: "s",
    type,
    schema: 1,
    data,
    actor: "test",
    cause: null,
    root: `r${counter}`,
    at: at as Timestamp,
  } as unknown as StoredRecord;
}

function journalOf(records: StoredRecord[]): JournalReader {
  return {
    get: (id) => records.find((record) => record.id === id),
    since: (from, types) =>
      records.filter((record) => record.seq > from && (types === undefined || types.includes(record.type))),
    find: (query) => records.filter((record) => query.type === undefined || record.type === query.type),
    last: () => seq(records.length),
  };
}

function installSessions(
  options: Parameters<typeof sessions>[0],
  records: StoredRecord[] = [],
): {
  readonly actions: Record<string, (input: unknown) => Promise<any>>;
  readonly sqlite: Database;
} {
  const sqlite = new Database(":memory:");
  const client = drizzle(sqlite);
  const found: Record<string, (input: unknown) => Promise<any>> = {};
  const journal = journalOf(records);
  const db: PluginApi["db"] = {
    open: true,
    client,
    drizzle: client,
    sqlite,
    migrate(migrations) {
      for (const m of migrations) {
        if (m.sql !== undefined) sqlite.exec(m.sql);
        if (m.up !== undefined) m.up({ client, sqlite });
      }
    },
    transaction(fn) {
      return fn({ client, sqlite } as never);
    },
    appliedMigrations: () => [],
  };
  const api: Partial<PluginApi> = {
    db,
    declare: () => {},
    action: (a: Action<any, any>) => {
      found[a.name] = async (input) => a.output.parse(await a.run(a.input.parse(input), undefined as never));
    },
    offer: () => {},
    on: () => {},
    service: () => {},
    summarize: () => {},
    journal: () => journal,
  };
  sessions(options).setup(api as PluginApi);
  for (const row of records) {
    if (row.type === SessionStarted.name) {
      const d = SessionStarted.schema.safeParse(row.data);
      if (d.success) {
        dbInsertSession(client, {
          ref: d.data.session,
          id: d.data.id,
          seed: row.id,
          ...(d.data.run === undefined ? {} : { run: d.data.run }),
          ...(d.data.cwd === undefined ? {} : { cwd: d.data.cwd }),
          startedAt: row.at,
        });
      }
    } else if (row.type === SessionTurnStarted.name) {
      const d = SessionTurnStarted.schema.safeParse(row.data);
      if (d.success) dbRecordTurnStarted(client, d.data.session, d.data.turn, row.at);
    } else if (row.type === SessionTurnEnded.name) {
      const d = SessionTurnEnded.schema.safeParse(row.data);
      if (d.success) {
        dbRecordTurnEnded(client, {
          ref: d.data.session,
          turn: d.data.turn,
          how: d.data.how,
          at: row.at,
          ...(d.data.usage === undefined ? {} : { usage: d.data.usage }),
        });
      }
    } else if (row.type === SessionActivity.name) {
      const d = SessionActivity.schema.safeParse(row.data);
      if (d.success) dbRecordActivity(client, d.data.session, row.at);
    } else if (row.type === SessionBelongs.name) {
      const d = SessionBelongs.schema.safeParse(row.data);
      if (d.success) dbRecordBelonging(client, d.data.session, d.data.to, d.data.source, row.at);
    }
  }
  return { actions: found, sqlite };
}

function makeReading(opts: {
  readonly list: SessionInfo[];
  readonly group?: SessionStorageGroup;
  readonly onList?: () => void;
}): SessionReading {
  return {
    async *list() {
      opts.onList?.();
      yield* opts.list;
    },
    async *read() {},
    raw: async () => undefined,
    rawSchema: { parse: (v: unknown) => v } as never,
    coverage: async () => ({ status: "empty" }),
    ...(opts.group === undefined ? {} : { storageGroup: () => opts.group }),
  };
}

describe("packages/sessions compact contracts", () => {
  test("session.list deduplicates shared-home harnesses by supersetRank while preserving managed harness identity", async () => {
    let mcodeScans = 0;
    let ncodeScans = 0;
    const sharedRoot = "/shared/minimax";
    const mcodeInst: Harness = {
      id: harnessId("mcode"),
      kind: harnessKind("mcode"),
      machine: machineId("here"),
      home: sharedRoot,
      sides: { reading: { list: true, read: true, watch: false } },
    };
    const ncodeInst: Harness = {
      id: harnessId("ncode"),
      kind: harnessKind("ncode"),
      machine: machineId("here"),
      home: sharedRoot,
      sides: { reading: { list: true, read: true, watch: false } },
    };

    const records = [
      stored(SessionStarted.name, { session: "ncode mvs_managed", id: "s-a1a1a1", cwd: "/repo" }, 1_000),
      stored(SessionActivity.name, { session: "ncode mvs_managed" }, 2_000),
    ];

    const { actions } = installSessions(
      {
        harnesses: [
          {
            instance: mcodeInst,
            reading: makeReading({
              group: { root: sharedRoot, format: "minimax", supersetRank: 0 },
              list: [
                { id: sessionId(harnessId("mcode"), "mvs_unmanaged"), cwd: "/repo", updatedAt: 1_500 as Timestamp },
                { id: sessionId(harnessId("mcode"), "mvs_managed"), cwd: "/repo", updatedAt: 1_900 as Timestamp },
              ],
              onList: () => {
                mcodeScans += 1;
              },
            }),
          },
          {
            instance: ncodeInst,
            reading: makeReading({
              group: { root: sharedRoot, format: "minimax", supersetRank: 1 },
              list: [
                { id: sessionId(harnessId("ncode"), "mvs_unmanaged"), cwd: "/repo", title: "Unmanaged", updatedAt: 1_500 as Timestamp },
                { id: sessionId(harnessId("ncode"), "mvs_managed"), cwd: "/repo", title: "Managed", updatedAt: 1_900 as Timestamp },
                { id: sessionId(harnessId("ncode"), "mvs_ncode_only"), cwd: "/repo", title: "Ncode only", updatedAt: 1_800 as Timestamp },
              ],
              onList: () => {
                ncodeScans += 1;
              },
            }),
          },
        ],
      },
      records,
    );

    const managed = await actions["session.list"]!({});
    expect(managed.total).toBe(1);
    expect(managed.hint).toContain("session.get");
    expect(ncodeScans).toBe(0);
    const listed = await actions["session.list"]!({ managedOnly: false });
    // Highest supersetRank reader (ncode) performs the scan; mcode is skipped
    expect(ncodeScans).toBe(1);
    expect(mcodeScans).toBe(0);
    expect(listed.total).toBe(3);

    const byNative = new Map(listed.sessions.map((s: any) => [String(s.ref).split(" ")[1], s]));
    // Managed session keeps exact managed harness ("ncode") and managed id ("s-a1a1a1"), enriched with title
    expect(byNative.get("mvs_managed")).toMatchObject({
      ref: "ncode mvs_managed",
      id: "s-a1a1a1",
      title: "Managed",
    });
    // Unmanaged sessions bind to canonical harness ("mcode" < "ncode") without duplicating managed ones
    expect(byNative.get("mvs_unmanaged")).toMatchObject({
      ref: "mcode mvs_unmanaged",
      title: "Unmanaged",
    });
    expect(byNative.get("mvs_unmanaged")?.id).toBeUndefined();
    expect(byNative.get("mvs_ncode_only")).toMatchObject({
      ref: "mcode mvs_ncode_only",
      title: "Ncode only",
    });
    expect(byNative.get("mvs_ncode_only")?.id).toBeUndefined();
  });

  test("session.list supports state/run/since filters and compact usage projection", async () => {
    const inst: Harness = {
      id: harnessId("pi"),
      kind: harnessKind("pi"),
      machine: machineId("here"),
      home: "/tmp/pi",
      sides: { reading: { list: true, read: true, watch: false } },
    };
    const records = [
      stored(SessionStarted.name, { session: "pi s1", id: "s-b1b1b1", run: "run-42", cwd: "/a" }, 1_000),
      stored(SessionTurnStarted.name, { session: "pi s1", turn: 1 }, 1_100),
      stored(
        SessionTurnEnded.name,
        {
          session: "pi s1",
          turn: 1,
          how: "completed",
          usage: { input: 100, output: 50, total: 150, cachedRead: 0, cachedWrite: 0, thought: 0, costUsd: 0 },
        },
        1_200,
      ),
      stored(SessionBelongs.name, { session: "pi s1", to: { kind: "agent", id: "rin" }, source: "explicit" }, 1_250),
      stored(SessionStarted.name, { session: "pi s2", id: "s-b2b2b2", cwd: "/b" }, 2_000),
      stored(SessionTurnStarted.name, { session: "pi s2", turn: 1 }, 2_100),
    ];

    const { actions } = installSessions(
      { harnesses: [{ instance: inst, reading: makeReading({ list: [] }) }] },
      records,
    );

    const byRun = await actions["session.list"]!({ run: "run-42", includeUsage: true });
    expect(byRun.sessions).toHaveLength(1);
    expect(byRun.sessions[0].ref).toBe("pi s1");
    // Zero optional usage counters are omitted
    expect(byRun.sessions[0].usage).toEqual({ input: 100, output: 50, total: 150, turns: 1 });
    expect(byRun.sessions[0].belongings).toBeUndefined();

    const noUsage = await actions["session.list"]!({ run: "run-42", includeUsage: false, includeBelongings: true });
    expect(noUsage.sessions[0].usage).toBeUndefined();
    expect(noUsage.belongings).toHaveLength(1);

    const sinceFiltered = await actions["session.list"]!({ since: 1_500 });
    expect(sinceFiltered.sessions.map((s: any) => s.ref)).toEqual(["pi s2"]);

    const idleOnly = await actions["session.list"]!({ state: "idle" });
    expect(idleOnly.sessions.map((s: any) => s.ref)).toEqual(["pi s1"]);
  });

  test("session.running applies combined running + unknown cap with priority to running and explicit omitted count", async () => {
    const inst: Harness = {
      id: harnessId("a"),
      kind: harnessKind("fake"),
      machine: machineId("here"),
      home: "/tmp/a",
      sides: { reading: { list: true, read: true, watch: false } },
    };
    const records = [
      stored(SessionStarted.name, { session: "a u1", id: "s-c1c1c1" }, 100),
      stored(SessionTurnStarted.name, { session: "a u1", turn: 1 }, 101),
      stored(SessionStarted.name, { session: "a u2", id: "s-c2c2c2" }, 200),
      stored(SessionTurnStarted.name, { session: "a u2", turn: 1 }, 201),
      stored(SessionStarted.name, { session: "a u3", id: "s-c3c3c3" }, 300),
      stored(SessionTurnStarted.name, { session: "a u3", turn: 1 }, 301),
    ];

    const { actions } = installSessions(
      { harnesses: [{ instance: inst, reading: makeReading({ list: [] }) }] },
      records,
    );

    const capped = await actions["session.running"]!({ limit: 2 });
    expect(capped.running).toEqual([]);
    expect(capped.unknown).toHaveLength(2);
    expect(capped.omitted).toBe(1);
  });

  test("harness.list returns compact summary preserving capabilities.control.tools.niwaOnly and expands on detail: full", async () => {
    const instA: Harness = {
      id: harnessId("mcode"),
      kind: harnessKind("mcode"),
      machine: machineId("here"),
      home: "/tmp/mcode",
      sides: {
        reading: { list: true, read: true, watch: false },
        control: {
          start: true,
          resume: true,
          send: true,
          interrupt: true,
          ask: true,
          structuredOutput: false,
          launch: { model: true, effort: [], modes: ["ask", "auto"] },
          tools: { niwaOnly: true, allow: false },
        },
      },
    };
    const instB: Harness = {
      id: harnessId("pi"),
      kind: harnessKind("pi"),
      machine: machineId("here"),
      home: "/tmp/pi",
      sides: {
        reading: { list: true, read: true, watch: false },
        control: {
          start: true,
          resume: true,
          send: true,
          interrupt: true,
          ask: true,
          structuredOutput: false,
          launch: { model: true, effort: [], modes: ["ask", "auto"] },
          tools: { niwaOnly: false, allow: true },
        },
      },
    };

    const fakeControl = (models: any[]): SessionControl =>
      ({
        listModels: async () => models,
      }) as unknown as SessionControl;

    const { actions } = installSessions({
      harnesses: [
        {
          instance: instA,
          options: { block: "mcode", schema: z.object({ mode: z.string().optional() }) },
          confinement: { inner: "os-optional", scope: "process", note: "Long sandbox explanation" },
          control: fakeControl([
            { id: "m-beta", name: "m-beta", provider: "minimax", reasoning: false, default: false },
            { id: "m-alpha", name: "Alpha Model", provider: "minimax", reasoning: true, default: true },
            { id: "anthropic/claude", name: "Claude", provider: "anthropic", reasoning: true, default: false },
          ]),
        },
        {
          instance: instB,
          control: fakeControl([]),
        },
      ],
    });

    const summary = await actions["harness.list"]!({ limit: 1 });
    expect(summary.total).toBe(2);
    expect(summary.items).toHaveLength(1);
    expect(summary.hasMore).toBe(true);
    expect(summary.nextCursor).toBeDefined();
    expect(summary.items[0].name).toBe("mcode");
    expect(summary.items[0].options).toBeUndefined();
    // Preserves capabilities.control.tools.niwaOnly for mcode-stack while dropping sandbox.note / contextChannels
    expect(summary.items[0].capabilities).toEqual({ control: { tools: { niwaOnly: true } } });

    const page2 = await actions["harness.list"]!({ limit: 1, cursor: summary.nextCursor });
    expect(page2.items.map((i: any) => i.name)).toEqual(["pi"]);
    expect(page2.hasMore).toBeUndefined();

    const withOpts = await actions["harness.list"]!({ includeOptions: true });
    expect(withOpts.items.find((i: any) => i.name === "mcode").options).toBeDefined();
    expect(withOpts.items.find((i: any) => i.name === "pi").options).toBeUndefined();

    const full = await actions["harness.list"]!({ detail: "full" });
    expect(full.items.find((i: any) => i.name === "mcode").capabilities.reading.list).toBe(true);
    expect(full.items.find((i: any) => i.name === "mcode").sandbox.note).toBe("Long sandbox explanation");
    expect(summary.items[0].sandbox.note).toBeUndefined();

    // harness.models: default first, provider/query filter, compact projection
    await actions["harness.models.refresh"]!({ harness: "mcode" });
    const models = await actions["harness.models"]!({ harness: "mcode", limit: 2 });
    expect(models.hasMore).toBe(true);
    expect(models.models[0]).toEqual({ id: "m-alpha", name: "Alpha Model", provider: "minimax", reasoning: true, default: true });
    expect(models.models[1]).toEqual({ id: "anthropic/claude", name: "Claude", provider: "anthropic", reasoning: true });

    const filtered = await actions["harness.models"]!({ harness: "mcode", provider: "minimax", query: "beta" });
    expect(filtered.hasMore).toBeUndefined();
    // Trivial name === id and reasoning: false and default: false are omitted
    expect(filtered.models).toEqual([{ id: "m-beta", provider: "minimax" }]);
  });

  test("harness.discover paginates proposals with limit and cursor", async () => {
    const actions: Record<string, (input: unknown) => Promise<any>> = {};
    const api: Partial<PluginApi> = {
      declare: () => {},
      emit: async () => ({}) as never,
      action: (a: Action<any, any>) => {
        actions[a.name] = async (input) => a.output.parse(await a.run(a.input.parse(input), undefined as never));
      },
      offer: () => {},
      on: () => {},
      service: () => {},
      summarize: () => {},
    };
    const makeKind = (id: string) => ({
      kind: harnessKind(id),
      detect: { home: "/tmp" },
    });
    const plugin = harnessDiscovery({
      kinds: [makeKind("k1"), makeKind("k2"), makeKind("k3")] as any,
    });
    plugin.setup(api as PluginApi);

    const p1 = await actions["harness.discover"]!({ limit: 2 });
    expect(p1.proposals.map((p: any) => p.kind)).toEqual(["k1", "k2"]);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBeDefined();

    const p2 = await actions["harness.discover"]!({ limit: 2, cursor: p1.nextCursor });
    expect(p2.proposals.map((p: any) => p.kind)).toEqual(["k3"]);
    expect(p2.hasMore).toBeUndefined();
    expect(p2.nextCursor).toBeUndefined();
  });
});
