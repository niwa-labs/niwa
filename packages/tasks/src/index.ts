/**
 * The tasks module: a task is a contract and nothing else.
 *
 * - **task.create** returns at once with the id niwa issues (`task-3fa9c2`); the Assignment goes to the
 *   responsible address. The creator gives a short description, and may declare the shape the result
 *   must have (`result`, a JSON Schema of an object).
 * - **task.report** is what the responsible party says while the work goes on.
 * - **task.finish** ends the task with its result, **task.fail** ends it as failed, with the reason.
 *   A task ends once: the first end stands. A result that does not fit the declared schema is
 *   refused, and the task stays open.
 * - **task.result** gives the result, and waits for it when the task is not done yet.
 * - **task.list** and **task.get** show the tasks; **task.assigned** shows the caller the open tasks
 *   it is responsible for, with the result schema of the ones that declared one.
 *
 * Where a task says to report, that is where the updates and the end go: the Update on every
 * report, the Result or the Failure when the task is done. Both go from the responsible party
 * to the address of the contract.
 *
 * The state of a task is folded from the journal (`owner.ts`, `ledger.ts`). The actions are values: a
 * responsible party holds the one it needs and calls it as a step of its own invocation.
 *
 * Who asks is who the caller is: a client asks as the address it is bound to, and only the host
 * and the handlers of plugins, which stand for nobody, may ask in another's name.
 */

import { z } from "zod";

import {
  ARTIFACT_THRESHOLD,
  DEFAULT_PAGE_LIMIT,
  ValidationError,
  action,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  sliceFieldUtf8,
} from "@niwa-labs/core";
import type { Action, ActionContext, Address, ArtifactStore, Caller } from "@niwa-labs/core";
import { bindingOf, plugin } from "@niwa-labs/plugin";
import type { CallerBinding, MessagesOptions, Plugin } from "@niwa-labs/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/surface/contract";
import { MessageSent, birthOf, messageSendRef } from "@niwa-labs/messages/records";
import type { MessageBody } from "@niwa-labs/messages/records";

import { TASKS_MIGRATIONS, TaskStore, taskUpdatesTable, tasksTable } from "./store.ts";
import { TaskRefusal, decide, sameAddress } from "./owner.ts";
import type { TaskState } from "./owner.ts";
import {
  CreateInput,
  FailInput,
  FinishInput,
  ReportInput,
  TaskEndOutput,
  taskAssigned,
  taskCreate,
  taskFail,
  taskFinish,
  taskGet,
  taskList,
  taskReport,
  taskResult as taskResultRef,
} from "./actions.ts";
import type { TaskEntity } from "./actions.ts";
import { TaskContract, TaskCreated, TaskDone, TaskId, TaskOutcome, TaskUpdated } from "./records.ts";
import { ExecutorAssignment, executorHandler, taskInternalEndAction } from "./executor.ts";
import { createTasksSurface } from "./surface.ts";

/** The actions that write facts about a task. */
export interface TaskActions {
  readonly create: Action<z.infer<typeof CreateInput>, { id: TaskId }, z.input<typeof CreateInput>>;
  readonly report: Action<z.infer<typeof ReportInput>, { task: TaskId }, z.input<typeof ReportInput>>;
  readonly finish: Action<
    z.infer<typeof FinishInput>,
    z.infer<typeof TaskEndOutput>,
    z.input<typeof FinishInput>
  >;
  readonly fail: Action<z.infer<typeof FailInput>, z.infer<typeof TaskEndOutput>, z.input<typeof FailInput>>;
}

/** What the plugin is given. */
export interface TasksOptions {
  /** The binding says what address a caller speaks as: the same one the messages module uses. */
  readonly messages?: MessagesOptions;
}

/** The tasks module. */
export function tasks(opts: TasksOptions = {}): Plugin {
  const bind = bindingOf(opts.messages);
  const waiters = new TaskWaiters();

  return plugin("tasks", (api) => {
    const journal = () => api.journal?.();
    api.db.migrate(TASKS_MIGRATIONS);
    const store = new TaskStore(api.db, journal);
    const surface = createTasksSurface({ store, bind });
    api.offer(SURFACE_SOURCE, surface.source);
    for (const slice of surface.slices) {
      api.offer(GLANCE_SLICE, slice);
    }
    api.offer(UI_MODULE, surface.uiModule);
    const written = taskActions(store, bind);
    const result = taskResultAction(store, waiters);
    const reads = taskReads(store, bind);

    api.declare(TaskCreated, TaskUpdated, TaskDone);

    api.action(written.create);
    api.action(written.report);
    api.action(written.finish);
    api.action(written.fail);
    api.action(result);
    api.action(reads.list);
    api.action(reads.get);
    api.action(reads.assigned);
    api.action(taskInternalEndAction(store));

    // Deliver task messages (assignment, updates, result/failure) strictly in journal seq order per task.
    api.on(
      [TaskCreated, TaskUpdated, TaskDone],
      {
        id: "task.messages",
        reentrant: { depth: 1 },
        concurrency: {
          by: (event) =>
            event.type === TaskCreated.name
              ? (event.data as z.output<typeof TaskCreated.schema>).id
              : (event.data as { task: string }).task,
        },
        requires: [MessageSent],
      },
      async (event, ctx) => {
        if (event.type === TaskCreated.name) {
          const data = event.data as z.output<typeof TaskCreated.schema>;
          await ctx.call(messageSendRef, {
            from: data.askedBy,
            to: data.responsible,
            task: data.id,
            body: {
              type: "assignment",
              text: data.text,
              kind: data.kind,
              ...(data.result === undefined ? {} : { result: data.result }),
            },
          });
          return;
        }
        if (event.type === TaskUpdated.name) {
          const data = event.data as z.output<typeof TaskUpdated.schema>;
          const contract = store.state(data.task)?.contract;
          if (contract === undefined) return;
          await ctx.call(messageSendRef, {
            from: contract.responsible,
            to: contract.reportTo,
            task: data.task,
            body: {
              type: "update",
              text: data.text,
              ...(data.data === undefined ? {} : { data: data.data }),
            },
          });
          return;
        }
        if (event.type === TaskDone.name) {
          const data = event.data as z.output<typeof TaskDone.schema>;
          const contract = store.state(data.task)?.contract;
          if (contract === undefined) return;
          await ctx.call(messageSendRef, {
            from: contract.responsible,
            to: contract.reportTo,
            task: data.task,
            body: outcomeBody(data.outcome, api.artifacts),
          });
        }
      },
    );

    // An assignment for an executor is work to do: the executor starts a session, asks it for
    // the result and ends the task with what the session said.
    api.on(ExecutorAssignment, { concurrency: Number.POSITIVE_INFINITY }, executorHandler(store, api.authorize));

    // Wake the callers waiting for the result: they read it from the store.
    api.on(
      TaskDone,
      { id: "task.done.wake" },
      (data) => {
        waiters.wake(data.task);
      },
    );
  }, { version: "1", summary: "Tracked tasks, progress reports, and typed outcomes" });
}

/** The callers that wait for the end of a task in this process, by task. */
export class TaskWaiters {
  readonly #by = new Map<string, Set<() => void>>();

  /** Watch for the end of a task. Watching starts before the state is read, so no end is missed. */
  watch(task: string): { woken: Promise<void>; stop(): void } {
    let wake = () => {};
    const woken = new Promise<void>((resolve) => (wake = resolve));
    const set = this.#by.get(task) ?? new Set();
    set.add(wake);
    this.#by.set(task, set);
    return {
      woken,
      stop: () => {
        set.delete(wake);
        if (set.size === 0 && this.#by.get(task) === set) this.#by.delete(task);
      },
    };
  }

  /** The task ended: wake whoever waits for it. */
  wake(task: string): void {
    const wakes = this.#by.get(task);
    this.#by.delete(task);
    for (const wake of wakes ?? []) wake();
  }

  /** How many tasks have a caller waiting. */
  get size(): number {
    return this.#by.size;
  }
}

/** The actions that write facts, made from the store and the binding of callers to addresses. */
export function taskActions(store: TaskStore, bind: CallerBinding): TaskActions {
  /** The address the caller speaks as; a caller that is bound to none speaks for nobody. */
  const speaksAs = (caller: Caller): Address => {
    const address = bind(caller);
    if (address === undefined) {
      throw new TaskRefusal("unbound", "the caller is not bound to an address, so it speaks for no task");
    }
    return address;
  };

  /**
   * Who asks for the work: the address the caller is bound to, and a payload that names another is
   * refused. The host and the handlers of plugins stand for nobody and may ask in another's name;
   * a client the binding does not know may not choose an address.
   */
  const askedBy = (caller: Caller, given: Address): Address => {
    const bound = bind(caller);
    if (bound === undefined) {
      if (caller.kind === "client") {
        throw new TaskRefusal("unbound", "the caller is not bound to an address, so it cannot ask for a task");
      }
      return given;
    }
    if (!sameAddress(bound, given)) {
      throw new TaskRefusal("not-asker", "a task is asked for by the address the caller speaks as, not by one the input names");
    }
    return bound;
  };

  const create = action(taskCreate, {
    // A task is made once: a create that was cut off may have made the task, and a second
    // create of the same task is refused. So the call is not made again.
    recovery: "do-not-repeat",
    effect: "record",
    world: "niwa",
    async run(input, ctx) {
      const contract: TaskContract = { ...input, askedBy: askedBy(ctx.caller, input.askedBy), id: store.issueId(birthOf(ctx)) };
      decide(store.state(contract.id), { kind: "create", contract });
      const data = { ...contract, ...(ctx.caller.kind === "client" ? { initiator: ctx.caller.principal } : {}) };
      ctx.db.transaction((tx) => {
        const record = tx.emit(TaskCreated, data);
        store.insertCreated(tx.client, data, record);
      });
      return { id: contract.id };
    },
  });

  const report = action(taskReport, {
    // A report is a fact written on the task: the same report may be written again, so
    // it may be made again. One that was written before the task ended stands after it.
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    async run(input, ctx) {
      decide(store.state(input.task), {
        kind: "report",
        task: input.task,
        by: speaksAs(ctx.caller),
      });
      ctx.db.transaction((tx) => {
        const record = tx.emit(TaskUpdated, input);
        store.insertUpdate(tx.client, input, record);
      });
      return { task: input.task };
    },
  });

  /** End a task with an outcome: the fact is written once, and the first end stands. */
  const end = async (
    ctx: ActionContext,
    task: TaskId,
    outcome: TaskOutcome,
    includeResult?: boolean,
  ): Promise<z.infer<typeof TaskEndOutput>> => {
    decide(store.state(task), { kind: "finish", task, by: speaksAs(ctx.caller), outcome });
    ctx.db.transaction((tx) => {
      tx.emit(TaskDone, { task, outcome });
      store.markDone(tx.client, task, outcome);
    });
    const status = outcome.status === "failure" ? ("failed" as const) : ("done" as const);
    return {
      task,
      status,
      ...(includeResult === true ? { outcome } : {}),
    };
  };

  const finish = action(taskFinish, {
    // A task ends once: an end that was cut off may have written it, so it is not made again.
    recovery: "do-not-repeat",
    effect: "record",
    world: "niwa",
    run: (input, ctx) => end(ctx, input.task, { status: "result", result: input.result }, input.includeResult),
  });

  const fail = action(taskFail, {
    // The same as finish: the end may have been written.
    recovery: "do-not-repeat",
    effect: "record",
    world: "niwa",
    run: (input, ctx) => end(ctx, input.task, { status: "failure", reason: input.reason }, input.includeResult),
  });

  return { create, report, finish, fail };
}

/** What a task is, as `task.get` shows it. */
function entityOf(
  state: TaskState,
  opts: { readonly detail?: "summary" | "full"; readonly includeSchema?: boolean } = {},
): TaskEntity {
  const full = opts.detail === "full";
  const { contract } = state;
  const includeText = full || contract.text !== contract.description;
  const includeReportTo = full || !sameAddress(contract.reportTo, contract.askedBy);
  const includeSchema = state.status === "open" || opts.includeSchema === true || full;
  return {
    id: contract.id,
    kind: contract.kind,
    description: contract.description,
    ...(includeText ? { text: contract.text } : {}),
    askedBy: contract.askedBy,
    responsible: contract.responsible,
    ...(includeReportTo ? { reportTo: contract.reportTo } : {}),
    ...(includeSchema && contract.result !== undefined ? { result: contract.result } : {}),
    status: state.status,
    ...(state.status === "done" ? { outcome: state.outcome } : {}),
  };
}

const TASK_CURSOR_KEY = z.tuple([z.number().int().nonnegative(), z.string().min(1)]);

/** The actions that read tasks: the list, one task, and the open tasks of the caller. */
function taskReads(store: TaskStore, bind: CallerBinding) {
  const list = action(taskList, {
    recovery: "repeat",
    effect: "read",
    world: "niwa",
    run: async (input) => {
      if (input.status !== undefined && input.allStatuses === true) {
        throw new ValidationError("status and allStatuses cannot be used together");
      }
      const effectiveStatus = input.allStatuses === true ? undefined : (input.status ?? "open");
      const pageLimit = input.limit ?? DEFAULT_PAGE_LIMIT;
      const filterHash = hashCursorFilter({
        status: effectiveStatus ?? null,
        allStatuses: input.allStatuses === true,
        responsible: input.responsible ?? null,
        askedBy: input.askedBy ?? null,
        kind: input.kind ?? null,
      });
      const beforeCursor =
        input.cursor === undefined
          ? undefined
          : decodeCursor(input.cursor, {
              action: "task.list",
              filterHash,
              keySchema: TASK_CURSOR_KEY,
            }).key;

      const rows = store.listPage({
        status: effectiveStatus,
        responsible: input.responsible,
        askedBy: input.askedBy,
        kind: input.kind,
        beforeCursor,
        limit: pageLimit + 1,
      });
      const hasMore = rows.length > pageLimit;
      const page = rows.slice(0, pageLimit);
      const last = page.at(-1);
      return {
        items: page.map(({ state }) => ({
          id: state.contract.id,
          description: state.contract.description,
          status: state.status,
          kind: state.contract.kind,
          responsible: state.contract.responsible,
          askedBy: state.contract.askedBy,
        })),
        ...(hasMore && last !== undefined
          ? {
              nextCursor: encodeCursor({
                a: "task.list",
                f: filterHash,
                k: [last.createdSeq, last.state.contract.id],
              }),
              hasMore: true as const,
            }
          : {}),
      };
    },
  });

  const get = action(taskGet, {
    recovery: "repeat",
    effect: "read",
    world: "niwa",
    run: async (input) => {
      const id = store.requireId(input.id);
      const state = store.state(id);
      if (state === undefined) throw new TaskRefusal("unknown", `the task "${id}" does not exist`);
      return entityOf(state, { detail: input.detail, includeSchema: input.includeSchema });
    },
  });

  const assigned = action(taskAssigned, {
    recovery: "repeat",
    effect: "read",
    world: "niwa",
    run: async (input, ctx) => {
      const me = bind(ctx.caller);
      if (me === undefined) return { tasks: [] };
      const pageLimit = input.limit ?? DEFAULT_PAGE_LIMIT;
      const filterHash = hashCursorFilter({
        responsible: me,
        task: input.task ?? null,
      });
      const beforeCursor =
        input.cursor === undefined
          ? undefined
          : decodeCursor(input.cursor, {
              action: "task.assigned",
              filterHash,
              keySchema: TASK_CURSOR_KEY,
            }).key;
      const rows = store.assignedPage({
        responsible: me,
        task: input.task,
        beforeCursor,
        limit: pageLimit + 1,
      });
      const hasMore = rows.length > pageLimit;
      const page = rows.slice(0, pageLimit);
      const last = page.at(-1);
      return {
        tasks: page.map(({ contract }) => ({
          task: contract.id,
          description: contract.description,
          ...(contract.result === undefined ? {} : { result: contract.result }),
        })),
        ...(hasMore && last !== undefined
          ? {
              nextCursor: encodeCursor({
                a: "task.assigned",
                f: filterHash,
                k: [last.createdSeq, last.contract.id],
              }),
              hasMore: true as const,
            }
          : {}),
      };
    },
  });

  return { list, get, assigned };
}

/**
 * The action that gives the result of a task, and waits for it when the task is not done.
 *
 * Inside an invocation the wait is the invocation's own: it is waiting for the end of the task, it
 * holds nothing in memory and it survives a restart. It looks from the creation of the task, so an
 * end written between the read and the wait is not missed. A direct call has no invocation to
 * suspend: it blocks in this process until the end is written.
 */
export function taskResultAction(store: TaskStore, waiters: TaskWaiters) {
  return action(taskResultRef, {
    // The result is read from the store: it may be asked again.
    recovery: "repeat",
    effect: "read",
    world: "niwa",
    async run(input) {
      if (input.field === undefined && (input.offsetBytes !== undefined || input.maxBytes !== undefined)) {
        throw new ValidationError('offsetBytes and maxBytes require field: "result"');
      }
      for (;;) {
        const watch = waiters.watch(input.task);
        try {
          const state = store.state(input.task);
          if (state === undefined) {
            throw new TaskRefusal("unknown", `the task "${input.task}" does not exist`);
          }
          if (state.status === "done") {
            if (input.field === "result") {
              if (state.outcome.status === "failure") {
                return { task: input.task, outcome: state.outcome };
              }
              const chunk = sliceFieldUtf8({
                field: "result",
                content: JSON.stringify(state.outcome.result),
                offsetBytes: input.offsetBytes,
                maxBytes: input.maxBytes,
              });
              return { task: input.task, chunk };
            }
            return { task: input.task, outcome: state.outcome };
          }
          await watch.woken;
        } finally {
          watch.stop();
        }
      }
    },
  });
}

/**
 * The body of the message that says how the task ended: the Result, or the Failure.
 *
 * The text says what came of it, so a reader that only unfolds the envelope knows how the work
 * went; the result and the reason are carried along as they are. What is too large for a message
 * is kept as an artifact: the message says so and points at it, and `task.result` still gives the
 * whole of it.
 */
function outcomeBody(outcome: TaskOutcome, artifacts: ArtifactStore): MessageBody {
  if (outcome.status === "failure") {
    if (Buffer.byteLength(outcome.reason) <= ARTIFACT_THRESHOLD) {
      return { type: "failure", text: outcome.reason, reason: outcome.reason };
    }
    const kept = artifacts.put(outcome.reason, "text/plain");
    const start = `${outcome.reason.slice(0, PREVIEW_CHARS)}…`;
    return { type: "failure", text: start, reason: start, data: { artifact: kept } };
  }
  const text = textOf(outcome.result);
  if (Buffer.byteLength(text) <= ARTIFACT_THRESHOLD) {
    return { type: "result", text, data: outcome.result };
  }
  const kept = artifacts.put(JSON.stringify(outcome.result), "application/json");
  return {
    type: "result",
    text: `The result is ${String(kept.size)} bytes, too large to carry in a message: it is kept as an artifact, and task.result gives it whole. It begins: ${text.slice(0, PREVIEW_CHARS)}…`,
    data: { artifact: kept },
  };
}

/** How much of a text that is too large for a message the message still shows. */
const PREVIEW_CHARS = 1000;

/**
 * The text of a result: what it is, as a reader sees it.
 *
 * A body always carries text, so a result that says nothing in words still says that the work
 * is done.
 */
function textOf(result: unknown): string {
  if (typeof result === "string") return result.length === 0 ? "the task is done" : result;
  if (result === undefined) return "the task is done";
  try {
    return JSON.stringify(result) ?? "the task is done";
  } catch {
    return "the task is done";
  }
}

export {
  CreateInput,
  FailInput,
  FinishInput,
  OutcomeOutput,
  ReportInput,
  TaskEndOutput,
  TaskEntity,
  TaskListItem,
  TaskResultOutput,
  TaskStatus,
  taskAssigned,
  taskCreate,
  taskFail,
  taskFinish,
  taskGet,
  taskList,
  taskReport,
  taskResult,
} from "./actions.ts";
export { TaskCreated, TaskDone, TaskId, TaskUpdated, TASK_TYPES } from "./records.ts";
export type { TaskContract, TaskKind, TaskOutcome } from "./records.ts";
export { TaskRefusal, decide, fitsRecord, fold, sameAddress, stateOf } from "./owner.ts";
export type { Command, TaskRefusalCode, TaskState } from "./owner.ts";
export { TASKS_MIGRATIONS, TaskStore, taskUpdatesTable, tasksTable } from "./store.ts";
export { ExecutorAssignment, executor, executorHandler } from "./executor.ts";
export type { Strategy, TaskAnswer } from "./strategy.ts";
export { createTasksSurface, tasksUiModule } from "./surface.ts";
export type { TaskSafeRow, TaskSurfaceRow } from "./surface.ts";
