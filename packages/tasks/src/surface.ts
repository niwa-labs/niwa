/**
 * Surface source, glance slice, and UI module manifest for `@niwa-labs/tasks`.
 *
 * Pure server module (zero React imports):
 * - Evaluates authorization and redaction strictly in `visible(auth, row)` before counting.
 * - Uses keyed invalidation on `task.created`, `task.updated`, and `task.done`.
 */

import { fileURLToPath } from "node:url";
import { z } from "zod";

import type { Address } from "@niwa-labs/core";
import type { CallerBinding } from "@niwa-labs/plugin";
import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Change,
  type Commit,
  type Item,
  type ReadContext,
  type ResolvedScope,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/surface/contract";

import { sameAddress, type TaskState } from "./owner.ts";
import { TaskCreated, TaskDone, TaskId, TaskUpdated } from "./records.ts";
import type { TaskContract } from "./records.ts";
import type { TaskStore } from "./store.ts";

export interface TaskSurfaceRow {
  readonly id: TaskId;
  readonly kind: TaskContract["kind"];
  readonly description: string;
  readonly askedBy: Address;
  readonly responsible: Address;
  readonly reportTo: Address;
  readonly hasResultSchema: boolean;
}

export interface TaskSafeRow {
  readonly id: TaskId;
  readonly kind: TaskContract["kind"];
  readonly description: string;
  readonly askedBy: Address;
  readonly responsible: Address;
  readonly reportTo: Address;
  readonly hasResultSchema: boolean;
  readonly redacted: boolean;
}

function rowFromState(state: TaskState): TaskSurfaceRow {
  return {
    id: state.contract.id,
    kind: state.contract.kind,
    description: state.contract.description,
    askedBy: state.contract.askedBy,
    responsible: state.contract.responsible,
    reportTo: state.contract.reportTo,
    hasResultSchema: state.contract.result !== undefined,
  };
}

function addressSummary(address: Address): string {
  switch (address.kind) {
    case "owner":
      return "Владелец";
    case "session":
      return `${address.harness} · ${address.id}`;
    default:
      return `${address.kind}:${address.id}`;
  }
}

function runIdOfAddress(address: Address): string | undefined {
  if (!("id" in address)) return undefined;
  if (address.kind === "client" && address.id.startsWith("run:")) return address.id.slice(4);
  if (/^run-[0-9a-z-]+$/i.test(address.id)) return address.id;
  return undefined;
}

function matchesRun(row: Pick<TaskSurfaceRow, "askedBy" | "responsible" | "reportTo">, run: string): boolean {
  return (
    runIdOfAddress(row.responsible) === run ||
    runIdOfAddress(row.askedBy) === run ||
    runIdOfAddress(row.reportTo) === run
  );
}

function matchesSessionAddress(address: Address, session: string): boolean {
  if (address.kind !== "session") return false;
  return address.id === session || `${address.harness} ${address.id}` === session;
}

function matchesSession(row: Pick<TaskSurfaceRow, "askedBy" | "responsible" | "reportTo">, session: string): boolean {
  return (
    matchesSessionAddress(row.responsible, session) ||
    matchesSessionAddress(row.askedBy, session) ||
    matchesSessionAddress(row.reportTo, session)
  );
}

function canViewTask(auth: ReadContext, row: TaskSurfaceRow, bind: CallerBinding): boolean {
  if (auth.isOwner) return true;
  const hasList = auth.canCall("task.list");
  const hasGet = auth.canCall("task.get", row.id);
  const hasAssigned = auth.canCall("task.assigned");
  if (!hasList && !hasGet && !hasAssigned) return false;
  if (hasList || hasGet) return true;

  const me = bind(auth.caller);
  if (me !== undefined) {
    return (
      sameAddress(me, row.responsible) ||
      sameAddress(me, row.askedBy) ||
      sameAddress(me, row.reportTo)
    );
  }
  if (auth.principal.kind === "run") {
    return matchesRun(row, auth.principal.id);
  }
  return false;
}

/** Build the tasks `Source`, `tasks.assigned` slice, and `tasks` UI module manifest. */
export function createTasksSurface(deps: {
  readonly store: TaskStore;
  readonly bind: CallerBinding;
}): {
  readonly source: Source<string, TaskSurfaceRow, TaskSafeRow>;
  readonly slices: readonly SliceSpec<TaskSafeRow>[];
  readonly uiModule: UiModule;
} {
  const source = defineSource<string, TaskSurfaceRow, TaskSafeRow>({
    id: "tasks.source",
    warmPartitions: ["default"],
    key: (row) => row.id,
    affected(commit: Commit): readonly Change<string>[] {
      const keys: string[] = [];
      let needsReset = false;
      for (const record of commit.records) {
        if (record.type === TaskCreated.name) {
          const id = (record.data as { readonly id?: unknown } | undefined)?.id;
          if (typeof id === "string" && id.length > 0) {
            if (!keys.includes(id)) keys.push(id);
          } else {
            needsReset = true;
          }
        } else if (record.type === TaskUpdated.name || record.type === TaskDone.name) {
          const task = (record.data as { readonly task?: unknown } | undefined)?.task;
          if (typeof task === "string" && task.length > 0) {
            if (!keys.includes(task)) keys.push(task);
          } else {
            needsReset = true;
          }
        }
      }
      if (needsReset) return [{ kind: "reset", partition: "default" }];
      return keys.length > 0 ? [{ kind: "keys", keys }] : [];
    },
    snapshot(_partition, at) {
      const rows = deps.store.list("open").map(rowFromState);
      return { rows, rev: `tasks:${String(at.seq)}:${String(rows.length)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      const rows: TaskSurfaceRow[] = [];
      for (const key of keys) {
        const parsed = TaskId.safeParse(key);
        if (!parsed.success) continue;
        const state = deps.store.state(parsed.data);
        if (state?.status === "open") {
          rows.push(rowFromState(state));
        }
      }
      return { rows, rev: `tasks:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row: TaskSurfaceRow): TaskSafeRow | null {
      if (!canViewTask(auth, row, deps.bind)) return null;
      if (auth.audience === "publicLine") {
        return {
          ...row,
          description: "Задача",
          redacted: true,
        };
      }
      return { ...row, redacted: false };
    },
    inScope(scope: ResolvedScope, row: TaskSafeRow): boolean {
      if (scope.kind === "run" && scope.run !== undefined) {
        return matchesRun(row, scope.run);
      }
      if (scope.kind === "session" && scope.session !== undefined) {
        return matchesSession(row, scope.session);
      }
      return true;
    },
  });

  const assignedSlice = defineSlice<TaskSafeRow>({
    id: "tasks.assigned",
    source,
    title: "Задачи",
    more: target.screen("tasks.list"),
    scopeMode: "any",
    select(row, ctx) {
      if (ctx.auth.isOwner) return true;
      const me = deps.bind(ctx.auth.caller);
      if (me !== undefined) return sameAddress(me, row.responsible);
      return true;
    },
    project(row, ctx): Item {
      const me = deps.bind(ctx.auth.caller);
      const directlyAssigned =
        (ctx.auth.isOwner && row.responsible.kind === "owner") ||
        (me !== undefined && sameAddress(me, row.responsible));
      const run = runIdOfAddress(row.responsible) ?? runIdOfAddress(row.askedBy);
      const subtitle = row.redacted
        ? undefined
        : `Ответственный: ${addressSummary(row.responsible)}`;
      return {
        id: `task/${row.id}`,
        subject: { kind: "task", id: row.id },
        severity: directlyAssigned ? "act" : "notice",
        short: row.kind,
        title: row.description,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: row.askedBy.kind === "owner" ? "system" : "agent",
        measures: [],
        open: target.entity("task", row.id),
        commands: ["task.report", "task.finish", "task.fail"],
        ...(run === undefined ? {} : { run }),
      };
    },
  });

  return {
    source,
    slices: [assignedSlice],
    uiModule: tasksUiModule(),
  };
}

/** Static `UiModule` manifest for `@niwa-labs/tasks`. */
export function tasksUiModule(): UiModule {
  return defineUiModule({
    id: "tasks",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "tasks.list",
        title: "Задачи",
        params: z.object({
          status: z.enum(["open", "done"]).optional(),
          cursor: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: ["task.create"],
        description: "Открытые и завершённые задачи",
      },
      {
        id: "tasks.task",
        title: "Задача",
        owns: "task",
        params: z.object({ id: z.string().min(1) }),
        layouts: ["full", "pane", "card"],
        commands: ["task.report", "task.finish", "task.fail"],
        description: "Карточка задачи, отчёты и завершение",
      },
    ],
  });
}
