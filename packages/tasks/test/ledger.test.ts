// The store of tasks: reading task state touches only the indexed tasks table (zero journal scans
// over updates), and a call that was cut off asks the record it wrote first what it did.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { recordId, seq } from "@niwa-labs/core";
import type { Address, Caller, OperationId, RecordTypeName, StoredRecord } from "@niwa-labs/core";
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

function stored(position: number, type: RecordTypeName, data: unknown): StoredRecord {
  return {
    id: recordId(`r-${String(position)}`),
    seq: seq(position),
    stream: "s" as never,
    type,
    schema: 1,
    data,
    actor: { kind: "host" } as Caller,
    cause: null,
    root: recordId(`r-${String(position)}`),
    at: 0 as never,
  };
}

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
  const records: StoredRecord[] = [stored(1, TaskCreated.name, CONTRACT)];
  for (let index = 0; index < 300; index += 1) {
    records.push(stored(2 + index, TaskUpdated.name, { task: CONTRACT.id, text: `step ${String(index)}` }));
  }
  records.push(stored(400, TaskDone.name, { task: CONTRACT.id, outcome: { status: "result", result: 1 } }));
  store.applyRecords(records);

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
      api.onCommit((records) => store.applyRecords(records));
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

test("a call that was cut off is answered from the record it wrote: create, report, finish and fail", async () => {
  await served(async ({ store, acts }, niwa, home) => {
    const caller: Caller = { kind: "host" };
    const asked = (operation: OperationId) => ({ operationId: operation, caller });
    const input = { kind: "change", description: CONTRACT.description, text: CONTRACT.text, askedBy: ASKER, responsible: WORKER, reportTo: ASKER };
    const worker = await connectAsOwner(home, "worker");
    try {
      const { id } = await niwa.call(taskCreate, input);
      await worker.call(taskReport, { task: id, text: "half way" });
      await worker.call(taskFinish, { task: id, result: "done" });

      // The task has ended, so the same report made again would be refused; the one that was
      // written stands, and the check says so.
      const reported = operationOf((await niwa.records.read({ types: [TaskUpdated.name] }))[0]);
      expect(await acts.report.check?.(reported, asked(reported))).toEqual({
        status: "completed",
        value: { task: id },
      });
      const made = operationOf(store.created(id));
      expect(await acts.create.check?.(made, asked(made))).toEqual({ status: "completed", value: { id } });
      const [end] = await niwa.records.read({ types: [TaskDone.name] });
      const finished = operationOf(end);
      expect(await acts.finish.check?.(finished, asked(finished))).toEqual({
        status: "completed",
        value: { task: id, outcome: { status: "result", result: "done" } },
      });

      const failing = (await niwa.call(taskCreate, input)).id;
      await worker.call(taskFail, { task: failing, reason: "broke" });
      const ends = await niwa.records.read({ types: [TaskDone.name] });
      const failed = operationOf(ends[1]);
      expect(await acts.fail.check?.(failed, asked(failed))).toEqual({
        status: "completed",
        value: { task: failing, outcome: { status: "failure", reason: "broke" } },
      });

      // An operation that wrote nothing is not known to have done anything, and one that wrote
      // another kind of fact is not an answer to the question.
      const none = "op-none" as OperationId;
      expect(await acts.create.check?.(none, asked(none))).toEqual({ status: "unknown" });
      expect(await acts.finish.check?.(made, asked(made))).toEqual({ status: "unknown" });
    } finally {
      await worker.close().catch(() => {});
    }
  });
}, 30_000);
