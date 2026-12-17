/**
 * The actions of the tasks module, as typed references: name, description and the two schemas.
 *
 * A caller imports these to call a task action with the input and the output checked by the type
 * checker, on the host and on a client, without any data of the module. The module's factory builds
 * its real actions from the same references (`action(taskCreate, { recovery, run })`), so the
 * schemas here are the ones the host checks against.
 */

import { z } from "zod";

import {
  Address,
  EntityDescription,
  FieldChunkSchema,
  IdText,
  JsonSchemaValue,
  JsonValueSchema,
  SUMMARY_HARD_MAX_BYTES,
  actionRef,
} from "@niwa-labs/core";

import { TaskContract, TaskId, TaskKind, TaskOutcome } from "./records.ts";

const ResultSchema = JsonSchemaValue;

/** The input of the action that makes a task: the contract without its id, which niwa issues. */
export const CreateInput = z.strictObject({
  kind: TaskKind.describe("Task category slug"),
  description: EntityDescription.describe("One-line summary (3-60 chars)"),
  text: z.string().min(1).describe("Full task instructions"),
  askedBy: Address.describe("Caller's bound address"),
  responsible: Address.describe("Assignee address (agent or executor)"),
  reportTo: Address.describe("Address receiving progress and completion messages"),
  result: ResultSchema.optional().describe("JSON Schema object validating task.finish output"),
});

/** The input of the action that reports on a task. */
export const ReportInput = z.object({
  task: TaskId.describe("Open task id (task-...)"),
  text: z.string().min(1).describe("Progress update message"),
  data: JsonValueSchema.optional().describe("Optional structured progress data"),
});

/** The input of the action that finishes a task with a result. */
export const FinishInput = z.object({
  task: TaskId.describe("Assigned open task id (task-...)"),
  /** The result of the work: when the task declared a result schema, it must fit it. */
  result: JsonValueSchema.describe("Result value matching the task's result schema"),
  includeResult: z.boolean().optional().describe("Echo full result payload in receipt"),
});

/** The input of the action that ends a task as failed. */
export const FailInput = z.object({
  task: TaskId.describe("Assigned open task id (task-...)"),
  /** Why the work did not succeed. */
  reason: z.string().min(1).describe("Failure explanation"),
  includeResult: z.boolean().optional().describe("Echo full failure outcome in receipt"),
});

/** Canonical full outcome wrapper (retained for compatibility with `task.result`). */
export const OutcomeOutput = z.object({ task: TaskId, outcome: TaskOutcome });

/** Compact receipt returned by `task.finish` and `task.fail` (with optional `outcome` when `includeResult: true`). */
export const TaskEndOutput = z.object({
  task: TaskId,
  status: z.enum(["done", "failed"]),
  outcome: TaskOutcome.optional(),
});
export type TaskEndOutput = z.infer<typeof TaskEndOutput>;

/** Output of `task.result`: full outcome by default, or UTF-8 chunk when `field: "result"` is requested. */
export const TaskResultOutput = z.object({
  task: TaskId,
  outcome: TaskOutcome.optional(),
  chunk: FieldChunkSchema.optional(),
});
export type TaskResultOutput = z.infer<typeof TaskResultOutput>;

export const taskCreate = actionRef("task.create", {
  description:
    "Create a background task with assignee, reporter, and optional result JSON Schema, returning its task id immediately.",
  input: CreateInput,
  output: z.object({ id: TaskId }),
});

export const taskReport = actionRef("task.report", {
  description: "Post an interim progress update and optional structured payload on an open task.",
  input: ReportInput,
  output: z.object({ task: TaskId }),
});

export const taskFinish = actionRef("task.finish", {
  description:
    "Complete an open task with a result matching its declared schema. Returns outcome status; inspect via task.get or CLI task.result.",
  input: FinishInput,
  output: TaskEndOutput,
});

export const taskFail = actionRef("task.fail", {
  description: "End an open task as failed with an error reason.",
  input: FailInput,
  output: TaskEndOutput,
});

export const taskResult = actionRef("task.result", {
  description:
    "Read a task's settled outcome, waiting durably inside workflows until the task finishes or fails.",
  blocking: true,
  input: z.object({
    task: TaskId.describe("Task id (task-...) to read or await"),
    field: z.literal("result").optional().describe("Pass \"result\" to read large outcomes in chunks"),
    offsetBytes: z.number().int().nonnegative().optional().describe("UTF-8 byte offset for chunked result read"),
    maxBytes: z
      .number()
      .int()
      .min(1024)
      .max(SUMMARY_HARD_MAX_BYTES)
      .optional()
      .describe("Max UTF-8 bytes per chunk (1024-65536)"),
  }),
  output: TaskResultOutput,
});

/** Whether a task is still being worked on. */
export const TaskStatus = z.enum(["open", "done"]);

/** One task as `task.get` shows it: compact summary omits duplicated `text`/`reportTo` and post-completion `result` schema. */
export const TaskEntity = z.object({
  id: TaskId,
  kind: TaskKind,
  description: EntityDescription,
  text: z.string().min(1).optional(),
  askedBy: Address,
  responsible: Address,
  reportTo: Address.optional(),
  result: ResultSchema.optional(),
  status: TaskStatus,
  outcome: TaskOutcome.optional(),
});
export type TaskEntity = z.infer<typeof TaskEntity>;

export const TaskListItem = z.object({
  id: TaskId,
  description: EntityDescription,
  status: TaskStatus,
  kind: TaskKind,
  responsible: Address,
  askedBy: Address.optional(),
});

export const taskList = actionRef("task.list", {
  description:
    "List task summaries, newest first. Defaults to open tasks (limit 20); pass status or allStatuses for history, and task.get for full contract.",
  input: z.object({
    status: TaskStatus.optional().describe("Filter by status (\"open\" or \"done\")"),
    allStatuses: z.boolean().optional().describe("Include both open and done tasks (conflicts with status)"),
    responsible: Address.optional().describe("Filter by assignee address"),
    askedBy: Address.optional().describe("Filter by creator address"),
    kind: z.string().min(1).optional().describe("Filter by task kind"),
    limit: z.number().int().min(1).max(100).optional().describe("Max tasks per page (default 20, max 100)"),
    cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    items: z.array(TaskListItem),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const taskGet = actionRef("task.get", {
  description:
    "Read a task's instructions, parties, status, and outcome by id or unique fragment. Pass includeSchema on done tasks for result JSON Schema.",
  input: z.object({
    id: IdText.describe("Task id (task-...) or unique fragment"),
    includeSchema: z.boolean().optional().describe("Include result JSON Schema even after completion"),
    detail: z.enum(["summary", "full"]).optional().describe("Include duplicated text/reportTo fields"),
  }),
  output: TaskEntity,
});

/** The open tasks that the caller is responsible for, each with the schema its result must fit when it declared one. */
export const taskAssigned = actionRef("task.assigned", {
  description:
    "List open tasks currently assigned to the caller with their required result schemas (default limit 20).",
  input: z.object({
    task: TaskId.optional().describe("Filter to one specific assigned task id"),
    limit: z.number().int().min(1).max(100).optional().describe("Max tasks per page (default 20, max 100)"),
    cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    tasks: z.array(z.object({ task: TaskId, description: TaskContract.shape.description, result: ResultSchema.optional() })),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});
