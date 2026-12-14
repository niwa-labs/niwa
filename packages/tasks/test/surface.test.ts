import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { owner, recordId } from "@niwa-labs/core";
import type { Caller } from "@niwa-labs/core";
import type { PluginDb, PluginDbTransaction } from "@niwa-labs/plugin";
import { target, type Commit, type ReadContext } from "@niwa-labs/surface/contract";

import { TaskCreated, TaskDone, TaskId, TaskUpdated } from "../src/records.ts";
import { TASKS_MIGRATIONS, TaskStore } from "../src/store.ts";
import { createTasksSurface, tasksUiModule } from "../src/surface.ts";
import tasksUiBundle from "../src/ui/index.tsx";

function testStore(): { store: TaskStore; client: PluginDb["client"] } {
  const sqlite = new Database(":memory:");
  for (const migration of TASKS_MIGRATIONS) {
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
  return { store: new TaskStore(db, () => undefined), client };
}

function makeAuth(overrides: Partial<ReadContext> = {}): ReadContext {
  return {
    caller: { kind: "host" },
    principal: { kind: "owner", id: "owner" },
    grant: "owner",
    policy: "owner",
    audience: "owner",
    scope: { kind: "global" },
    isOwner: true,
    canCall: () => true,
    canEmit: () => true,
    ...overrides,
  };
}

function bindCaller(caller: Caller) {
  if (caller.kind === "client" && caller.principal.startsWith("agent:")) {
    return { kind: "agent" as const, id: caller.principal.slice("agent:".length) };
  }
  return undefined;
}

describe("tasks surface", () => {
  test("snapshot, lookup, keyed affected(), and tasks.assigned slice", () => {
    const { store, client } = testStore();
    store.insertCreated(
      client,
      TaskCreated.schema.parse({
        id: "task-111111",
        kind: "review",
        description: "Review architecture draft",
        text: "Review architecture draft in detail",
        askedBy: owner,
        responsible: owner,
        reportTo: owner,
      }),
      { id: recordId("r1"), seq: 1 },
    );
    store.insertCreated(
      client,
      TaskCreated.schema.parse({
        id: "task-222222",
        kind: "build",
        description: "Compile bundle",
        text: "Compile bundle for release",
        askedBy: owner,
        responsible: { kind: "agent", id: "builder" },
        reportTo: owner,
      }),
      { id: recordId("r2"), seq: 2 },
    );

    const { source, slices } = createTasksSurface({ store, bind: bindCaller });
    const at = { seq: 2, at: 1000 };
    const snap = source.snapshot("default", at);
    expect(snap.rows.map((r) => r.id)).toEqual(["task-111111", "task-222222"]);

    // Keyed invalidation ignores non-task commits and targets only affected task ids.
    const unrelated: Commit = { seq: 3, at, records: [{ type: "request.created", data: { id: "req-111111" } }] };
    expect(source.affected(unrelated)).toEqual([]);

    const updated: Commit = { seq: 4, at, records: [{ type: TaskUpdated.name, data: { task: "task-111111" } }] };
    expect(source.affected(updated)).toEqual([{ kind: "keys", keys: ["task-111111"] }]);

    const done: Commit = { seq: 5, at, records: [{ type: TaskDone.name, data: { task: "task-222222" } }] };
    expect(source.affected(done)).toEqual([{ kind: "keys", keys: ["task-222222"] }]);

    // Done tasks disappear from lookup.
    store.markDone(client, TaskId.parse("task-222222"), { status: "result", result: "ok" });
    expect(source.lookup(["task-111111", "task-222222"], { seq: 5, at }).rows.map((r) => r.id)).toEqual([
      "task-111111",
    ]);

    const slice = slices[0]!;
    expect(slice.id).toBe("tasks.assigned");
    const safeOwnerTask = source.visible(makeAuth(), snap.rows[0]!)!;
    const safeAgentTask = source.visible(makeAuth(), snap.rows[1]!)!;
    const itemOwner = slice.project(safeOwnerTask, { auth: makeAuth(), scope: { kind: "global" }, now: 1000 });
    const itemAgent = slice.project(safeAgentTask, { auth: makeAuth(), scope: { kind: "global" }, now: 1000 });
    expect(itemOwner?.severity).toBe("act");
    expect(itemAgent?.severity).toBe("notice");
    expect(itemOwner?.open).toEqual(target.entity("task", "task-111111"));
  });

  test("visible() enforces auth-before-count and publicLine redaction", () => {
    const { store, client } = testStore();
    store.insertCreated(
      client,
      TaskCreated.schema.parse({
        id: "task-aaaaaa",
        kind: "ops",
        description: "Rotate secret credentials",
        text: "Rotate secret credentials",
        askedBy: owner,
        responsible: { kind: "agent", id: "ops" },
        reportTo: owner,
      }),
      { id: recordId("r1"), seq: 1 },
    );
    store.insertCreated(
      client,
      TaskCreated.schema.parse({
        id: "task-bbbbbb",
        kind: "ops",
        description: "Other agent private task",
        text: "Other agent private task",
        askedBy: owner,
        responsible: { kind: "agent", id: "other" },
        reportTo: owner,
      }),
      { id: recordId("r2"), seq: 2 },
    );

    const { source } = createTasksSurface({ store, bind: bindCaller });
    const rows = source.snapshot("default", { seq: 2, at: 1000 }).rows;

    // Unauthorized caller gets 0 rows.
    const noAccess = makeAuth({
      isOwner: false,
      audience: "model",
      caller: { kind: "client", principal: "agent:stranger" },
      principal: { kind: "agent", id: "stranger" },
      canCall: () => false,
    });
    expect(rows.map((r) => source.visible(noAccess, r)).filter(Boolean)).toEqual([]);

    // Agent with only `task.assigned` sees ONLY its own assigned task (auth-before-count).
    const opsAgent = makeAuth({
      isOwner: false,
      audience: "model",
      caller: { kind: "client", principal: "agent:ops" },
      principal: { kind: "agent", id: "ops" },
      canCall: (action) => action === "task.assigned",
    });
    const visibleOps = rows.map((r) => source.visible(opsAgent, r)).filter((r): r is NonNullable<typeof r> => r !== null);
    expect(visibleOps.map((r) => r.id)).toEqual(["task-aaaaaa"]);

    // publicLine redacts description.
    const pub = source.visible(makeAuth({ audience: "publicLine" }), rows[0]!)!;
    expect(pub.redacted).toBe(true);
    expect(pub.description).not.toContain("secret");
  });

  test("UI_MODULE manifest screen IDs match UiModuleBundle exports", () => {
    const mod = tasksUiModule();
    expect(mod.id).toBe("tasks");
    expect(tasksUiBundle.id).toBe("tasks");
    expect(mod.screens.map((s) => s.id).sort()).toEqual(Object.keys(tasksUiBundle.screens).sort());
    expect(mod.screens.find((s) => s.id === "tasks.task")?.owns).toBe("task");
  });
});
