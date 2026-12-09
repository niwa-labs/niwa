/**
 * Indexed Drizzle ORM persistence for `@niwa-labs/tasks`.
 *
 * Replaces O(N) `since(seq(0))` folds over `task.created`/`task.done`/`task.updated` and
 * `message.sent` with indexed SQLite tables (`tasks` and `task_updates`).
 */

import { createHash } from "node:crypto";
import { and, asc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import {
  ID_HASH_MAX,
  ID_HASH_MIN,
  ID_PREFIXES,
  UnknownId,
  issueId,
  recordId,
  resolveId,
  stableJson,
} from "@niwa-labs/core";
import type { Address, IssuedId, JournalReader, RecordId, Seq, StoredRecord } from "@niwa-labs/core";
import type { DrizzleDb, PluginDb, PluginMigration } from "@niwa-labs/plugin";
import { MessageSent } from "@niwa-labs/messages/records";

import type { TaskState } from "./owner.ts";
import { TaskCreated, TaskDone, TaskId, TaskUpdated } from "./records.ts";
import type { TaskContract, TaskOutcome } from "./records.ts";

/** Drizzle table holding every task's contract, current status, and outcome. */
export const tasksTable = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    seedRecordId: text("seed_record_id").notNull(),
    createdSeq: integer("created_seq").notNull().default(0),
    status: text("status").notNull(),
    kind: text("kind").notNull(),
    description: text("description").notNull(),
    text: text("text").notNull(),
    askedByJson: text("asked_by_json").notNull(),
    responsibleJson: text("responsible_json").notNull(),
    reportToJson: text("report_to_json").notNull(),
    resultSchemaJson: text("result_schema_json"),
    initiatorJson: text("initiator_json"),
    outcomeJson: text("outcome_json"),
    assignmentRecordId: text("assignment_record_id"),
  },
  (table) => [
    index("idx_tasks_status").on(table.status),
    index("idx_tasks_responsible_status").on(table.responsibleJson, table.status),
    index("idx_tasks_seed_record_id").on(table.seedRecordId),
  ],
);

/** Drizzle table holding progress updates of each task and their delivery status. */
export const taskUpdatesTable = sqliteTable(
  "task_updates",
  {
    recordId: text("record_id").primaryKey(),
    taskId: text("task_id").notNull(),
    seq: integer("seq").notNull(),
    text: text("text").notNull(),
    dataJson: text("data_json"),
    delivered: integer("delivered").notNull().default(0),
  },
  (table) => [
    index("idx_task_updates_task_seq").on(table.taskId, table.seq),
    index("idx_task_updates_task_delivered_seq").on(table.taskId, table.delivered, table.seq),
  ],
);

/** Additive migrations owned by `@niwa-labs/tasks`. */
export const TASKS_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_tasks_tables",
    sql: `
CREATE TABLE IF NOT EXISTS tasks (
  id                   TEXT    PRIMARY KEY,
  seed_record_id       TEXT    NOT NULL,
  created_seq          INTEGER NOT NULL DEFAULT 0,
  status               TEXT    NOT NULL,
  kind                 TEXT    NOT NULL,
  description          TEXT    NOT NULL,
  text                 TEXT    NOT NULL,
  asked_by_json        TEXT    NOT NULL,
  responsible_json     TEXT    NOT NULL,
  report_to_json       TEXT    NOT NULL,
  result_schema_json   TEXT,
  initiator_json       TEXT,
  outcome_json         TEXT,
  assignment_record_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_responsible_status ON tasks(responsible_json, status);
CREATE INDEX IF NOT EXISTS idx_tasks_seed_record_id ON tasks(seed_record_id);

CREATE TABLE IF NOT EXISTS task_updates (
  record_id TEXT    PRIMARY KEY,
  task_id   TEXT    NOT NULL,
  seq       INTEGER NOT NULL,
  text      TEXT    NOT NULL,
  data_json TEXT,
  delivered INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_task_updates_task_seq ON task_updates(task_id, seq);
CREATE INDEX IF NOT EXISTS idx_task_updates_task_delivered_seq ON task_updates(task_id, delivered, seq);
`,
  },
];

type TaskRow = typeof tasksTable.$inferSelect;

function prefixUpperBound(prefix: string): string | undefined {
  const points = Array.from(prefix);
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const cp = points[i]!.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) return undefined;
    if (cp < 0x10ffff) {
      const next = cp === 0xd7ff ? 0xe000 : cp + 1;
      return points.slice(0, i).join("") + String.fromCodePoint(next);
    }
  }
  return undefined;
}

function decodeState(row: TaskRow): TaskState {
  const contract: TaskContract = {
    id: TaskId.parse(row.id),
    kind: row.kind as TaskContract["kind"],
    description: row.description as TaskContract["description"],
    text: row.text,
    askedBy: JSON.parse(row.askedByJson) as Address,
    responsible: JSON.parse(row.responsibleJson) as Address,
    reportTo: JSON.parse(row.reportToJson) as Address,
    ...(row.resultSchemaJson === null ? {} : { result: JSON.parse(row.resultSchemaJson) as TaskContract["result"] }),
  };
  if (row.status === "done" && row.outcomeJson !== null) {
    return { status: "done", task: contract.id, contract, outcome: JSON.parse(row.outcomeJson) as TaskOutcome };
  }
  return { status: "open", task: contract.id, contract };
}

function candidateTaskIds(seed: RecordId): string[] {
  const hash = createHash("sha256").update(`task\0${seed}`).digest("hex");
  const out: string[] = [];
  for (let len = ID_HASH_MIN; len <= ID_HASH_MAX; len += 1) {
    out.push(`${ID_PREFIXES.task}-${hash.slice(0, len)}`);
  }
  return out;
}

/** Indexed Drizzle-backed store for tasks and task updates. */
export class TaskStore {
  constructor(
    private readonly db: PluginDb,
    private readonly reader: () => JournalReader | undefined,
  ) {}

  /** Issue a deterministic `task-...` id for a seed record using indexed lookups. */
  issueId(seed: RecordId): TaskId {
    if (!this.db.open) return issueId("task", seed, []);
    const client = this.db.client;
    const existing = client
      .select({ id: tasksTable.id })
      .from(tasksTable)
      .where(eq(tasksTable.seedRecordId, seed))
      .limit(1)
      .get();
    if (existing !== undefined) return TaskId.parse(existing.id);

    const candidates = candidateTaskIds(seed);
    const taken = client
      .select({ id: tasksTable.id, seed: tasksTable.seedRecordId })
      .from(tasksTable)
      .where(inArray(tasksTable.id, candidates))
      .all() as IssuedId[];
    return issueId("task", seed, taken);
  }

  /** Resolve a task id, unique prefix, or unique suffix; throws `UnknownId` or `AmbiguousId`. */
  requireId(text: string): TaskId {
    if (!this.db.open) throw new UnknownId(text, "task");
    const exact = this.db.client.select({ id: tasksTable.id }).from(tasksTable).where(eq(tasksTable.id, text)).get();
    if (exact !== undefined) return TaskId.parse(exact.id);

    const bare = text.replace(/^…/, "");
    const ids =
      bare.length === 0
        ? this.db.client
            .select({ id: tasksTable.id })
            .from(tasksTable)
            .orderBy(asc(tasksTable.createdSeq), asc(tasksTable.id))
            .all()
            .map((row) => row.id)
        : (() => {
            const upper = prefixUpperBound(bare);
            const prefixCond =
              upper !== undefined
                ? and(gte(tasksTable.id, bare), lt(tasksTable.id, upper))
                : sql`substr(${tasksTable.id}, 1, ${bare.length}) = ${bare}`;
            const suffixCond = sql`length(${tasksTable.id}) >= ${bare.length} AND substr(${tasksTable.id}, -${bare.length}) = ${bare}`;
            return this.db.client
              .select({ id: tasksTable.id })
              .from(tasksTable)
              .where(or(prefixCond, suffixCond))
              .orderBy(asc(tasksTable.createdSeq), asc(tasksTable.id))
              .all()
              .map((row) => row.id);
          })();
    const matched = resolveId(text, ids, "task");
    if (matched === undefined) throw new UnknownId(text, "task");
    return TaskId.parse(matched);
  }

  /** O(1) lookup of one task's current state. */
  state(task: string): TaskState | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client.select().from(tasksTable).where(eq(tasksTable.id, task)).get();
    return row === undefined ? undefined : decodeState(row);
  }

  /** List tasks, optionally filtered by status, oldest first. */
  list(status?: TaskState["status"]): TaskState[] {
    if (!this.db.open) return [];
    const base = this.db.client.select().from(tasksTable);
    const filtered = status === undefined ? base : base.where(eq(tasksTable.status, status));
    return filtered.orderBy(asc(tasksTable.createdSeq), asc(tasksTable.id)).all().map(decodeState);
  }

  /** Open tasks assigned to one responsible address, oldest first. */
  assignedTo(responsible: Address): TaskContract[] {
    if (!this.db.open) return [];
    return this.db.client
      .select()
      .from(tasksTable)
      .where(and(eq(tasksTable.responsibleJson, stableJson(responsible)), eq(tasksTable.status, "open")))
      .orderBy(asc(tasksTable.createdSeq), asc(tasksTable.id))
      .all()
      .map((row) => decodeState(row).contract);
  }

  /** The journal record that created a task (O(1) lookup via indexed `seed_record_id`). */
  created(task: string): StoredRecord | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select({ seedRecordId: tasksTable.seedRecordId })
      .from(tasksTable)
      .where(eq(tasksTable.id, task))
      .get();
    if (row === undefined) return undefined;
    return this.reader()?.get(recordId(row.seedRecordId));
  }

  /** The sequence number of the task's creation record, for starting `ctx.wait`. */
  createdSeq(task: string): Seq | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select({ createdSeq: tasksTable.createdSeq })
      .from(tasksTable)
      .where(eq(tasksTable.id, task))
      .get();
    return row === undefined ? undefined : (row.createdSeq as Seq);
  }

  /** The record id of the task's authentic Assignment message (caused by creation). */
  assignmentRecordId(task: string): string | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select({ assignmentRecordId: tasksTable.assignmentRecordId })
      .from(tasksTable)
      .where(eq(tasksTable.id, task))
      .get();
    return row?.assignmentRecordId ?? undefined;
  }

  /** Whether any update written before `endSeq` has not yet been delivered as a message. */
  hasPendingUpdatesBefore(task: string, endSeq: Seq): boolean {
    if (!this.db.open) return false;
    const row = this.db.client
      .select({ recordId: taskUpdatesTable.recordId })
      .from(taskUpdatesTable)
      .where(and(eq(taskUpdatesTable.taskId, task), eq(taskUpdatesTable.delivered, 0), lt(taskUpdatesTable.seq, endSeq)))
      .limit(1)
      .get();
    return row !== undefined;
  }

  /** The record a call wrote first under an operation id (O(1) journal PK lookup). */
  written(operation: string): StoredRecord | undefined {
    return this.reader()?.get(recordId(`${operation}/emit/1`));
  }

  /** Insert a newly created task row (idempotent on duplicate id). */
  insertCreated(client: DrizzleDb, data: ReturnType<typeof TaskCreated.schema.parse>, record: Pick<StoredRecord, "id" | "seq">): void {
    client
      .insert(tasksTable)
      .values({
        id: data.id,
        seedRecordId: record.id,
        createdSeq: record.seq,
        status: "open",
        kind: data.kind,
        description: data.description,
        text: data.text,
        askedByJson: stableJson(data.askedBy),
        responsibleJson: stableJson(data.responsible),
        reportToJson: stableJson(data.reportTo),
        resultSchemaJson: data.result === undefined ? null : JSON.stringify(data.result),
        initiatorJson: data.initiator === undefined ? null : JSON.stringify(data.initiator),
        outcomeJson: null,
        assignmentRecordId: null,
      })
      .onConflictDoNothing({ target: tasksTable.id })
      .run();
  }

  /** Record a progress update for a task. */
  insertUpdate(client: DrizzleDb, data: ReturnType<typeof TaskUpdated.schema.parse>, record: Pick<StoredRecord, "id" | "seq">): void {
    client
      .insert(taskUpdatesTable)
      .values({
        recordId: record.id,
        taskId: data.task,
        seq: record.seq,
        text: data.text,
        dataJson: data.data === undefined ? null : JSON.stringify(data.data),
        delivered: 0,
      })
      .onConflictDoNothing({ target: taskUpdatesTable.recordId })
      .run();
  }

  /** Transition an open task to done with `WHERE status = 'open'` guard; returns true iff applied. */
  markDone(client: DrizzleDb, task: TaskId, outcome: TaskOutcome): boolean {
    const updated = client
      .update(tasksTable)
      .set({ status: "done", outcomeJson: JSON.stringify(outcome) })
      .where(and(eq(tasksTable.id, task), eq(tasksTable.status, "open")))
      .returning({ id: tasksTable.id })
      .all();
    return updated.length > 0;
  }

  /** Synchronize committed external message records and handler-emitted TaskDone records. */
  applyExternalRecords(records: readonly StoredRecord[]): void {
    if (!this.db.open) return;
    const relevant = records.filter(
      (record) =>
        (record.type === MessageSent.name && record.cause !== null) ||
        (record.type === TaskDone.name && record.actor.kind === "handler"),
    );
    if (relevant.length === 0) return;

    this.db.transaction((tx) => {
      for (const record of relevant) {
        if (record.type === TaskDone.name) {
          const parsed = TaskDone.schema.safeParse(record.data);
          if (parsed.success) this.markDone(tx.client, parsed.data.task, parsed.data.outcome);
        } else if (record.type === MessageSent.name && record.cause !== null) {
          const parsed = MessageSent.schema.safeParse(record.data);
          if (!parsed.success) continue;
          if (parsed.data.body.type === "assignment" && parsed.data.task !== undefined) {
            tx.client
              .update(tasksTable)
              .set({ assignmentRecordId: record.id })
              .where(
                and(
                  eq(tasksTable.id, parsed.data.task),
                  eq(tasksTable.seedRecordId, record.cause),
                  isNull(tasksTable.assignmentRecordId),
                ),
              )
              .run();
          } else if (parsed.data.body.type === "update") {
            tx.client
              .update(taskUpdatesTable)
              .set({ delivered: 1 })
              .where(eq(taskUpdatesTable.recordId, record.cause))
              .run();
          }
        }
      }
    });
  }

  /** Apply a batch of task and message records directly (used by unit tests). */
  applyRecords(records: readonly StoredRecord[]): void {
    if (!this.db.open) return;
    const relevant = records.filter(
      (record) =>
        record.type === TaskCreated.name ||
        record.type === TaskUpdated.name ||
        record.type === TaskDone.name ||
        record.type === MessageSent.name,
    );
    if (relevant.length === 0) return;

    this.db.transaction((tx) => {
      for (const record of relevant) {
        if (record.type === TaskCreated.name) {
          const parsed = TaskCreated.schema.safeParse(record.data);
          if (parsed.success) this.insertCreated(tx.client, parsed.data, record);
        } else if (record.type === TaskUpdated.name) {
          const parsed = TaskUpdated.schema.safeParse(record.data);
          if (parsed.success) this.insertUpdate(tx.client, parsed.data, record);
        } else if (record.type === TaskDone.name) {
          const parsed = TaskDone.schema.safeParse(record.data);
          if (parsed.success) this.markDone(tx.client, parsed.data.task, parsed.data.outcome);
        } else if (record.type === MessageSent.name && record.cause !== null) {
          const parsed = MessageSent.schema.safeParse(record.data);
          if (!parsed.success) continue;
          if (parsed.data.body.type === "assignment" && parsed.data.task !== undefined) {
            tx.client
              .update(tasksTable)
              .set({ assignmentRecordId: record.id })
              .where(
                and(
                  eq(tasksTable.id, parsed.data.task),
                  eq(tasksTable.seedRecordId, record.cause),
                  isNull(tasksTable.assignmentRecordId),
                ),
              )
              .run();
          } else if (parsed.data.body.type === "update") {
            tx.client
              .update(taskUpdatesTable)
              .set({ delivered: 1 })
              .where(eq(taskUpdatesTable.recordId, record.cause))
              .run();
          }
        }
      }
    });
  }
}
