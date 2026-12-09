/**
 * index.ts — the MCP server: a thin client of the core.
 *
 * It keeps no hardcoded list of actions: tools are built from `describe()`, cached in memory across
 * calls, and refreshed on `tools/list`, watched catalog changes, and cache misses.
 * The caller is the MCP session: one core client per session, opened with the session's id and
 * closed when the session ends. A tool argument that names somebody else is only an argument.
 */

import { createHash, randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import { z } from "zod";

import { actionName, JsonSchemaValue, recordTypeName, seq } from "@niwa-labs/core";
import type { ActionName, Description, JsonSchema } from "@niwa-labs/core";
import { HostError, RECORDS_READ_ACTION, RecordsOutput, withWorkingDirectory } from "@niwa-labs/client";
import type { TokenSource } from "@niwa-labs/client";
import { bind, type Binding, type Connector, type SessionId } from "./bind.ts";
import {
  OPEN_QUESTIONS,
  SUBMIT_ANSWER,
  TASK_ASSIGNED,
  TASK_FINISH,
  WRAPPED_INPUT,
  catalogOf,
  withAssignedTasks,
  withOpenQuestions,
} from "./tools.ts";
import type { AssignedTask, Catalog, OpenQuestion, Tool } from "./tools.ts";

export { catalogOf } from "./tools.ts";
export type { Catalog, Tool } from "./tools.ts";

/**
 * What the server tells an agent that connects: where the skill is, since the tools say what they
 * do and not how niwa is used. The harness shows it with the tools.
 */
export const INSTRUCTIONS = [
  "niwa is the owner's local agent host. How to use it: run `niwa skill` (prints the skill).",
  "To install the skill for yourself: `niwa skill install --harness <your harness kind>`.",
].join("\n");

/** The MCP surface of one home, serving one transport. */
export interface McpServer {
  readonly server: Server;
  connect(transport: Transport): Promise<void>;
  /** Close the server and the core client of its session. */
  close(): Promise<void>;
}

/** What the MCP server of one home is given. */
export interface McpServerOptions {
  readonly home: string;
  /** The actions the session may see; without it, every action. */
  readonly visible?: readonly string[];
  /**
   * The mark the server was given (`NIWA_SESSION_MARK`): it names the session the server serves,
   * so the tool that answers a question can carry the exact schema of its open questions.
   */
  readonly mark?: string;
  /** Who the server is: the token of the session it serves (`NIWA_ID`), else the owner's. */
  readonly token?: TokenSource;
  /** How the core client of a session is opened; by default, by connecting to the host of the home. */
  readonly connect?: Connector;
  /** How often a session that may not read the journal looks at its tools again, in milliseconds; less often while they do not change. */
  readonly refreshMs?: number;
}

/** Build the MCP server of one home. */
export function createMcpServer(opts: McpServerOptions): McpServer {
  // A server serves one transport, so one connection: its fallback session id is its own.
  const connectionId = randomUUID();
  const bindings = new Map<SessionId, Promise<Binding>>();
  // Ended with the session: what waits between two looks at the tools stops waiting.
  const stopped = new AbortController();
  const server = new Server(
    { name: "niwa", version: "0.1.0" },
    { capabilities: { tools: { listChanged: true } }, instructions: INSTRUCTIONS },
  );

  const bindingOf = (sessionId: SessionId | undefined): Promise<Binding> => {
    const id = sessionId ?? connectionId;
    const known = bindings.get(id);
    if (known !== undefined) return known;
    // A session that ended opens nothing: its client would never be closed.
    if (closed) return Promise.reject(new Error("the MCP session is closed"));
    const opened = bind({
      home: opts.home,
      sessionId: id,
      ...(opts.token === undefined ? {} : { token: opts.token }),
      ...(opts.connect === undefined ? {} : { connect: opts.connect }),
    });
    bindings.set(id, opened);
    // A failed connect is not kept: the next call tries again.
    opened.catch(() => bindings.delete(id));
    return opened;
  };

  const closeBindings = async (): Promise<void> => {
    const open = [...bindings.values()];
    bindings.clear();
    const results = await Promise.allSettled(open.map(async (opened) => (await opened.catch(() => undefined))?.api.close()));
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  };

  // The session ends once, whoever ends it: the transport or a call to `close`. Both wait for the same cleanup.
  let cleanup: Promise<void> | undefined;
  const end = (): Promise<void> => {
    closed = true;
    cachedCatalog = undefined;
    stopped.abort();
    void watching?.return?.();
    return (cleanup ??= closeBindings());
  };
  server.onclose = () => void end().catch(() => undefined);

  // Remember actions this connection was denied so polling does not spam `niwa.access.decided`.
  const deniedProbes = { assignedTasks: false, openQuestions: false };

  // Cached catalog for `callTool()`: populated on `tools/list`, refreshed by `watch`, or loaded on demand/miss.
  let cachedCatalog: CachedCatalog | undefined;
  const loadCatalog = async (api: Binding["api"]): Promise<CachedCatalog> => {
    const loaded = buildCachedCatalog(await api.describe(), opts.visible);
    cachedCatalog = loaded;
    return loaded;
  };

  // The tools as the session sees them now, and the fingerprint of the last list the server
  // gave out or looked at: the harness caches `tools[]`, so it is told only when this changes.
  const shownTools = async (api: Binding["api"]) => {
    const { tools, actions } = (await loadCatalog(api)).catalog;
    return exactFinishTool(api, await exactAnswerTool(api, tools, actions, opts.mark, deniedProbes), actions, deniedProbes);
  };
  let lastShown: string | undefined;

  server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
    const { api } = await bindingOf(extra.sessionId);
    deniedProbes.assignedTasks = false;
    deniedProbes.openQuestions = false;
    const tools = await shownTools(api);
    lastShown = fingerprintOf(tools);
    return { tools };
  });

  // The tools of a connection change with the registered workflows and the tasks it owes a result for,
  // and, when the server serves a session, with the questions that session is asked. The server follows
  // the records that open, answer, cancel or expire any of these, recomputes the tools on each, and sends
  // `notifications/tools/list_changed` only when the fingerprint of the tools is not the last one.
  //
  // Following the journal is a read, so it needs the grant to read it. A session that does not have it
  // looks at its tools again every `refreshMs`, less often while they stay as they are: it is told later,
  // but it is told.
  let watching: AsyncIterator<unknown> | undefined;
  let closed = false;
  const refreshMs = opts.refreshMs ?? REFRESH_MS;
  const watched = opts.mark === undefined ? [...CATALOG_RECORDS, ...TASK_RECORDS] : TOOL_RECORDS;

  /**
   * Tell the client when the tools are not the ones it was last given. A client that was given none
   * has nothing to be told: what it lists first is the baseline.
   */
  const refresh = async (api: Binding["api"]): Promise<void> => {
    const now = fingerprintOf(await shownTools(api));
    const before = lastShown;
    lastShown = now;
    if (before !== undefined && now !== before) await server.sendToolListChanged();
  };

  const follow = async (api: Binding["api"]): Promise<void> => {
    // Where to follow from: the end of the journal as the host reads it now, with no record of the
    // history sent back. The baseline is taken after it, so a record that lands in between is only
    // seen twice, and the second sight changes nothing.
    const read = RecordsOutput.parse(await api.call(RECORDS_READ_ACTION, { types: watched, tail: 1 }));
    const live = api.records.since({ from: seq(read.next), types: watched })[Symbol.asyncIterator]();
    watching = live;
    if (closed) return void live.return?.();
    // What changed before that position, after the client listed its tools, is not in the feed.
    await refresh(api);
    for (let next = await live.next(); !next.done; next = await live.next()) {
      // A list that cannot be made now is made again at the next record.
      await refresh(api).catch(() => undefined);
    }
  };

  const poll = async (api: Binding["api"]): Promise<void> => {
    await refresh(api);
    // Every look at the tools is a call of the session, and the host records the calls of a session: a
    // session whose tools do not change looks less and less often, and again at the full rate after a change.
    let wait = refreshMs;
    while (!closed) {
      await pause(wait, stopped.signal);
      if (closed) break;
      const before = lastShown;
      await refresh(api).catch(() => undefined);
      wait = lastShown === before ? Math.min(wait * 2, refreshMs * IDLE_LOOKS) : refreshMs;
    }
  };

  const watch = async (): Promise<void> => {
    const { api } = await bindingOf(undefined);
    // A session whose visible list excludes `niwa.records.read` cannot follow the journal;
    // go straight to polling instead of probing and triggering a spurious denial record.
    if (opts.visible !== undefined && !opts.visible.includes(RECORDS_READ_ACTION)) {
      await poll(api);
      return;
    }
    try {
      await follow(api);
    } catch (error) {
      // Only a refusal of the grant is answered by looking again; a host that is gone leaves things as they were.
      if (error instanceof HostError && error.denied !== undefined) await poll(api);
    }
  };
  server.oninitialized = () => {
    // A watch that fails leaves the server as it was: the harness still lists tools on connect.
    void watch().catch(() => undefined);
  };

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const binding = await bindingOf(extra.sessionId);
    try {
      // The request's cancellation is the call's: a caller that gave up does not leave a waiter on the host.
      return answer(
        await callTool(
          binding,
          request.params.name,
          request.params.arguments ?? {},
          () => cachedCatalog,
          loadCatalog,
          () => {
            cachedCatalog = undefined;
          },
          extra.signal,
        ),
      );
    } catch (error) {
      return { content: [{ type: "text", text: errorText(error) }], isError: true };
    }
  });

  return {
    server,
    connect: (transport) => server.connect(transport),
    async close(): Promise<void> {
      try {
        await server.close();
      } finally {
        await end();
      }
    },
  };
}

/**
 * The tools, with the one that answers a question carrying the exact schema of the open
 * questions of the session the server serves.
 *
 * A server with no mark, a session with no open question, or a host that cannot say (no
 * sessions module) shows the tool as the action declares it.
 */
async function exactAnswerTool(
  api: Binding["api"],
  tools: readonly Tool[],
  actions: ReadonlyMap<string, string>,
  mark: string | undefined,
  denied: { openQuestions: boolean },
): Promise<Tool[]> {
  const index = tools.findIndex((tool) => actions.get(tool.name) === SUBMIT_ANSWER);
  if (mark === undefined || index === -1 || denied.openQuestions) return [...tools];
  let questions: OpenQuestion[];
  try {
    const listed = OpenQuestionsOutput.parse(await api.call(actionName(OPEN_QUESTIONS), { mark }));
    questions = listed.questions;
  } catch (error) {
    if (error instanceof HostError && error.denied !== undefined) denied.openQuestions = true;
    return [...tools];
  }
  return tools.map((tool, at) => (at === index ? withOpenQuestions(tool, questions) : tool));
}

/** The records that open or close a question of a session, or say which session a mark names. */
const QUESTION_RECORDS = ["session.marked", "session.turn-started", "session.turn-ended", "session.ended", "session.detached"].map(recordTypeName);

/** The records that open or close a task, and so change what the caller owes a result for. */
const TASK_RECORDS = ["task.created", "task.done"].map(recordTypeName);

/** The records that add, check again or promote a workflow, which is the tool `flow_<id>`. */
const CATALOG_RECORDS = ["workflow.registered", "workflow.rechecked", "workflow.builtin.promoted"].map(recordTypeName);

/** Every record after which the tools of a session may be other than they were. */
const TOOL_RECORDS = [...QUESTION_RECORDS, ...TASK_RECORDS, ...CATALOG_RECORDS];

/** How often a session that may not read the journal looks at its tools again, in milliseconds. */
const REFRESH_MS = 3_000;

/** The most a session whose tools do not change spaces its looks: this many times `REFRESH_MS`. */
const IDLE_LOOKS = 10;

/** Wait this long, or until the signal says to stop waiting. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** A short hash of the tools as they are listed: equal when no schema, name or description moved. */
function fingerprintOf(tools: unknown): string {
  return createHash("sha256").update(JSON.stringify(tools)).digest("hex");
}

/**
 * The tools, with the one that finishes a task carrying the exact result schema of the open tasks
 * the caller is responsible for.
 *
 * A caller that is not shown `task.finish` or `task.assigned`, a caller that owes no result, and a host
 * that cannot say (no tasks module) all get the tool as the action declares it.
 */
async function exactFinishTool(
  api: Binding["api"],
  tools: readonly Tool[],
  actions: ReadonlyMap<string, string>,
  denied: { assignedTasks: boolean },
): Promise<Tool[]> {
  const index = tools.findIndex((tool) => actions.get(tool.name) === TASK_FINISH);
  // The caller asks only what it may see: a session that was not shown `task.assigned` is not made to be denied it.
  if (index === -1 || denied.assignedTasks || ![...actions.values()].includes(TASK_ASSIGNED)) return [...tools];
  let tasks: AssignedTask[];
  try {
    tasks = AssignedTasksOutput.parse(await api.call(actionName(TASK_ASSIGNED), {})).tasks;
  } catch (error) {
    if (error instanceof HostError && error.denied !== undefined) denied.assignedTasks = true;
    return [...tools];
  }
  return tools.map((tool, at) => (at === index ? withAssignedTasks(tool, tasks) : tool));
}

/** What `task.assigned` answers, as this surface reads it. */
const AssignedTasksOutput = z.object({
  tasks: z.array(
    z.object({ task: z.string().min(1), description: z.string(), result: JsonSchemaValue.optional() }),
  ),
});

/** What `session.open-questions` answers, as this surface reads it. */
const OpenQuestionsOutput = z.object({
  questions: z.array(z.object({ request: z.string().min(1), schema: JsonSchemaValue })),
});

function errorText(error: unknown): string {
  // A refusal by a grant says whose grant and which rule is missing, so the agent can ask for it.
  if (error instanceof HostError && error.denied !== undefined) {
    return `${error.message}\n${JSON.stringify({ denied: { grant: error.denied.grant, missing: error.denied.missing } })}`;
  }
  if (error instanceof HostError) {
    const code = error.code !== undefined && error.code !== "Error" && error.code !== "HostError" ? error.code : undefined;
    const hints = error.hints !== undefined && error.hints.length > 0 ? error.hints : undefined;
    if (code !== undefined || hints !== undefined) {
      return `${error.message}\n${JSON.stringify({ ...(code === undefined ? {} : { code }), ...(hints === undefined ? {} : { hints }) })}`;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

function answer(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value ?? null, null, 2) }] };
}

interface CachedTool {
  readonly action: ActionName;
  readonly wrapped: boolean;
  readonly inputSchema: JsonSchema;
  readonly fillCwd: boolean;
}

interface CachedCatalog {
  readonly catalog: Catalog;
  readonly byName: ReadonlyMap<string, CachedTool>;
}

function buildCachedCatalog(description: Description, visible: readonly string[] | undefined): CachedCatalog {
  const catalog = catalogOf(description, visible);
  const effects = new Map(description.actions.map((entry) => [entry.name, entry.effect]));
  const byName = new Map<string, CachedTool>();
  for (const tool of catalog.tools) {
    const action = catalog.actions.get(tool.name);
    if (action === undefined) continue;
    byName.set(tool.name, {
      action,
      wrapped: catalog.wrapped.has(tool.name),
      inputSchema: tool.inputSchema,
      fillCwd: effects.get(action) !== "read",
    });
  }
  return { catalog, byName };
}

/** Run one tool for the session of `binding`; throws when the call fails. */
async function callTool(
  binding: Binding,
  name: string,
  args: Record<string, unknown>,
  getCached: () => CachedCatalog | undefined,
  refreshCatalog: (api: Binding["api"]) => Promise<CachedCatalog>,
  invalidateCatalog: () => void,
  signal?: AbortSignal,
): Promise<unknown> {
  const { api } = binding;
  let cached = getCached();
  let refreshed = false;
  if (cached === undefined) {
    cached = await refreshCatalog(api);
    refreshed = true;
  }
  let entry = cached.byName.get(name);
  if (entry === undefined && !refreshed) {
    cached = await refreshCatalog(api);
    entry = cached.byName.get(name);
  }
  // A tool the session may not see is not a tool at all: the call is refused by name.
  if (entry === undefined) {
    throw new Error(`there is no tool "${name}"`);
  }
  // The caller's cancellation of the request is carried into the call, when it has one.
  const opts = signal === undefined ? undefined : { signal };
  // An action that takes no object has its input in `input`; otherwise fill `directory` always and `cwd` for non-read actions.
  const input = entry.wrapped
    ? args[WRAPPED_INPUT]
    : withWorkingDirectory(entry.inputSchema, args, undefined, { fillCwd: entry.fillCwd });
  try {
    return await api.call(entry.action, input, opts);
  } catch (error) {
    if (error instanceof HostError && error.code === "UnknownAction") invalidateCatalog();
    throw error;
  }
}

/** The streams of a stdio server: the process's own unless a caller gives others. */
export interface StdioStreams {
  readonly stdin: Readable;
  readonly stdout: Writable;
}

/**
 * Run the MCP server of one home over stdio, until its client goes away.
 *
 * The SDK's stdio transport ends on an error of its input but not on its end: the harness closing
 * the pipe would leave the server, and the connection it holds to the host, running. So the end of the
 * input ends the server.
 */
export async function serveMcp(opts: McpServerOptions, streams: StdioStreams = { stdin: process.stdin, stdout: process.stdout }): Promise<McpServer> {
  const mcp = createMcpServer(opts);
  await mcp.connect(new StdioServerTransport(streams.stdin, streams.stdout));
  const gone = (): void => void mcp.close().catch(() => undefined);
  streams.stdin.once("end", gone);
  streams.stdin.once("close", gone);
  mcp.server.onclose = ((previous) => () => {
    streams.stdin.off("end", gone);
    streams.stdin.off("close", gone);
    previous?.();
  })(mcp.server.onclose);
  return mcp;
}
