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

import type { Action, ActionContext, ActionTarget, Principal } from "@niwa-labs/core";
import { DESCRIPTION_MAX, DESCRIPTION_MIN, EntityDescription, JsonSchemaValue, RuleSpecSchema, action } from "@niwa-labs/core";
import { WorktreeOption, gitWorktreeCreate, gitWorktreeGet, gitWorktreeRemove } from "@niwa-labs/git/records";
import { PromptSchema, SessionModeSchema, ToolsModeSchema, blocksOf, withBlocks } from "@niwa-labs/harness";
import type { OptionBlocks } from "@niwa-labs/harness";
import { SessionBoxSchema } from "@niwa-labs/sandbox";
import { SUBMIT_ANSWER_ACTION, TurnEffectsSchema, harnessGet, sessionAsk, sessionEnd, sessionStart } from "@niwa-labs/sessions/records";
import { z } from "zod";

import { visibleSpecs } from "./bridge.ts";
import { GoalPromptInputSchema, agentActionName } from "./language.ts";

/**
 * The niwa actions the session of an agent call sees.
 *
 * The action that answers a question is among them: a harness that cannot answer by itself
 * answers through it, and a session that does not see it can never answer at all.
 */
export const VISIBLE_ACTIONS: readonly string[] = [SUBMIT_ANSWER_ACTION];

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
    prompt: z.union([z.string(), PromptSchema]).optional().describe("Prompt text or sections (omit to start idle)"),
    harness: z.string().optional().describe("Harness override matching this kind"),
    label: z.string().optional().describe("Step label for logs and worktree naming"),
    visible: z.array(RuleSpecSchema).optional().describe("Niwa MCP action rules the session sees: a name or mask, with an optional @target, or { do, ask: true } to ask the owner first"),
    profile: z.string().min(1).optional().describe("Sessions profile the session starts under"),
    tools: ToolsModeSchema.optional().describe('Harness tool policy ("all", "niwa-only", or { allow })'),
    model: oneOf(launch.models).optional().describe("Model id override"),
    effort: oneOf(launch.efforts).optional().describe("Reasoning effort level"),
    mode: SessionModeSchema.optional().describe('Permission mode ("ask", "auto", or "full")'),
    cwd: z.string().min(1).optional().describe("Working directory path"),
    worktree: WorktreeOption.optional().describe("Create an isolated worktree (true or { repo, base })"),
    schema: JsonSchemaValue.optional().describe("JSON Schema for structured answer (requires object with worktree)"),
    effects: TurnEffectsSchema.optional().describe("Retry effects (only when prompt is omitted)"),
    stuckAfter: z.number().int().positive().optional().describe("Inactivity threshold in ms before marking stuck"),
    goal: GoalPromptInputSchema.optional().describe("Operator-owned Session Goal attached to the session start"),
    box: SessionBoxSchema.optional().describe('Sandbox policy ({allow}, {only}, "harness", or false)'),
  });

/** Every key of an agent call that is not one of its fields is an options block, an object named after the kind. */
const agentInput = (harness: string, launch: HarnessLaunch) =>
  withBlocks(agentFields(launch), (key) => `the agent call of the harness "${harness}" has no field "${key}"`);

/** The names of the fields of an agent call. */
const AGENT_FIELDS: readonly string[] = Object.keys(agentFields({}).shape);

/** Check that any supplied harness option blocks match the harness's bound block name. */
export function assertOwnBlock(harness: string, blocks: readonly string[], own: string | undefined): void {
  const foreign = blocks.filter((block) => block !== own);
  if (foreign.length === 0) return;
  throw new Error(
    own === undefined
      ? `the harness "${harness}" takes no options (asked for "${foreign.join('", "')}")`
      : `the harness "${harness}" takes the "${own}" options block only (asked for "${foreign.join('", "')}")`,
  );
}

/**
 * Refuse, before a session is started, a block that is not the one the sessions module binds the harness to
 * (`harness.get`): the kind of a harness is the sessions module's to know.
 */
async function requireOwnBlock(harness: string, given: object, ctx: ActionContext): Promise<void> {
  const blocks = Object.keys(blocksOfCall(harness, given));
  if (blocks.length === 0) return;
  const { block: own } = await ctx.step(harnessGet, { name: harness });
  assertOwnBlock(harness, blocks, own);
}
/** The blocks of an agent call; a key that is neither a field nor a block is refused, naming the harness. */
export function blocksOfCall(harness: string, input: object): OptionBlocks {
  try {
    return blocksOf(input, AGENT_FIELDS);
  } catch (error) {
    throw new Error(`the agent call of the harness "${harness}": ${error instanceof Error ? error.message : String(error)}`);
  }
}

export type AgentInput = z.output<ReturnType<typeof agentInput>>;
export type AgentInputGiven = z.input<ReturnType<typeof agentInput>>;

/** Metadata attached strictly to built-in `sessionAgent` actions (never custom stubs). */
export interface SessionAgentMeta {
  readonly harness: string;
  readonly launch: HarnessLaunch;
  readonly inputSchema: ReturnType<typeof agentInput>;
}

const builtinSessionAgents = new WeakMap<object, SessionAgentMeta>();

/** Return built-in `sessionAgent` metadata only if `target` was constructed by `sessionAgent(...)`. */
export function sessionAgentMetaOf(target: unknown): SessionAgentMeta | undefined {
  return typeof target === "object" && target !== null ? builtinSessionAgents.get(target) : undefined;
}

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
export function isObjectSchema(schema: JsonSchemaValue): boolean {
  return typeof schema === "object" && schema !== null && (schema as { type?: unknown }).type === "object";
}

/** The worktree an agent call asks git.worktree.create for: the description is the call's label, else the first line of its prompt. */
export function worktreeAsked(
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
export const ANSWER_SCHEMA: JsonSchemaValue = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
};

/** Validate the static invariants of an agent call before executing any substep. */
export function validateAgentInput(harness: string, input: AgentInput): { answerSchema: JsonSchemaValue; blocks: OptionBlocks } {
  if (input.prompt !== undefined && input.effects !== undefined) {
    throw new Error("an agent call with a prompt does not accept session effects; use a tracked send");
  }
  const blocks = blocksOfCall(harness, input);
  const answerSchema = input.schema ?? ANSWER_SCHEMA;
  if (input.worktree !== undefined && !isObjectSchema(answerSchema)) {
    throw new Error("an agent call with a worktree answers an object, so the worktree can ride along: give it a schema of an object");
  }
  return { answerSchema, blocks };
}

/** Build the `git.worktree.create` input for an agent call that requested a worktree. */
export function buildAgentWorktreeInput(input: AgentInput): z.input<typeof gitWorktreeCreate.input> | undefined {
  if (input.worktree === undefined) return undefined;
  const promptText = typeof input.prompt === "string" ? input.prompt : input.prompt?.sections[0]?.text ?? "workflow session";
  const asked = worktreeAsked(input.worktree, input.label, promptText);
  return {
    repo: asked.repo ?? input.cwd ?? process.cwd(),
    ...(asked.base === undefined ? {} : { base: asked.base }),
    description: asked.description,
  };
}

/** Build the idle `session.start` input (empty prompt, zero quota slots) for an agent call. */
export function buildAgentStartInput(
  harness: string,
  input: AgentInput,
  cwd: string | undefined,
  blocks: OptionBlocks = blocksOfCall(harness, input),
): z.input<typeof sessionStart.input> {
  return {
    harness,
    prompt: "",
    ...(input.effects === undefined ? {} : { effects: input.effects }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.effort === undefined ? {} : { effort: input.effort }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    ...(input.mode === undefined ? {} : { mode: input.mode }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(input.stuckAfter === undefined ? {} : { stuckAfter: input.stuckAfter }),
    ...(input.goal === undefined ? {} : { goal: input.goal }),
    ...(input.box === undefined ? {} : { box: input.box }),
    ...blocks,
    ...(input.profile === undefined ? {} : { profile: input.profile }),
    visible: { actions: visibleSpecs([...VISIBLE_ACTIONS, ...(input.visible ?? [])]), disabledTools: [] },
  };
}

/**
 * Unregistered internal action wrapper used strictly by `WorkflowRunner` when lowering
 * `session.start.<harness>` substeps. Invoking it via `api.call` without `as` runs `ctx.step`
 * under `principal` (`atDoor = false, madeAs = true`), consuming the run's grant state and
 * box/tool narrowing without granting scripts synthetic public access to raw session/git actions.
 */
export function delegatedAgentSubstep<I, O, In = I>(
  target: ActionTarget<I, O, In>,
  principal: Principal,
): Action<In, O, In> {
  return action("workflow.internal.agent-substep", {
    description: "Internal lowered substep for built-in session.start.<harness> composite.",
    input: z.unknown() as z.ZodType<In, In>,
    output: z.unknown() as z.ZodType<O, O>,
    recovery: "do-not-repeat",
    effect: "write",
    world: "local",
    run: async (subInput, ctx) => ctx.step(target, subInput as NoInfer<In>, { as: principal }),
  });
}

/**
 * The action `session.start.<harness>`: it starts a session of the harness and asks it.
 *
 * The session is started without a prompt: the question carries the work, so the session answers
 * once, and the answer is a value that passed the schema: the schema of the call, else `{ answer }`.
 * An answer that does not pass it is refused by `session.ask` (see there), so none enters the journal.
 * An options block other than the one the sessions module binds the harness to fails the call before a session starts.
 */
export function sessionAgent(harness: string, launch: HarnessLaunch = {}): Action<AgentInput, unknown, AgentInputGiven> {
  const inputSchema = agentInput(harness, launch);
  const built = action(String(agentActionName(harness)), {
    description: `Start a ${harness} session; with prompt, run one structured turn and close.`,
    input: inputSchema,
    output: AgentOutput,
    // A session is started and asked: a call that was cut off may have done both.
    recovery: "do-not-repeat",
    effect: "write",
    world: "local",
    run: async (input, ctx) => {
      const { answerSchema, blocks } = validateAgentInput(harness, input);
      await requireOwnBlock(harness, input, ctx);
      // The session is the run's: started as the run, it is held to the run's grant (its box, its tools),
      // as every call of the script is.
      const run = ctx.caller.kind === "client" ? ctx.caller.principal : undefined;
      const as = run === undefined ? {} : { as: run };
      let worktree: { id: string; path: string; branch: string } | undefined;
      const wtInput = buildAgentWorktreeInput(input);
      if (wtInput !== undefined) {
        const created = await ctx.step(gitWorktreeCreate, wtInput, as);
        worktree = { id: created.id, path: created.path, branch: created.branch };
      }
      const cwd = worktree?.path ?? input.cwd;
      const started = await ctx.step(sessionStart, buildAgentStartInput(harness, input, cwd, blocks), as);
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
  builtinSessionAgents.set(built, { harness, launch, inputSchema });
  return built;
}
