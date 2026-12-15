/**
 * The guide of `workflow.guide`: compact authoring overview, chaptered reference guide,
 * paginated action index, and scoped TypeScript declarations for workflow scripts.
 */

import { z } from "zod";

import {
  SUMMARY_DEFAULT_MAX_BYTES,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  packPageWithinBytes,
  sliceFieldUtf8,
} from "@niwa-labs/core";
import type { ActionDescription, ActionName, FieldChunk, PartialActionDescription } from "@niwa-labs/core";

import type { Trigger } from "./check.ts";
import { matches, scriptTyping } from "./script-types.ts";
import type { HarnessBlock } from "./script-types.ts";

/** One chapter of the authoring reference guide. */
export interface GuideChapter {
  readonly id: string;
  readonly title: string;
  readonly content: string;
}

/** Concise authoring overview returned by `workflow.guide({})`. */
export const OVERVIEW_TEXT = `A workflow script exports \`default workflow({ name?, description?, input?, output?, uses?, on?, phases? }, async (input, niwa) => { ... })\`.
Globals (no import needed): \`z\` (zod), \`niwa\`, \`call\`, \`ask\`, \`session\`, \`sessions\`, \`turns\`, \`requests\`, \`agent\`, \`wait\`, \`sleep\`, \`read\`, \`record\`, \`emit\`, \`scope\`, \`parallel\`, \`stream\`, \`race\`, \`moveOnAfter\`, \`failAfter\`, \`phase\`, \`log\`, \`now\`, \`random\`, \`continueAsNew\`.

Quick rules:
- Declare \`uses: ["task.*", "niwa.records.read"]\` as string literals; \`workflow.check({ file })\` type-checks against caller grants without executing.
- Pass explicit short step keys (\`{ key }\` or \`{ label }\`, or first-arg key on \`wait\`/\`wait.any\`/\`sleep\`). Settled steps replay from cache and side-effecting calls never repeat twice.
- Use \`wait(type, opts)\` / \`wait.any(key, sources)\` / \`read.records(query)\` for journal events, \`ask({ harness, schema }, prompt)\` or \`session(opts)\` for agents, \`ask.confirm\`/\`ask.choice\`/\`ask.text\` or \`requests\` for owner decisions, and \`scope\`/\`parallel\`/\`phase\` for structured concurrency and progress.
- Fetch exact action contracts on demand with \`workflow.guide({ section: "actions", prefix })\` or \`workflow.guide({ section: "declarations", names })\`.`;

/** Authoring reference chapters, selectable via `section: "guide"`. */
export const GUIDE_CHAPTERS: readonly GuideChapter[] = [
  {
    id: "basics",
    title: "Script structure and contracts",
    content: `A workflow script exports, by default, \`workflow({ ... }, fn)\`: its declaration and async function. It runs in its own process; every call to the host is a durable step. Globals need no import (\`z\` is zod). Scripts may import record types, query builders, and helpers plugins offer:

  import { taskDone } from "@niwa-labs/tasks/records";

  export default workflow({
    name: "build",
    description: "Make a task and wait for it",
    input: z.object({ text: z.string(), minutes: z.number().int().default(30) }),
    output: z.object({ task: z.string() }),
    uses: ["task.*", "niwa.records.read"],
  }, async ({ text, minutes }) => {
    const task = await niwa.task.create({ ... }, { label: "create" });
    const done = await wait(taskDone(task.id), { timeout: minutes + "m" });
    if ("timedOut" in done && !(await ask.confirm("Keep waiting?", { timeout: "10m" }))) return { task: "gave up" };
    await sleep("5m");
    return { task: task.id };
  });

- \`input\` is a \`z.object\` (parsed with defaults; invalid starts fail \`input-invalid\`). \`output\` validates the return value (invalid results fail \`output-invalid\`). Both must serialize to JSON Schema without loss (no \`z.unknown()\`, \`z.any()\`, transforms, \`z.custom\`, or dates).
- \`workflow.check\` reads schemas in a disposable process without executing \`fn\`. \`name\`, \`uses\`, \`on\`, and \`phases\` are parsed statically as literals.`,
  },
  {
    id: "actions",
    title: "Calling actions, ask(), sessions, and uses",
    content: `- \`niwa.<group>.<action>(input, { label })\` or \`call(name, input, { label })\` calls a host action (use bracket notation for dashes: \`niwa.agent["search-old"]\`).
- \`ask({ harness, visible, model, effort, mode, cwd, worktree, box, schema }, prompt)\` starts a \`session.start.<harness>\` session, runs one structured turn, and closes it. Harness-specific options go in the block named after its kind (e.g. \`claude: { advisor: false }\`).
- \`worktree: true\` or \`{ repo, base, description }\` runs in a fresh git worktree; clean worktrees are removed automatically, dirty/ahead worktrees stay and attach \`worktree: { id, path, branch, changed: true }\` to an object answer.
- \`box\` accepts \`{ allow }\`, \`{ only }\`, \`"harness"\` (needs \`"box.harness"\`), or \`false\` (needs \`"box.plain"\`). Beyond defaults, declare \`"box.use@..."\`, \`"box.read@..."\`, \`"box.write@..."\`, or \`"box.net@..."\` in \`uses\`.
- Keep workflow scratch/exchange directories in a project directory or \`/tmp\`, never inside a harness's private artifact/brain directory.
- Multi-turn conversations: \`const s = session({ harness, label })\`, \`await s.ask(prompt, { schema, label })\`, \`const turn = await s.send(prompt)\`, \`await turn.wait({ timeout })\`, \`turns.first\`/\`turns.all\`, and \`await s.end()\`. Include \`session.start.<harness>\`, \`session.ask\`, \`session.end\`, and \`session.turn-*\` in \`uses\`.
- \`agent("rin").tell(text, { label })\` messages a named agent (needs \`agent.tell\`).
- \`uses\` restricts the run's grant (narrowed from caller rights); \`workflow.check\` verifies every call against \`uses\`.`,
  },
  {
    id: "registered",
    title: "Registered workflows and flow.<id>",
    content: `- \`workflow.register({ file })\` checks the script and issues \`wf-…\`; \`workflow.register({ file, id })\` adds a version (SHA-256 of the entry file and local imports). Registered scripts declare \`description\`.
- \`workflow.start({ id, args })\` runs the latest accepted version; \`workflow.start({ file })\` runs an unregistered script once. Pass \`directory\` for Cockpit project grouping.
- Every registered workflow is exposed as \`flow.<id>\`. Call it from another script as \`niwa.flow["wf-a3f9c2"](input)\` with \`"flow.wf-a3f9c2"\` in \`uses\`. Contract changes recheck dependent workflows and mark broken ones.`,
  },
  {
    id: "triggers",
    title: "Event-triggered scripts (on: and workflow.install)",
    content: `- \`on\` lists trigger record types as literals: \`on: ["wf.build.done", { type: "wf.review.requested", filter: { repo: "app" } }]\`. Only \`wf.*\` script-emitted types and host-configured trigger types are accepted in \`on\`.
- A script with \`on\` takes no \`input\`; its handler receives \`(trigger: NiwaTrigger, niwa)\` where \`trigger\` is \`{ id, type, data }\`.
- \`workflow.install({ id | file, description })\` subscribes matching records under profile \`wf:<sub-…>\` narrowed from the installer's grant. Records committed before installation are ignored.
- Scheduled scripts: create a dynamic one-shot or recurring timer via \`timer.create\` (\`at\`, \`every\`, \`daily\`, or 5-field \`cron\` with optional IANA \`timeZone\` and JSON \`payload\`), subscribe via \`on: [{ type: "timer.fired", filter: { timer: "<name>" } }]\` (or filter on \`payload.*\`), and install with \`workflow.install\`. \`trigger.data\` carries \`{ timer, due, at, payload?, fireCount?, owner? }\`; clean up with \`timer.remove\` and \`workflow.uninstall\`.`,
  },
  {
    id: "events",
    title: "wait, read.records, sleep, ask, and emit",
    content: `- \`wait(key?, type, { filter, from, timeout })\` returns \`{ data, at }\` or \`{ timedOut: true }\`. \`wait.any(key, sources)\` waits on heterogeneous sources (\`timer\`, \`event\`, \`message\`, \`request\`, \`child\`, \`turn\`). \`continueAsNew(nextInput)\` resets a long-running loop onto a fresh successor run.
- \`read.records(type | query, opts)\` returns \`{ records, next }\`. Import typed record refs and query builders from plugin \`/records\` entries (e.g. \`TaskDone\`, \`taskDone(id)\`). \`wait\` and \`read.records\` require \`niwa.records.read\` in \`uses\`.
- \`sleep(key?, ms | "5m")\` records its wake-up timestamp durably.
- \`ask.choice\`, \`ask.confirm\`, \`ask.text\` ask the owner (throwing \`AskCancelled\`/\`AskExpired\` on cancel/timeout); \`requests.create\`/\`wait\`/\`cancel\` provide composable non-blocking questions.
- \`const Ev = record("done", z.object({ ... }))\` + \`workflow({ name, emits: [Ev] })\` + \`emit(Ev, data)\` writes \`wf.<name>.done\`. \`ask\`, \`requests\`, \`emit\`, \`sleep\`, \`now\`, and \`random\` need nothing in \`uses\`.`,
  },
  {
    id: "replay",
    title: "Steps, replay, scopes, parallel, and phases",
    content: `- Pass explicit short step keys (\`{ key }\` or \`{ label }\`). Duplicate keys in the same branch fail; settled steps never repeat.
- \`scope(name, { concurrency, onExit, deadline, onDeadline, shield }, async (s) => ...)\` manages structured branches (\`s.start\`, \`s.run\`, \`s.next\`, \`s.ready\`, \`s.rest\`, \`s.pending\`, \`s.cancel\`). \`parallel\`, \`stream\`, \`race\`, \`moveOnAfter\`, and \`failAfter\` build on scopes.
- \`workflow({ phases: [{ title: "Review" }, { title: "Fix", detail: "..." }] })\` declares the run plan; \`phase("Review")\` transitions the current branch.
- \`workflow.revise\` / \`workflow.resume({ run, from })\` reuses the longest unchanged prefix of settled steps (and never repeats side-effecting calls) while recomputing from the first change or \`from\`.`,
  },
];

/** Full concatenated authoring guide text (kept for callers importing `HOW_TO_WRITE`). */
export const HOW_TO_WRITE = GUIDE_CHAPTERS.map((chapter) => `${chapter.title}:\n${chapter.content}`).join("\n\n");

export type GuideSection = "overview" | "guide" | "actions" | "declarations";

export interface GuideOptions {
  readonly section?: GuideSection;
  readonly prefix?: string;
  readonly names?: readonly string[];
  readonly includeGenerated?: boolean;
  readonly limit?: number;
  readonly cursor?: string;
  readonly offsetBytes?: number;
  readonly maxBytes?: number;
}

/** What `workflow.guide` answers with. */
export interface Guide {
  section: GuideSection;
  overview?: string;
  guideSections?: Array<{ id: string; title: string }>;
  groups?: Array<{ prefix: string; count: number }>;
  generatedFamilies?: Array<{ prefix: "flow." | "session.start."; count: number }>;
  triggers?: string[];
  nextStep?: string;
  chapters?: Array<{ id: string; title: string; content: string }>;
  actions?: Array<{ name: string; description: string; input: string }>;
  declarations?: string;
  chunk?: FieldChunk;
  truncated?: true;
  total?: number;
  nextCursor?: string;
  hasMore?: true;
}

const DEFAULT_GUIDE_LIMIT = 10;
const StringCursorKey = z.string().min(1);

function isGeneratedAction(name: string): "flow." | "session.start." | undefined {
  if (name.startsWith("flow.")) return "flow.";
  if (name.startsWith("session.start.")) return "session.start.";
  return undefined;
}

function groupPrefixOf(name: string): string {
  const dot = name.indexOf(".");
  return dot === -1 ? name : name.slice(0, dot + 1);
}

function matchesNames(name: string, names: readonly string[]): boolean {
  return names.some((pattern) => matches(pattern, name));
}

function asActionDescription(action: PartialActionDescription): ActionDescription {
  return {
    ...action,
    input: action.input ?? {},
    output: action.output ?? {},
  };
}

/** Build a compact, paginated or scoped guide for the actions a caller may call. */
export function guideFor(
  description: readonly PartialActionDescription[],
  callable: readonly ActionName[],
  triggers: readonly Trigger[] = [],
  blocks: ReadonlyMap<string, HarnessBlock> = new Map(),
  options: GuideOptions = {},
): Guide {
  const section: GuideSection = options.section ?? (options.names !== undefined ? "declarations" : "overview");
  const limit = options.limit ?? DEFAULT_GUIDE_LIMIT;
  const maxBytes = options.maxBytes ?? SUMMARY_DEFAULT_MAX_BYTES;
  const wanted = new Set<string>(callable);

  // Exclude internal actions unconditionally.
  const publicCallable = description
    .filter((action) => action.internal !== true && wanted.has(action.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const showGenerated =
    options.includeGenerated === true ||
    options.names !== undefined ||
    options.prefix?.startsWith("flow.") === true ||
    options.prefix?.startsWith("session.start.") === true;

  const generatedCounts: Record<"flow." | "session.start.", number> = { "flow.": 0, "session.start.": 0 };
  const visibleActions = publicCallable.filter((action) => {
    const family = isGeneratedAction(action.name);
    if (family === undefined || showGenerated) return true;
    generatedCounts[family] += 1;
    return false;
  });

  const generatedFamilies: Array<{ prefix: "flow." | "session.start."; count: number }> = [];
  if (generatedCounts["flow."] > 0) generatedFamilies.push({ prefix: "flow.", count: generatedCounts["flow."] });
  if (generatedCounts["session.start."] > 0) {
    generatedFamilies.push({ prefix: "session.start.", count: generatedCounts["session.start."] });
  }

  const triggerNames = triggers.map((trigger) => trigger.name);

  if (section === "overview") {
    const groupCounts = new Map<string, number>();
    for (const action of visibleActions) {
      if (options.prefix !== undefined && !action.name.startsWith(options.prefix)) continue;
      const prefix = groupPrefixOf(action.name);
      groupCounts.set(prefix, (groupCounts.get(prefix) ?? 0) + 1);
    }
    const groups = [...groupCounts.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([prefix, count]) => ({ prefix, count }));

    return {
      section: "overview",
      overview: OVERVIEW_TEXT,
      guideSections: GUIDE_CHAPTERS.map(({ id, title }) => ({ id, title })),
      groups,
      ...(generatedFamilies.length === 0 ? {} : { generatedFamilies }),
      ...(triggerNames.length === 0 ? {} : { triggers: triggerNames }),
      nextStep:
        'Use section="guide" for detailed chapters, section="actions" with prefix (e.g. "task.") to browse callable actions, or section="declarations" with names (e.g. ["task.create"]) for TypeScript types.',
    };
  }

  if (section === "guide") {
    const filterHash = hashCursorFilter({
      section,
      prefix: options.prefix ?? null,
      names: options.names ?? null,
    });
    const afterId =
      options.cursor === undefined
        ? undefined
        : decodeCursor(options.cursor, {
            action: "workflow.guide",
            filterHash,
            keySchema: StringCursorKey,
          }).key;

    let matched = [...GUIDE_CHAPTERS];
    if (options.names !== undefined) {
      const nameSet = new Set(options.names);
      matched = matched.filter((chapter) => nameSet.has(chapter.id));
    }
    if (options.prefix !== undefined) {
      matched = matched.filter((chapter) => chapter.id.startsWith(options.prefix!));
    }
    const total = matched.length;
    if (afterId !== undefined) {
      const idx = matched.findIndex((chapter) => chapter.id === afterId);
      matched = idx === -1 ? [] : matched.slice(idx + 1);
    }
    const hasMoreByLimit = matched.length > limit;
    const candidates = hasMoreByLimit ? matched.slice(0, limit) : matched;
    const packed = packPageWithinBytes(
      candidates,
      maxBytes,
      (items, more) => ({
        section: "guide",
        chapters: items,
        total,
        ...(more ? { hasMore: true, nextCursor: "x".repeat(64) } : {}),
      }),
      hasMoreByLimit,
    );
    const hasMore = hasMoreByLimit || packed.stoppedByBytes;
    const lastId = packed.items.at(-1)?.id;
    const nextCursor =
      hasMore && lastId !== undefined
        ? encodeCursor({ a: "workflow.guide", f: filterHash, k: lastId })
        : undefined;

    return {
      section: "guide",
      chapters: packed.items.map(({ id, title, content }) => ({ id, title, content })),
      total,
      ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
    };
  }

  // Filter actions for `actions` and `declarations`.
  let filtered = visibleActions;
  if (options.names !== undefined) {
    filtered = filtered.filter((action) => matchesNames(action.name, options.names!));
  }
  if (options.prefix !== undefined) {
    filtered = filtered.filter((action) => action.name.startsWith(options.prefix!));
  }

  const filterHash = hashCursorFilter({
    section,
    prefix: options.prefix ?? null,
    names: options.names ?? null,
    includeGenerated: showGenerated,
  });
  const afterName =
    options.cursor === undefined
      ? undefined
      : decodeCursor(options.cursor, {
          action: "workflow.guide",
          filterHash,
          keySchema: StringCursorKey,
        }).key;

  const total = filtered.length;
  const afterCursor = afterName === undefined ? filtered : filtered.filter((action) => action.name > afterName);

  if (section === "actions") {
    const hasMoreByLimit = afterCursor.length > limit;
    const candidates = hasMoreByLimit ? afterCursor.slice(0, limit) : afterCursor;
    // Compute declared TS input type names deterministically against the full visible set so names stay stable.
    const typing = scriptTyping(
      publicCallable.map(asActionDescription),
      candidates.map((a) => a.name),
      [],
      [],
      new Map(),
      [],
      { compactTree: true, includePrelude: false },
    );
    const formatted = candidates.map((action) => ({
      name: String(action.name),
      description: action.description,
      input: typing.inputs.get(action.name) ?? "unknown",
    }));
    const packed = packPageWithinBytes(
      formatted,
      maxBytes,
      (items, more) => ({
        section: "actions",
        actions: items,
        total,
        ...(more ? { hasMore: true, nextCursor: "x".repeat(64) } : {}),
      }),
      hasMoreByLimit,
    );
    const hasMore = hasMoreByLimit || packed.stoppedByBytes;
    const lastName = packed.items.at(-1)?.name;
    const nextCursor =
      hasMore && lastName !== undefined
        ? encodeCursor({ a: "workflow.guide", f: filterHash, k: lastName })
        : undefined;

    return {
      section: "actions",
      actions: packed.items,
      total,
      ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
    };
  }

  // `section === "declarations"`
  const hasMoreByLimit = afterCursor.length > limit;
  const candidates = hasMoreByLimit ? afterCursor.slice(0, limit) : afterCursor;
  const fullCallable = publicCallable.map(asActionDescription);
  const renderDecls = (slice: readonly PartialActionDescription[]): string =>
    scriptTyping(
      fullCallable,
      slice.map((a) => a.name),
      options.names !== undefined ? triggers : [],
      [],
      options.names !== undefined ? blocks : new Map(),
      [],
      { compactTree: true, includePrelude: false },
    ).declarations;

  // Explicit byte-offset chunk read of the selected declaration block.
  if (options.offsetBytes !== undefined) {
    const full = renderDecls(candidates);
    const chunk = sliceFieldUtf8({
      field: "declarations",
      content: full,
      offsetBytes: options.offsetBytes,
      maxBytes,
    });
    return {
      section: "declarations",
      chunk,
      ...(chunk.nextOffsetBytes !== undefined ? { truncated: true as const } : {}),
      total,
      ...(chunk.nextOffsetBytes !== undefined
        ? { nextStep: `Pass offsetBytes=${String(chunk.nextOffsetBytes)} with the same filters to read the next chunk.` }
        : {}),
    };
  }

  // Pack whole action declarations without ever slicing TypeScript code mid-declaration.
  const packed = packPageWithinBytes(
    candidates,
    maxBytes,
    (items, more) => ({
      section: "declarations",
      declarations: renderDecls(items),
      total,
      ...(more ? { hasMore: true, nextCursor: "x".repeat(64) } : {}),
    }),
    hasMoreByLimit,
  );

  // If even a single action's declaration exceeds `maxBytes`, return a UTF-8 FieldChunk with explicit continuation.
  if (packed.items.length === 1 && packed.bytes > maxBytes) {
    const single = packed.items[0]!;
    const full = renderDecls([single]);
    const chunk = sliceFieldUtf8({
      field: "declarations",
      content: full,
      offsetBytes: 0,
      maxBytes,
    });
    const moreActions = hasMoreByLimit || candidates.length > 1;
    const nextCursor = moreActions
      ? encodeCursor({ a: "workflow.guide", f: filterHash, k: String(single.name) })
      : undefined;
    return {
      section: "declarations",
      chunk,
      ...(chunk.nextOffsetBytes !== undefined ? { truncated: true as const } : {}),
      total,
      ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
      ...(chunk.nextOffsetBytes !== undefined
        ? {
            nextStep: `Declaration for "${single.name}" exceeded maxBytes; pass names=["${single.name}"], offsetBytes=${String(chunk.nextOffsetBytes)} to continue reading.`,
          }
        : {}),
    };
  }

  const declarations = renderDecls(packed.items);
  const hasMore = hasMoreByLimit || packed.stoppedByBytes;
  const lastName = packed.items.at(-1)?.name;
  const nextCursor =
    hasMore && lastName !== undefined
      ? encodeCursor({ a: "workflow.guide", f: filterHash, k: String(lastName) })
      : undefined;

  return {
    section: "declarations",
    declarations,
    total,
    ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
  };
}
