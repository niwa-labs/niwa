// The store of tasks: reading task state touches only the indexed tasks table (zero journal scans
// over updates), and a call that was cut off asks the record it wrote first what it did.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { recordId, seq } from "@niwa-labs/core";
import type { Address, Caller, OperationId, StoredRecord } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import type { CallerBinding, PluginDb, PluginDbTransaction } from "@niwa-labs/plugin";
import { connectAsOwner, createNiwa, messages, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import {
  TASKS_MIGRATIONS,
  TaskCreated,
  TaskDone,
  TaskStore,
  TaskUpdated,
  taskActions,
  taskCreate,
  taskFail,
  taskFinish,
  taskReport,
} from "../src/index.ts";
import type { TaskActions, TaskContract } from "../src/index.ts";

const ASKER: Address = { kind: "owner" };
const WORKER: Address = { kind: "agent", id: "worker" };

const CONTRACT: TaskContract = {
  id: "task-aaaaaa" as TaskContract["id"],
  kind: "change",
  description: "Move argument parsing" as TaskContract["description"],
  text: "Move it.",
  askedBy: ASKER,
  responsible: WORKER,
  reportTo: ASKER,
};

test("the state of one task, and of every task, is read from indexed tables without scanning the journal", () => {
  const sqlite = new Database(":memory:");
  for (const m of TASKS_MIGRATIONS) {
    if (m.sql) sqlite.exec(m.sql);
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
  const store = new TaskStore(db, () => undefined);
  store.insertCreated(client, CONTRACT, { id: recordId("r-1"), seq: seq(1) });
  for (let index = 0; index < 300; index += 1) {
    store.insertUpdate(client, { task: CONTRACT.id, text: `step ${String(index)}` }, { id: recordId(`r-${String(2 + index)}`), seq: seq(2 + index) });
  }
  store.markDone(client, CONTRACT.id, { status: "result", result: 1 });

  expect(store.state(CONTRACT.id)?.status).toBe("done");
  expect(store.list().map((s) => [s.task, s.status])).toEqual([[CONTRACT.id, "done"]]);
  expect(store.state("task-bbbbbb")).toBeUndefined();
});

/** The actions of the module and its store, taken from inside a plugin of a running host. */
async function served(
  run: (taken: { store: TaskStore; acts: TaskActions }, host: Host, home: string) => Promise<void>,
) {
  const home = await tempHome();
  // A client speaks as the worker, which is responsible for the tasks; the host stands for nobody.
  const bind: CallerBinding = (caller) => (caller.kind === "client" ? WORKER : undefined);
  const niwa = createNiwa({ home: home.path });
  niwa.use(messages({ bind }));
  let taken: { store: TaskStore; acts: TaskActions } | undefined;
  niwa.use(
    plugin("tasks", (api) => {
      api.db.migrate(TASKS_MIGRATIONS);
      const store = new TaskStore(api.db, () => api.journal?.());
      const acts = taskActions(store, bind);
      api.declare(TaskCreated, TaskUpdated, TaskDone);
      api.action(acts.create);
      api.action(acts.report);
      api.action(acts.finish);
      api.action(acts.fail);
      taken = { store, acts };
    }),
  );
  await niwa.serve();
  try {
    if (taken === undefined) throw new Error("the plugin did not run");
    await run(taken, niwa, home.path);
  } finally {
    await niwa.close().catch(() => {});
    await home.cleanup();
  }
}

/** The operation id a record was written under: the record is `<operation>/emit/1`. */
const operationOf = (written: StoredRecord | undefined) => (written?.id ?? "").slice(0, -"/emit/1".length) as OperationId;

test("store.written looks up records emitted by operation id", async () => {
  await served(async ({ store }, niwa) => {
    const input = { kind: "change", description: CONTRACT.description, text: CONTRACT.text, askedBy: ASKER, responsible: WORKER, reportTo: ASKER };
    const { id } = await niwa.call(taskCreate, input);
    const created = store.created(id);
    expect(created).toBeDefined();
    expect(store.written(operationOf(created))?.id).toBe(created?.id);
    expect(store.written("op-none")).toBeUndefined();
  });
}, 30_000);
