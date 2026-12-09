/**
 * The agent action of a harness: what an `ask()` call of a script goes to when it names that
 * harness.
 *
 * It starts a session and asks it for the answer: one call is one session and one answer. The
 * sessions module is reached through the typed references of its actions, the way the tasks module
 * reaches it, so the workflow module names no harness kind and its calls are checked against the
 * schemas the sessions module really serves. The one thing it takes from the sessions module is
 * the name of the action that answers a question: the session of an agent call must see it, or a
 * harness that cannot answer by itself never answers at all.
 */

import type { Action, ActionContext } from "@niwa-labs/core";
import { DESCRIPTION_MAX, DESCRIPTION_MIN, EntityDescription, JsonSchemaValue, action } from "@niwa-labs/core";
import { WorktreeOption, gitWorktreeCreate, gitWorktreeGet, gitWorktreeRemove } from "@niwa-labs/git/records";
import { PromptSchema, SessionModeSchema, ToolsModeSchema, blocksOf, withBlocks } from "@niwa-labs/harness";
import type { OptionBlocks } from "@niwa-labs/harness";
import { SessionBoxSchema } from "@niwa-labs/sandbox";
import { SUBMIT_ANSWER_ACTION, TurnEffectsSchema, harnessGet, sessionAsk, sessionEnd, sessionStart } from "@niwa-labs/sessions/records";
import { z } from "zod";

import { agentActionName } from "./language.ts";

/**
 * The niwa actions the session of an agent call sees.
 *
 * The action that answers a question is among them: a harness that cannot answer by itself
 * answers through it, and a session that does not see it can never answer at all.
 */
const VISIBLE_ACTIONS: readonly string[] = [SUBMIT_ANSWER_ACTION];

/** What the adapter of a harness knows of what a session may be started with: the models and the efforts it lists. */
export interface HarnessLaunch {
  readonly models?: readonly string[];
  readonly efforts?: readonly string[];
}

/** A text that is one of the listed, or any non-empty text when the adapter lists none. */
function oneOf(listed: readonly string[] | undefined): z.ZodType<string, string> {
  const [first, ...rest] = listed ?? [];
  return first === undefined ? z.string().min(1) : z.enum([first, ...rest]);
}

/**
 * The fields of an agent call. The model and the effort are the listed ones where the adapter lists them. Which block
 * the harness takes is the sessions module's to say, so it is checked when the call runs (`requireOwnBlock`), and what
 * is in it is checked by the schema of the harness's kind when `session.start` takes it.
 */
const agentFields = (launch: HarnessLaunch) =>
  z.object({
    prompt: z.union([z.string(), PromptSchema]).optional(),
    harness: z.string().optional(),
    label: z.string().optional(),
    /** The actions (names or masks) the session sees besides the one that answers. */
    visible: z.array(z.string()).optional(),
    tools: ToolsModeSchema.optional(),
    /** The model of the session, for its whole life. */
    model: oneOf(launch.models).optional(),
    /** The effort of the session, for its whole life. */
    effort: oneOf(launch.efforts).optional(),
    /** The working mode of the session, for its whole life. */
    mode: SessionModeSchema.optional(),
    /** The directory the session starts in. */
    cwd: z.string().min(1).optional(),
    /** Run the session in a new git worktree; removed when the call ends with it clean and no new commit. */
    worktree: WorktreeOption.optional(),
    /** The JSON Schema the answer must pass. Absent: the answer is text. */
    schema: JsonSchemaValue.optional(),
    effects: TurnEffectsSchema.optional(),
    /** How long, in milliseconds, a turn of the session may go with no progress before it counts as stuck. */
    stuckAfter: z.number().int().positive().optional(),
    /** The session's box access, or a request for a plain session. */
    box: SessionBoxSchema.optional(),
  });

/** Every key of an agent call that is not one of its fields is an options block, an object named after the kind. */
const agentInput = (harness: string, launch: HarnessLaunch) =>
  withBlocks(agentFields(launch), (key) => `the agent call of the harness "${harness}" has no field "${key}"`);

/** The names of the fields of an agent call. */
const AGENT_FIELDS: readonly string[] = Object.keys(agentFields({}).shape);

/**
 * Refuse, before a session is started, a block that is not the one the sessions module binds the harness to
 * (`harness.get`): the kind of a harness is the sessions module's to know.
 */
async function requireOwnBlock(harness: string, given: object, ctx: ActionContext): Promise<void> {
  const blocks = Object.keys(blocksOfCall(harness, given));
  if (blocks.length === 0) return;
  const { block: own } = await ctx.step(harnessGet, { name: harness });
  const foreign = blocks.filter((block) => block !== own);
  if (foreign.length === 0) return;
  throw new Error(
    own === undefined
      ? `the harness "${harness}" takes no options (asked for "${foreign.join('", "')}")`
      : `the harness "${harness}" takes the "${own}" options block only (asked for "${foreign.join('", "')}")`,
  );
}
/** The blocks of an agent call; a key that is neither a field nor a block is refused, naming the harness. */
function blocksOfCall(harness: string, input: object): OptionBlocks {
  try {
    return blocksOf(input, AGENT_FIELDS);
  } catch (error) {
    throw new Error(`the agent call of the harness "${harness}": ${error instanceof Error ? error.message : String(error)}`);
  }
}

type AgentInput = z.output<ReturnType<typeof agentInput>>;
type AgentInputGiven = z.input<ReturnType<typeof agentInput>>;

/**
 * What an agent call answers: `{ answer }` with the text the session gave, or, when the call
 * carries a schema, the value that passed it.
 */
const AgentOutput = z.unknown();

/** The worktree an agent call leaves behind: where the work is, and whether it changed anything. */
export const AgentWorktree = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
  branch: z.string().min(1),
  /** Uncommitted changes, or commits its base does not have. */
  changed: z.boolean(),
});
export type AgentWorktree = z.infer<typeof AgentWorktree>;

/** Whether a JSON Schema describes an object, so a field can ride along with the answer. */
function isObjectSchema(schema: JsonSchemaValue): boolean {
  return typeof schema === "object" && schema !== null && (schema as { type?: unknown }).type === "object";
}

/** The worktree an agent call asks git.worktree.create for: the description is the call's label, else the first line of its prompt. */
function worktreeAsked(
  option: WorktreeOption,
  label: string | undefined,
  prompt: string,
): { repo?: string; base?: string; description: EntityDescription } {
  const asked = option === true ? {} : option;
  if (asked.description !== undefined) return { ...asked, description: asked.description };
  const line = (label ?? prompt).split("\n").map((part) => part.trim()).find((part) => part.length > 0) ?? "";
  const text = line.length >= DESCRIPTION_MIN ? line.slice(0, DESCRIPTION_MAX).trim() : "an agent call";
  return { ...asked, description: EntityDescription.parse(text.length >= DESCRIPTION_MIN ? text : "an agent call") };
}

/** The schema the answer of a session must pass when the call names none. */
const ANSWER_SCHEMA: JsonSchemaValue = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
};

/**
 * The action `session.start.<harness>`: it starts a session of the harness and asks it.
 *
 * The session is started without a prompt: the question carries the work, so the session answers
 * once, and the answer is a value that passed the schema: the schema of the call, else `{ answer }`.
 * An answer that does not pass it is refused by `session.ask` (see there), so none enters the journal.
 * An options block other than the one the sessions module binds the harness to fails the call before a session starts.
 */
export function sessionAgent(harness: string, launch: HarnessLaunch = {}): Action<AgentInput, unknown, AgentInputGiven> {
  return action(String(agentActionName(harness)), {
    description: `Starts a session of the harness "${harness}" and, when given a prompt, asks it and closes it.`,
    input: agentInput(harness, launch),
    output: AgentOutput,
    // A session is started and asked: a call that was cut off may have done both.
    recovery: "do-not-repeat",
    // Every effect is a nested step: a call cut off while the session it asked worked on is entered
    // again once the question's own check completes it from the session's receipt.
    reentersOnNestedCheck: true,
    effect: "write",
    world: "local",
    run: async (input, ctx) => {
      if (input.prompt !== undefined && input.effects !== undefined) {
        throw new Error("an agent call with a prompt does not accept session effects; use a tracked send");
      }
      await requireOwnBlock(harness, input, ctx);
      const answerSchema = input.schema ?? ANSWER_SCHEMA;
      if (input.worktree !== undefined && !isObjectSchema(answerSchema)) {
        throw new Error("an agent call with a worktree answers an object, so the worktree can ride along: give it a schema of an object");
      }
      // The session is the run's: started as the run, it is held to the run's grant (its box, its tools),
      // as every call of the script is.
      const run = ctx.caller.kind === "client" ? ctx.caller.principal : undefined;
      const as = run === undefined ? {} : { as: run };
      let worktree: { id: string; path: string; branch: string } | undefined;
      if (input.worktree !== undefined) {
        const promptText = typeof input.prompt === "string" ? input.prompt : input.prompt?.sections[0]?.text ?? "workflow session";
        const asked = worktreeAsked(input.worktree, input.label, promptText);
        const created = await ctx.step(gitWorktreeCreate, {
          repo: asked.repo ?? input.cwd ?? process.cwd(),
          ...(asked.base === undefined ? {} : { base: asked.base }),
          description: asked.description,
        }, as);
        worktree = { id: created.id, path: created.path, branch: created.branch };
      }
      const cwd = worktree?.path ?? input.cwd;
      const started = await ctx.step(sessionStart, {
        harness,
        prompt: "",
        ...(input.effects === undefined ? {} : { effects: input.effects }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.effort === undefined ? {} : { effort: input.effort }),
        ...(input.tools === undefined ? {} : { tools: input.tools }),
        ...(input.mode === undefined ? {} : { mode: input.mode }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(input.stuckAfter === undefined ? {} : { stuckAfter: input.stuckAfter }),
        ...(input.box === undefined ? {} : { box: input.box }),
        ...blocksOfCall(harness, input),
        visible: { actions: [...new Set([...VISIBLE_ACTIONS, ...(input.visible ?? [])])], disabledTools: [] },
      }, as);
      if (input.prompt === undefined) {
        return worktree === undefined ? started : { ...started, worktree };
      }
      const { session } = started;
      // A parked turn will re-enter this step. Keep its session until it has an answer.
      const { value } = await ctx.step(sessionAsk, {
        session,
        prompt: input.prompt,
        schema: answerSchema,
      }, as);
      await ctx.step(sessionEnd, { session, reason: "workflow question finished" }, as);
      if (worktree === undefined) return value;
      // The worktree goes when the work left nothing in it; otherwise the answer says where the work is.
      const now = await ctx.step(gitWorktreeGet, { id: worktree.id }, as);
      const changed = now.dirty || now.aheadOfBase > 0;
      if (!changed) {
        // Recheck at removal: concurrent work may have made this worktree dirty.
        await ctx.step(gitWorktreeRemove, { id: worktree.id }, as);
        return value;
      }
      const kept: AgentWorktree = { ...worktree, changed };
      return { ...(value as object), worktree: kept };
    },
  });
}
