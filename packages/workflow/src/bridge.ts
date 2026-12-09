/**
 * Shared helpers and error classes for workflow script execution.
 */

import { actionName } from "@niwa-labs/core";
import { z } from "zod";

import type { ScopeClosed, ScopeSettled } from "./records.ts";

/** The name of the wait of a script as a step. */
export const WAIT_NAME = actionName("workflow.script.wait");

/** The name of a multi-channel `wait.any` step. */
export const WAIT_ANY_NAME = actionName("workflow.wait.any");

/** Action name of a durable wait on an already-created request id (`requests.wait`). */
export const REQUEST_WAIT_NAME = actionName("workflow.request.wait");

/** The name of a durable sleep step. */
export const SLEEP_NAME = actionName("workflow.script.sleep");

/** The actions a call asks a session to see: `visible` of an agent call, `visible.actions` of the sessions module's own. */
const Visible = z.object({
  visible: z.union([z.array(z.string()), z.object({ actions: z.array(z.string()).optional() })]).optional(),
});

/** What a call of a session start asks its session to see; nothing for any other call. */
export function visibleOf(name: string, input: unknown): readonly string[] {
  if (name !== "session.start" && !name.startsWith("session.start.") && name !== "session.resume") return [];
  const asked = Visible.safeParse(input);
  const visible = asked.success ? asked.data.visible : undefined;
  return (Array.isArray(visible) ? visible : visible?.actions) ?? [];
}

/** What a read of records answers, as far as the versions of its records go. */
const ReadAnswer = z.looseObject({ records: z.array(z.looseObject({ type: z.string(), schema: z.number() })) });

/** The answer of a read without the records of a type named at a version that are of another version. */
export function ofVersions(read: unknown, versions: Readonly<Record<string, number>>): unknown {
  const answer = ReadAnswer.parse(read);
  return { ...answer, records: answer.records.filter((row) => versions[row.type] === undefined || versions[row.type] === row.schema) };
}

/** The question of an `ask` was cancelled: the script gets this error, and it can catch it. */
export class AskCancelled extends Error {
  override name = "AskCancelled";
  constructor(message = "the question was cancelled") {
    super(message);
  }
}

/** Nobody answered the question of an `ask` within its timeout: the script gets this error, and it can catch it. */
export class AskExpired extends Error {
  override name = "AskExpired";
  constructor(message = "nobody answered the question in time") {
    super(message);
  }
}

/** What a group of branches answers when it opens: the limit from outside, its deadline, and what the run knows of it already. */
export interface ScopeOpenAnswer {
  concurrency?: number;
  deadline?: number;
  /** The outcomes the run committed for its branches before, by key: their places among the outcomes of the group. */
  known: Array<{ key: string; order: number; outcome: z.infer<typeof ScopeSettled.schema>["outcome"] }>;
  /** How the group closed before, when the run closed it already. */
  closed?: z.infer<typeof ScopeClosed.schema>["outcome"];
}

/** The mark of an error that pauses the run: a branch of the script that meets it does not take it as its outcome. */
const PAUSES_RUN = Symbol.for("niwa.workflow.pausesRun");

/** Mark an error as one that pauses the run. */
export function pausesRun(error: unknown): unknown {
  if (error instanceof Error) Object.defineProperty(error, PAUSES_RUN, { value: true });
  return error;
}

/** Whether an error pauses the run: a step of the script did not complete. */
export function isPausing(error: unknown): boolean {
  return error instanceof Error && (error as { [PAUSES_RUN]?: boolean })[PAUSES_RUN] === true;
}
