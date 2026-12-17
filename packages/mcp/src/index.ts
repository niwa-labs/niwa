/**
 * index.ts — the MCP server: a thin client of the core.
 *
 * It keeps no hardcoded list of actions: tools are built from `describe()`, cached in memory across
 * calls, and refreshed on `initialize`, `tools/list`, watched catalog changes, and cache misses.
 * The caller is the MCP session: one core client per session, opened with the session's id and
 * closed when the session ends. A tool argument that names somebody else is only an argument.
 */

import { createHash, randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  EmptyResultSchema,
  InitializeRequestSchema,
  LATEST_PROTOCOL_VERSION,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import { z } from "zod";

import {
  actionName,
  isBlockingAction,
  isFlowAction,
  isHarnessStartAction,
  isInternalAction,
  JsonSchemaValue,
  recordTypeName,
  seq,
  toolNameOf,
} from "@niwa-labs/core";
import type {
  Description,
  JsonSchema,
  PartialActionDescription,
  PartialDescription,
  PluginDescription,
} from "@niwa-labs/core";
import { HostError, RECORDS_READ_ACTION, RecordsOutput, withWorkingDirectory } from "@niwa-labs/client";
import type { TokenSource } from "@niwa-labs/client";
import { bind, type Binding, type Connector, type SessionId } from "./bind.ts";
import {
  SEARCH_MAX_BYTES,
  TOOL_CALL,
  TOOL_SEARCH,
  ToolCallInput,
  ToolSearchInput,
  buildSearchIndex,
  buildToolCallTool,
  buildToolSearchTool,
  searchIndex,
  visibleDomainPlugins,
} from "./search.ts";
import type { SearchIndex, ToolSearchDetail } from "./search.ts";
import {
  OPEN_QUESTIONS,
  SUBMIT_ANSWER,
  TASK_ASSIGNED,
  TASK_FINISH,
  WRAPPED_INPUT,
  catalogEntriesOf,
  withAssignedTasks,
  withOpenQuestions,
} from "./tools.ts";
import type { AssignedTask, Catalog, CatalogEntry, OpenQuestion, Tool } from "./tools.ts";

import { CODEX_STATUSLINE_URI } from "@niwa-labs/adapters";
import { BRIEF_CARD_BUILD_HASH, renderBriefCardHtml } from "./brief-card-html.ts";
import {
  BRIEF_CARD_MAX_BYTES,
  BRIEF_CARD_SCHEMA_VERSION,
  BRIEF_CARD_URI_PREFIX,
  briefCardResourceUri,
} from "./brief-card-types.ts";
import {
  NIWA_GLANCE,
  NIWA_OPEN,
  SURFACE_READ_NAME,
  SURFACE_RESOLVE_NAME,
  WEB_ENDPOINT_NAME,
  buildNiwaGlanceTool,
  buildNiwaOpenTool,
  executeNiwaGlance,
  executeNiwaOpen,
  listSurfaceResources,
  profileIncludesCodex,
  profileIncludesGui,
  readBriefCardResource,
  readCodexStatuslineResource,
  type McpProfile,
} from "./surface-tools.ts";

export { catalogOf } from "./tools.ts";
export type { Catalog, Tool } from "./tools.ts";
export { TOOL_CALL, TOOL_SEARCH, TOOL_SEARCH_SCHEMA_HINT } from "./search.ts";
export type { SearchIndex, ToolSearchDetail, ToolSearchItem, ToolSearchResult } from "./search.ts";
export { BRIEF_CARD_BUILD_HASH, renderBriefCardHtml };
export { BRIEF_CARD_MAX_BYTES, BRIEF_CARD_SCHEMA_VERSION, BRIEF_CARD_URI_PREFIX, briefCardResourceUri };
export type {
  BriefCardItem,
  BriefCardMeasure,
  BriefCardOrigin,
  BriefCardPayload,
  BriefCardScope,
  BriefCardSection,
  BriefCardSectionStatus,
  BriefCardSeverity,
  EstimateSource,
  ProgressBottleneck,
  ProgressNode,
  ProgressNodeState,
  ProgressSummary,
  ProgressUnit,
} from "./brief-card-types.ts";
export { NIWA_GLANCE, NIWA_OPEN, type McpProfile };

/** How the MCP server exposes actions in `tools/list`. */
export type McpCatalogMode = "auto" | "search" | "direct";

/** Maximum direct public actions in an explicitly narrowed `visible` list before `auto` switches to `search`. */
export const DIRECT_CATALOG_THRESHOLD = 20;

/** Environment variable overriding the MCP blocking-wait ceiling in milliseconds. */
export const MCP_WAIT_CAP_ENV = "NIWA_MCP_WAIT_CAP_MS";

/** Environment variable opting in to expose blocking / long-wait actions on MCP (default OFF). */
export const MCP_ALLOW_BLOCKING_ENV = "NIWA_MCP_ALLOW_BLOCKING";

/** Default MCP server-side wait cap (45s) kept safely below typical 60s MCP client timeouts. */
export const DEFAULT_MCP_WAIT_CAP_MS = 45_000;

/** Resolve the effective MCP wait cap in milliseconds from explicit option or environment. */
export function resolveMcpWaitCapMs(
  explicit?: number,
  env: Record<string, string | undefined> = process.env,
): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
    return Math.floor(explicit);
  }
  const raw = env[MCP_WAIT_CAP_ENV]?.trim();
  if (raw !== undefined && raw.length > 0) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return DEFAULT_MCP_WAIT_CAP_MS;
}

const SERVER_INFO = { name: "niwa", version: "0.1.0" } as const;
const SERVER_CAPABILITIES = { tools: { listChanged: true }, resources: {} } as const;

/** Maximum pages read when probing assigned tasks or open questions. */
const MAX_PROBE_PAGES = 50;

/**
 * Fallback instructions when the host cannot be queried during `initialize`: where the skill is,
 * since the tools say what they do and not how niwa is used.
 */
export const INSTRUCTIONS = [
  "niwa is the owner's local agent host. How to use it: run `niwa skill` (prints the skill) or `niwa skill list` (lists shipped skills).",
  "To install skills for yourself: `niwa skill install --harness <your harness kind>`.",
].join("\n");

/**
 * Build dynamic MCP `instructions` from active visible plugin summaries (never truncated).
 */
export function buildInstructions(
  domains: readonly PluginDescription[],
  effectiveMode: "direct" | "search",
  options?: { readonly blockingDisabled?: boolean },
): string {
  const lines: string[] = [
    "Niwa local agent host. Run `niwa skill` for usage (`niwa skill list` to list skills, `niwa skill install --harness <your harness kind>` to install).",
  ];
  if (effectiveMode === "search") {
    lines.push("Use tool_search to discover actions and schemas, then invoke via tool_call.");
  }
  if (options?.blockingDisabled === true) {
    lines.push("Use MCP for short calls and CLI `niwa wait` for waiting/long-running operations (blocking wait actions are disabled on MCP by default).");
  }
  const listed = domains.filter((plugin) => typeof plugin.summary === "string" && plugin.summary.trim().length > 0);
  if (listed.length > 0) {
    lines.push("Domains:");
    for (const plugin of listed) {
      const skill = plugin.skill?.trim();
      const skillSuffix = skill !== undefined && skill.length > 0 ? ` (skill: ${skill})` : "";
      lines.push(`- ${plugin.name}: ${plugin.summary!.trim()}${skillSuffix}`);
    }
  }
  return lines.join("\n");
}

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
  /** The actions the session may see; without it, every public action. */
  readonly visible?: readonly string[];
  /** Catalog exposure mode: `auto` (default), `search`, or `direct`. */
  readonly catalog?: McpCatalogMode;
  /** Surface profile: `text` (default, zero extra tools), `gui` (`niwa_open`), `codex` (`niwa_glance`), or `all`. */
  readonly profile?: McpProfile;
  /**
   * The mark the server was given (`NIWA_SESSION_MARK`): it names the session the server serves,
   * so the tool that answers a question can carry the exact schema of its open questions.
   */
  readonly mark?: string;
  /** Private stdio transport for a protected managed session. */
  readonly mcpTurnFence?: boolean;
  /** Who the server is: the token of the session it serves (`NIWA_ID`), else the owner's. */
  readonly token?: TokenSource;
  /** How the core client of a session is opened; by default, by connecting to the host of the home. */
  readonly connect?: Connector;
  /** How often a session that may not read the journal looks at its tools again, in milliseconds; less often while they do not change. */
  readonly refreshMs?: number;
  /** Override the MCP server wait cap in milliseconds (defaults to `NIWA_MCP_WAIT_CAP_MS` or 45000ms). */
  readonly waitCapMs?: number;
  /**
   * Expose blocking / long-wait actions (`blocking: true` or `*.wait` / `*-wait` / `*-wait-many`)
   * in the general MCP catalog. Defaults to `false` so agents use CLI `niwa wait` for waiting.
   * Explicit `visible` allowlists still keep their explicitly named actions (e.g. bound Swarm park).
   */
  readonly allowBlocking?: boolean;
}

/** Build the MCP server of one home. */
export function createMcpServer(opts: McpServerOptions): McpServer {
  const catalogMode: McpCatalogMode = opts.catalog ?? "auto";
  const allowBlocking = opts.allowBlocking === true;
  const profile: McpProfile = opts.mcpTurnFence ? "text" : opts.profile ?? "text";
  // A server serves one transport, so one connection: its fallback session id is its own.
  const connectionId = randomUUID();
  const bindings = new Map<SessionId, Promise<Binding>>();
  // Ended with the session: what waits between two looks at the tools stops waiting.
  const stopped = new AbortController();
  const server = new Server(SERVER_INFO, {
    capabilities: SERVER_CAPABILITIES,
    instructions: INSTRUCTIONS,
  });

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

  // Cached versioned catalog + BM25 search index for `callTool()` and `tool_search`:
  // populated on `initialize`, `tools/list`, refreshed by `watch`, or loaded on demand/miss.
  // Reused directly when the host's catalog `digest` is unchanged.
  let cachedCatalog: CachedCatalog | undefined;
  const loadCatalog = async (api: Binding["api"]): Promise<CachedCatalog> => {
    const description = await api.describe({ parts: ["input"] });
    if (
      cachedCatalog !== undefined &&
      description.digest !== undefined &&
      cachedCatalog.digest === description.digest
    ) {
      return cachedCatalog;
    }
    const loaded = buildCachedCatalog(description, opts.visible, catalogMode, allowBlocking);
    cachedCatalog = loaded;
    return loaded;
  };

  server.setRequestHandler(InitializeRequestSchema, async (request, extra) => {
    const requestedVersion = request.params.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
      ? requestedVersion
      : LATEST_PROTOCOL_VERSION;
    let instructions = INSTRUCTIONS;
    try {
      const { api } = await bindingOf(extra.sessionId);
      const loaded = await loadCatalog(api);
      instructions = buildInstructions(loaded.domains, loaded.effectiveMode, {
        blockingDisabled: opts.visible === undefined && !allowBlocking,
      });
    } catch {
      // Host unavailable during initialize: fall back to static instructions.
    }
    return {
      protocolVersion,
      capabilities: SERVER_CAPABILITIES,
      serverInfo: SERVER_INFO,
      instructions,
    };
  });

  const surfaceToolsFor = (loaded: CachedCatalog): Tool[] => {
    if (!loaded.canReadSurface) return [];
    const extra: Tool[] = [];
    if (profileIncludesGui(profile)) extra.push(buildNiwaOpenTool(BRIEF_CARD_BUILD_HASH));
    if (profileIncludesCodex(profile)) extra.push(buildNiwaGlanceTool());
    return extra;
  };

  // The tools as the session sees them now, and the fingerprint of the last list the server
  // gave out or looked at: the harness caches `tools[]`, so it is told only when this changes.
  const shownTools = async (api: Binding["api"]): Promise<Tool[]> => {
    const loaded = await loadCatalog(api);
    if (loaded.searchableEntries.length === 0) return [];
    if (opts.mcpTurnFence) {
      // A tools/list notification has no turn. Show schema metadata without probing requests or tasks.
      return loaded.effectiveMode === "direct" ? loaded.direct.tools : [buildToolSearchTool(loaded.domains), buildToolCallTool()];
    }
    if (loaded.effectiveMode === "direct") {
      const withQuestions = await exactAnswerTool(
        api,
        loaded.direct.tools,
        loaded.direct.actions,
        loaded.openQuestionsAction,
        opts.mark,
        deniedProbes,
      );
      const withTasks = await exactFinishTool(
        api,
        withQuestions,
        loaded.direct.actions,
        loaded.canProbeAssignedTasks,
        loaded.taskAssignedAction,
        deniedProbes,
      );
      return [...withTasks, ...surfaceToolsFor(loaded)];
    }
    const tools: Tool[] = [buildToolSearchTool(loaded.domains), buildToolCallTool(), ...surfaceToolsFor(loaded)];
    if (loaded.submitAnswerEntry !== undefined && opts.mark !== undefined) {
      const questions = await probeOpenQuestions(api, opts.mark, loaded.openQuestionsAction, deniedProbes);
      if (questions !== undefined && questions.length > 0) {
        tools.push(withOpenQuestions(loaded.submitAnswerEntry.tool, questions));
      }
    }
    if (loaded.taskFinishEntry !== undefined && loaded.canProbeAssignedTasks) {
      const tasks = await probeAssignedTasks(api, loaded.taskAssignedAction, deniedProbes);
      if (tasks !== undefined && tasks.length > 0) {
        tools.push(withAssignedTasks(loaded.taskFinishEntry.tool, tasks));
      }
    }
    return tools;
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
    if (opts.mcpTurnFence || (opts.visible !== undefined && !opts.visible.includes(RECORDS_READ_ACTION))) {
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

  server.setRequestHandler(ListResourcesRequestSchema, async (_request, extra) => {
    const { api } = await bindingOf(extra.sessionId);
    const loaded = cachedCatalog ?? (await loadCatalog(api));
    return {
      resources: listSurfaceResources(profile, loaded.canReadSurface, BRIEF_CARD_BUILD_HASH),
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request, extra) => {
    const uri = request.params.uri;
    const { api } = await bindingOf(extra.sessionId);
    const loaded = cachedCatalog ?? (await loadCatalog(api));

    if (profileIncludesGui(profile) && loaded.canReadSurface) {
      const briefCard = readBriefCardResource(uri, BRIEF_CARD_BUILD_HASH);
      if (briefCard !== undefined) return briefCard;
    }

    if (profileIncludesCodex(profile) && loaded.canReadSurface && uri === CODEX_STATUSLINE_URI) {
      return await readCodexStatuslineResource(api, request.params._meta, extra.signal);
    }

    throw new Error(`unknown or unavailable resource "${uri}"`);
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      const binding = await bindingOf(extra.sessionId);
      const turnLease = opts.mcpTurnFence ? async (): Promise<string> => {
        if (binding.api.prepareMcpTurn === undefined) throw new Error("Protected MCP transport is unavailable");
        extra.signal.throwIfAborted();
        const lease = await binding.api.prepareMcpTurn(extra.signal);
        // The pong is queued behind this client's cancellation notifications on the same stdio stream.
        // Capture the host turn first so a transition while waiting also invalidates this lease.
        await server.request({ method: "ping" }, EmptyResultSchema, { timeout: 5000, signal: extra.signal });
        extra.signal.throwIfAborted();
        return lease;
      } : undefined;
      const toolName = request.params.name;
      const rawArgs = (request.params.arguments ?? {}) as Record<string, unknown>;
      if (toolName === NIWA_OPEN || toolName === NIWA_GLANCE) {
        if (opts.mcpTurnFence) throw new Error("Surface helpers are unavailable on a protected MCP transport");
        let cached = cachedCatalog;
        if (cached === undefined) cached = await loadCatalog(binding.api);
        if (toolName === NIWA_OPEN) {
          if (!profileIncludesGui(profile) || !cached.canReadSurface) {
            throw new Error(`there is no tool "${NIWA_OPEN}"`);
          }
          return await executeNiwaOpen(binding.api, rawArgs, {
            canResolve: cached.canResolveSurface,
            canWebEndpoint: cached.canWebEndpoint,
            signal: extra.signal,
          });
        }
        if (!profileIncludesCodex(profile) || !cached.canReadSurface) {
          throw new Error(`there is no tool "${NIWA_GLANCE}"`);
        }
        return await executeNiwaGlance(binding.api, rawArgs, extra.signal);
      }
      // The request's cancellation is the call's: a caller that gave up does not leave a waiter on the host.
      const waitCapMs = resolveMcpWaitCapMs(opts.waitCapMs);
      return answer(
        await callTool(
          binding,
          toolName,
          rawArgs,
          () => cachedCatalog,
          loadCatalog,
          () => {
            cachedCatalog = undefined;
          },
          waitCapMs,
          allowBlocking,
          extra.signal,
          turnLease,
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

/** Whether a JSON Schema object declares a named top-level property. */
function acceptsProperty(schema: JsonSchema | undefined, property: string): boolean {
  const props = schema?.properties;
  return typeof props === "object" && props !== null && !Array.isArray(props) && Object.hasOwn(props, property);
}

/** Collect all open questions for `mark`, following pagination cursors when present. */
async function probeOpenQuestions(
  api: Binding["api"],
  mark: string,
  openQuestionsAction: PartialActionDescription | undefined,
  denied: { openQuestions: boolean },
): Promise<OpenQuestion[] | undefined> {
  if (denied.openQuestions) return undefined;
  const acceptsLimit = acceptsProperty(openQuestionsAction?.input, "limit");
  const all: OpenQuestion[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  try {
    for (let page = 0; page < MAX_PROBE_PAGES; page += 1) {
      const params: Record<string, unknown> = {
        mark,
        ...(acceptsLimit ? { limit: 100 } : {}),
        ...(cursor === undefined ? {} : { cursor }),
      };
      const listed = OpenQuestionsOutput.parse(await api.call(actionName(OPEN_QUESTIONS), params));
      all.push(...listed.questions);
      if (listed.hasMore !== true || listed.nextCursor === undefined || seenCursors.has(listed.nextCursor)) break;
      seenCursors.add(listed.nextCursor);
      cursor = listed.nextCursor;
    }
  } catch (error) {
    if (error instanceof HostError && error.denied !== undefined) denied.openQuestions = true;
    return undefined;
  }
  return all;
}

/** Collect all assigned open tasks for the caller, following pagination cursors when present. */
async function probeAssignedTasks(
  api: Binding["api"],
  taskAssignedAction: PartialActionDescription | undefined,
  denied: { assignedTasks: boolean },
): Promise<AssignedTask[] | undefined> {
  if (denied.assignedTasks) return undefined;
  const acceptsLimit = acceptsProperty(taskAssignedAction?.input, "limit");
  const all: AssignedTask[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  try {
    for (let page = 0; page < MAX_PROBE_PAGES; page += 1) {
      const params: Record<string, unknown> = {
        ...(acceptsLimit ? { limit: 100 } : {}),
        ...(cursor === undefined ? {} : { cursor }),
      };
      const listed = AssignedTasksOutput.parse(await api.call(actionName(TASK_ASSIGNED), params));
      all.push(...listed.tasks);
      if (listed.hasMore !== true || listed.nextCursor === undefined || seenCursors.has(listed.nextCursor)) break;
      seenCursors.add(listed.nextCursor);
      cursor = listed.nextCursor;
    }
  } catch (error) {
    if (error instanceof HostError && error.denied !== undefined) denied.assignedTasks = true;
    return undefined;
  }
  return all;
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
  openQuestionsAction: PartialActionDescription | undefined,
  mark: string | undefined,
  denied: { openQuestions: boolean },
): Promise<Tool[]> {
  const index = tools.findIndex((tool) => actions.get(tool.name) === SUBMIT_ANSWER);
  if (mark === undefined || index === -1 || denied.openQuestions) return [...tools];
  const questions = await probeOpenQuestions(api, mark, openQuestionsAction, denied);
  if (questions === undefined) return [...tools];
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
 * A caller that is not shown `task.finish` or may not probe `task.assigned`, a caller that owes
 * no result, and a host that cannot say (no tasks module) all get the tool as the action declares it.
 */
async function exactFinishTool(
  api: Binding["api"],
  tools: readonly Tool[],
  actions: ReadonlyMap<string, string>,
  canProbeAssignedTasks: boolean,
  taskAssignedAction: PartialActionDescription | undefined,
  denied: { assignedTasks: boolean },
): Promise<Tool[]> {
  const index = tools.findIndex((tool) => actions.get(tool.name) === TASK_FINISH);
  if (index === -1 || denied.assignedTasks || !canProbeAssignedTasks) return [...tools];
  const tasks = await probeAssignedTasks(api, taskAssignedAction, denied);
  if (tasks === undefined) return [...tools];
  return tools.map((tool, at) => (at === index ? withAssignedTasks(tool, tasks) : tool));
}

/** What `task.assigned` answers, as this surface reads it. */
const AssignedTasksOutput = z.object({
  tasks: z.array(
    z.object({ task: z.string().min(1), description: z.string(), result: JsonSchemaValue.optional() }),
  ),
  hasMore: z.boolean().optional(),
  nextCursor: z.string().optional(),
});

/** What `session.open-questions` answers, as this surface reads it. */
const OpenQuestionsOutput = z.object({
  questions: z.array(z.object({ request: z.string().min(1), schema: JsonSchemaValue })),
  hasMore: z.boolean().optional(),
  nextCursor: z.string().optional(),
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
  return { content: [{ type: "text", text: JSON.stringify(value ?? null) }] };
}

interface CachedCatalog {
  readonly description: Description | PartialDescription;
  readonly digest: string | undefined;
  readonly direct: Catalog;
  readonly directEntries: readonly CatalogEntry[];
  readonly searchableEntries: readonly CatalogEntry[];
  readonly searchIndex: SearchIndex;
  readonly domains: readonly PluginDescription[];
  readonly effectiveMode: "direct" | "search";
  readonly callableByTool: ReadonlyMap<string, CatalogEntry>;
  readonly callableByAction: ReadonlyMap<string, CatalogEntry>;
  readonly blockedByTool: ReadonlyMap<string, PartialActionDescription>;
  readonly blockedByAction: ReadonlyMap<string, PartialActionDescription>;
  readonly canProbeAssignedTasks: boolean;
  readonly taskAssignedAction: PartialActionDescription | undefined;
  readonly openQuestionsAction: PartialActionDescription | undefined;
  readonly submitAnswerEntry: CatalogEntry | undefined;
  readonly taskFinishEntry: CatalogEntry | undefined;
  readonly canReadSurface: boolean;
  readonly canResolveSurface: boolean;
  readonly canWebEndpoint: boolean;
}

function resolveEffectiveMode(
  mode: McpCatalogMode,
  visible: readonly string[] | undefined,
  directCount: number,
): "direct" | "search" {
  if (mode === "direct") return "direct";
  if (mode === "auto" && visible !== undefined && directCount <= DIRECT_CATALOG_THRESHOLD) return "direct";
  return "search";
}

function buildCachedCatalog(
  description: Description | PartialDescription,
  visible: readonly string[] | undefined,
  catalogMode: McpCatalogMode,
  allowBlocking: boolean,
): CachedCatalog {
  // Build catalog entries ONCE (with flows included), then derive direct entries without double-compacting schemas.
  const searchableEntries = catalogEntriesOf(description, visible, { includeFlows: true, allowBlocking });
  const directEntries =
    visible !== undefined
      ? searchableEntries
      : searchableEntries.filter((entry) => !isFlowAction(entry.action.name));
  const direct: Catalog = {
    tools: directEntries.map((entry) => entry.tool),
    actions: new Map(directEntries.map((entry) => [entry.tool.name, entry.action.name])),
    wrapped: new Set(directEntries.filter((entry) => entry.wrapped).map((entry) => entry.tool.name)),
  };
  const effectiveMode = resolveEffectiveMode(catalogMode, visible, directEntries.length);
  const domains = visibleDomainPlugins(description, searchableEntries);
  const index = buildSearchIndex(searchableEntries, description.plugins ?? domains);
  const callableByTool = new Map<string, CatalogEntry>();
  const callableByAction = new Map<string, CatalogEntry>();
  for (const entry of searchableEntries) {
    callableByTool.set(entry.tool.name, entry);
    callableByAction.set(String(entry.action.name), entry);
  }
  const blockedByTool = new Map<string, PartialActionDescription>();
  const blockedByAction = new Map<string, PartialActionDescription>();
  if (visible === undefined && !allowBlocking) {
    for (const action of description.actions) {
      if (isInternalAction(action) || isHarnessStartAction(action.name)) continue;
      if (!isBlockingAction(action)) continue;
      const actionKey = String(action.name);
      blockedByAction.set(actionKey, action);
      blockedByTool.set(toolNameOf(action.name), action);
    }
  }
  const taskAssignedAction = description.actions.find((entry) => entry.name === TASK_ASSIGNED);
  const openQuestionsAction = description.actions.find((entry) => entry.name === OPEN_QUESTIONS);
  const canProbeAssignedTasks =
    taskAssignedAction !== undefined && (visible === undefined || visible.includes(TASK_ASSIGNED));
  const submitAnswerEntry = searchableEntries.find((entry) => entry.action.name === SUBMIT_ANSWER);
  const taskFinishEntry = searchableEntries.find((entry) => entry.action.name === TASK_FINISH);
  const canReadSurface = callableByAction.has(SURFACE_READ_NAME);
  const canResolveSurface = callableByAction.has(SURFACE_RESOLVE_NAME);
  const canWebEndpoint = callableByAction.has(WEB_ENDPOINT_NAME);

  return {
    description,
    digest: description.digest,
    direct,
    directEntries,
    searchableEntries,
    searchIndex: index,
    domains,
    effectiveMode,
    callableByTool,
    callableByAction,
    blockedByTool,
    blockedByAction,
    canProbeAssignedTasks,
    taskAssignedAction,
    openQuestionsAction,
    submitAnswerEntry,
    taskFinishEntry,
    canReadSurface,
    canResolveSurface,
    canWebEndpoint,
  };
}

function formatValidationError(tool: string, error: z.ZodError): Error {
  const summary = error.issues
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
    .join("; ");
  return new Error(`invalid ${tool} arguments: ${summary}`);
}

interface WaitCapApplied {
  readonly action: string;
  readonly field: "timeoutMs" | "waitMs";
  readonly requestedMs: number;
  readonly cappedMs: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Cap blocking wait actions safely below typical 60s MCP client timeouts (`NIWA_MCP_WAIT_CAP_MS`, default 45000ms).
 * Returns the (possibly capped) input and cap metadata when a requested or default wait exceeded `capMs`.
 */
function applyMcpWaitCap(
  actionNameStr: string,
  input: unknown,
  capMs: number,
): { readonly input: unknown; readonly cap?: WaitCapApplied } {
  if (!isPlainRecord(input)) return { input };

  const capField = (
    field: "timeoutMs" | "waitMs",
    defaultWaitMs?: number,
  ): { readonly input: unknown; readonly cap?: WaitCapApplied } => {
    const raw = input[field];
    const requestedMs = typeof raw === "number" && Number.isFinite(raw) ? raw : defaultWaitMs;
    if (requestedMs === undefined || requestedMs <= capMs) return { input };
    return {
      input: { ...input, [field]: capMs },
      cap: { action: actionNameStr, field, requestedMs, cappedMs: capMs },
    };
  };

  if (actionNameStr === "session.turn-wait" || actionNameStr === "session.turn-wait-many" || actionNameStr === "session.ask-and-wait") {
    return capField("timeoutMs", 30_000);
  }
  if (actionNameStr === "session.turn" && input["wait"] !== false) {
    return capField("timeoutMs", 30_000);
  }
  if (actionNameStr === "workflow.wait") {
    return capField("timeoutMs", 60_000);
  }
  if (actionNameStr === "workflow.start" && input["wait"] === true) {
    return capField("timeoutMs", 60_000);
  }
  if (actionNameStr === "swarm.wait") {
    // Only cap explicit `timeoutMs` or external mission waits (never inject `timeoutMs` into bound-member park calls).
    if (typeof input["timeoutMs"] === "number") return capField("timeoutMs");
    if (typeof input["mission"] === "string") return capField("timeoutMs", 30_000);
    return { input };
  }
  if (
    (actionNameStr === "session.start" ||
      actionNameStr.startsWith("session.start.") ||
      actionNameStr === "session.send" ||
      actionNameStr === "session.resume" ||
      actionNameStr === "session.reopen" ||
      actionNameStr === "niwa.records.read" ||
      actionNameStr === "niwa.records.search") &&
    typeof input["waitMs"] === "number"
  ) {
    return capField("waitMs");
  }
  return { input };
}

function isStillRunningResult(actionNameStr: string, result: unknown): boolean {
  if (!isPlainRecord(result)) return false;
  if (actionNameStr === "session.turn-wait") {
    return result["status"] === "timed-out";
  }
  if (actionNameStr === "session.turn-wait-many") {
    return result["timedOut"] === true;
  }
  if (actionNameStr === "workflow.wait" || actionNameStr === "workflow.start") {
    return result["state"] === "running";
  }
  if (actionNameStr === "swarm.wait") {
    if (result["timedOut"] === true) return true;
    return Array.isArray(result["items"]) && result["items"].length === 0 && result["parked"] !== true;
  }
  if (
    actionNameStr === "session.start" ||
    actionNameStr.startsWith("session.start.") ||
    actionNameStr === "session.send" ||
    actionNameStr === "session.resume" ||
    actionNameStr === "session.reopen" ||
    actionNameStr === "session.turn" ||
    actionNameStr === "session.ask-and-wait"
  ) {
    if (result["status"] === "timed-out") return true;
    const nested = result["result"];
    return isPlainRecord(nested) && nested["status"] === "timed-out";
  }
  return false;
}

function sessionIdFromArgs(args: Record<string, unknown>): string | undefined {
  if (typeof args["session"] === "string" && args["session"].length > 0) return args["session"];
  const handle = args["handle"];
  if (isPlainRecord(handle) && typeof handle["session"] === "string" && handle["session"].length > 0) {
    return handle["session"];
  }
  return undefined;
}

/** Clear CLI-first error when a caller invokes a blocking wait action while MCP blocking is disabled. */
function blockingActionDisabledError(actionNameStr: string, rawArgs: Record<string, unknown>): Error {
  let guidance: string;
  if (actionNameStr === "session.turn-wait") {
    const rawSession = sessionIdFromArgs(rawArgs);
    const waitTarget = rawSession !== undefined && rawSession.startsWith("s-") ? rawSession : "<s-...>";
    const handle = isPlainRecord(rawArgs["handle"]) ? rawArgs["handle"] : undefined;
    const operation =
      typeof rawArgs["operation"] === "string"
        ? rawArgs["operation"]
        : typeof handle?.["operation"] === "string"
          ? handle["operation"]
          : undefined;
    const sessionFlag =
      rawSession === undefined
        ? "<session-id>"
        : /\s/.test(rawSession)
          ? JSON.stringify(rawSession)
          : rawSession;
    const direct =
      operation !== undefined
        ? ` (or \`niwa --json session.turn-wait --session ${sessionFlag} --operation ${operation}\`)`
        : "";
    guidance = `Run \`niwa wait ${waitTarget}\` via CLI instead${direct}.`;
  } else if (actionNameStr === "session.turn-wait-many") {
    const handles = Array.isArray(rawArgs["handles"]) ? rawArgs["handles"] : [];
    const sessions = [
      ...new Set(
        handles
          .filter(isPlainRecord)
          .map((h) => h["session"])
          .filter((s): s is string => typeof s === "string" && s.startsWith("s-")),
      ),
    ];
    const target = sessions.length > 0 ? sessions.join(" ") : "<s-...>";
    guidance = `Run \`niwa wait ${target}\` via CLI instead (or \`niwa --json session.turn-wait-many ...\`).`;
  } else if (
    actionNameStr === "session.turn" ||
    actionNameStr === "session.ask" ||
    actionNameStr === "session.ask-and-wait"
  ) {
    const rawSession = sessionIdFromArgs(rawArgs);
    const waitTarget = rawSession !== undefined && rawSession.startsWith("s-") ? rawSession : "<s-...>";
    guidance = `Send without blocking over MCP (e.g. session.send or session.turn-send) and wait via CLI \`niwa wait ${waitTarget}\`, or run \`niwa --json ${actionNameStr} ...\` via CLI.`;
  } else if (actionNameStr === "workflow.wait") {
    const rawRun = typeof rawArgs["run"] === "string" && rawArgs["run"].length > 0 ? rawArgs["run"] : undefined;
    const waitTarget = rawRun !== undefined && rawRun.startsWith("run-") ? rawRun : "<run-...>";
    const runArg = rawRun ?? "<run-id>";
    guidance = `Run \`niwa wait ${waitTarget}\` via CLI instead (or \`niwa --json workflow.wait --run ${runArg}\`).`;
  } else if (actionNameStr === "swarm.wait") {
    const rawMission =
      typeof rawArgs["mission"] === "string" && rawArgs["mission"].length > 0 ? rawArgs["mission"] : undefined;
    const waitTarget = rawMission !== undefined && rawMission.startsWith("m_") ? rawMission : "<m_...>";
    const missionArg = rawMission ?? "<mission-id>";
    const cursorFlag = typeof rawArgs["since"] === "number" ? ` --cursor ${String(rawArgs["since"])}` : "";
    const channelFlag =
      typeof rawArgs["channel"] === "string" && rawArgs["channel"].length > 0 ? ` --channel ${rawArgs["channel"]}` : "";
    const sinceFlag = typeof rawArgs["since"] === "number" ? ` --since ${String(rawArgs["since"])}` : "";
    guidance = `Run \`niwa wait ${waitTarget}${cursorFlag}${channelFlag}\` via CLI instead (or \`niwa --json swarm.wait --mission ${missionArg}${sinceFlag}\`).`;
  } else if (actionNameStr === "task.result") {
    const task = typeof rawArgs["task"] === "string" && rawArgs["task"].length > 0 ? rawArgs["task"] : "<task-id>";
    guidance = `Inspect non-blockingly with task.get over MCP, or wait/read via CLI \`niwa --json task.result --task ${task}\`.`;
  } else {
    guidance = `Run \`niwa --json ${actionNameStr}\` via CLI instead.`;
  }
  return new Error(
    `Action "${actionNameStr}" is a blocking wait action and is disabled on MCP by default to avoid client timeouts. ${guidance} To opt in on MCP, launch with \`niwa mcp --allow-blocking\` or set ${MCP_ALLOW_BLOCKING_ENV}=1.`,
  );
}

function cliHintForWait(
  actionNameStr: string,
  originalInput: unknown,
  result: unknown,
  preferUnifiedWait: boolean,
): string {
  const inputObj = isPlainRecord(originalInput) ? originalInput : {};
  const resultObj = isPlainRecord(result) ? result : {};
  if (actionNameStr === "workflow.wait" || actionNameStr === "workflow.start") {
    const runId = typeof resultObj["run"] === "string" ? resultObj["run"] : typeof inputObj["run"] === "string" ? inputObj["run"] : "<run-id>";
    return preferUnifiedWait ? `niwa wait ${runId}` : `niwa --json workflow.wait --run ${runId}`;
  }
  if (actionNameStr === "swarm.wait") {
    const mission = typeof inputObj["mission"] === "string" ? ` --mission ${inputObj["mission"]}` : "";
    const since = typeof inputObj["since"] === "number" ? ` --since ${String(inputObj["since"])}` : "";
    return `niwa --json swarm.wait${mission}${since}`;
  }
  if (actionNameStr === "session.turn-wait") {
    const session = typeof inputObj["session"] === "string" ? inputObj["session"] : "<session-id>";
    const operation = typeof inputObj["operation"] === "string" ? inputObj["operation"] : "<operation>";
    return `niwa --json session.turn-wait --session ${session} --operation ${operation}`;
  }
  const handle = isPlainRecord(resultObj["handle"]) ? resultObj["handle"] : undefined;
  if (handle !== undefined && typeof handle["session"] === "string" && typeof handle["operation"] === "string") {
    return preferUnifiedWait
      ? `niwa wait ${handle["session"]}`
      : `niwa --json session.turn-wait --session ${handle["session"]} --operation ${handle["operation"]}`;
  }
  return `niwa --json ${actionNameStr}`;
}

function wrapStillRunningIfCapped(
  cap: WaitCapApplied,
  originalInput: unknown,
  result: unknown,
  allowBlocking: boolean,
): unknown {
  if (!isStillRunningResult(cap.action, result)) return result;
  const base = isPlainRecord(result) ? result : {};
  const cliCmd = cliHintForWait(cap.action, originalInput, result, !allowBlocking);
  const rawStatus = base["status"];
  const nextStep = allowBlocking
    ? `Run \`${cliCmd}\` in background CLI, call ${cap.action} again to continue waiting, or raise your MCP client timeout and ${MCP_WAIT_CAP_ENV}.`
    : `Run \`${cliCmd}\` in background CLI to keep waiting, or raise your MCP client timeout and ${MCP_WAIT_CAP_ENV}.`;
  return {
    ...base,
    status: "still-running",
    action: cap.action,
    waitedMs: cap.cappedMs,
    requestedWaitMs: cap.requestedMs,
    cappedBy: MCP_WAIT_CAP_ENV,
    ...(rawStatus !== undefined && rawStatus !== "still-running" ? { rawStatus } : {}),
    hint: `Still running after MCP wait cap (${String(cap.cappedMs)}ms; requested ${String(cap.requestedMs)}ms). ${nextStep}`,
  };
}

async function dispatchEntry(
  api: Binding["api"],
  entry: CatalogEntry,
  args: Record<string, unknown>,
  invalidateCatalog: () => void,
  waitCapMs: number,
  allowBlocking: boolean,
  signal?: AbortSignal,
  turnLease?: () => Promise<string>,
): Promise<unknown> {
  // An action that takes no object has its input in `input`; otherwise fill `directory` always and `cwd` for non-read actions.
  const preparedInput = entry.wrapped
    ? args[WRAPPED_INPUT]
    : withWorkingDirectory(entry.tool.inputSchema, args, undefined, { fillCwd: entry.fillCwd });
  const actionNameStr = String(entry.action.name);
  const { input, cap } = applyMcpWaitCap(actionNameStr, preparedInput, waitCapMs);
  try {
    const mcpTurnLease = await turnLease?.();
    signal?.throwIfAborted();
    const result = await api.call(entry.action.name, input, signal === undefined && mcpTurnLease === undefined ? undefined : { signal, mcpTurnLease });
    return cap === undefined ? result : wrapStillRunningIfCapped(cap, preparedInput, result, allowBlocking);
  } catch (error) {
    if (error instanceof HostError && error.code === "UnknownAction") invalidateCatalog();
    throw error;
  }
}

/** Run one tool for the session of `binding`; throws when the call fails. */
async function callTool(
  binding: Binding,
  name: string,
  args: Record<string, unknown>,
  getCached: () => CachedCatalog | undefined,
  refreshCatalog: (api: Binding["api"]) => Promise<CachedCatalog>,
  invalidateCatalog: () => void,
  waitCapMs: number,
  allowBlocking: boolean,
  signal?: AbortSignal,
  turnLease?: () => Promise<string>,
): Promise<unknown> {
  const { api } = binding;
  let cached = getCached();
  let refreshed = false;
  if (cached === undefined) {
    cached = await refreshCatalog(api);
    refreshed = true;
  }

  if (name === TOOL_SEARCH) {
    if (cached.searchableEntries.length === 0 || cached.effectiveMode !== "search") {
      throw new Error(`there is no tool "${TOOL_SEARCH}"`);
    }
    const parsed = ToolSearchInput.safeParse(args);
    if (!parsed.success) throw formatValidationError(TOOL_SEARCH, parsed.error);
    return searchIndex(cached.searchIndex, parsed.data, SEARCH_MAX_BYTES);
  }

  if (name === TOOL_CALL) {
    if (cached.effectiveMode !== "search" || (cached.searchableEntries.length === 0 && cached.blockedByAction.size === 0)) {
      throw new Error(`there is no tool "${TOOL_CALL}"`);
    }
    const parsed = ToolCallInput.safeParse(args);
    if (!parsed.success) throw formatValidationError(TOOL_CALL, parsed.error);
    const target = parsed.data.name;
    let entry = cached.callableByAction.get(target) ?? cached.callableByTool.get(target);
    if (entry === undefined) {
      const blocked = cached.blockedByAction.get(target) ?? cached.blockedByTool.get(target);
      if (blocked !== undefined) {
        throw blockingActionDisabledError(String(blocked.name), parsed.data.arguments ?? {});
      }
      if (!refreshed) {
        cached = await refreshCatalog(api);
        entry = cached.callableByAction.get(target) ?? cached.callableByTool.get(target);
        if (entry === undefined) {
          const refreshedBlocked = cached.blockedByAction.get(target) ?? cached.blockedByTool.get(target);
          if (refreshedBlocked !== undefined) {
            throw blockingActionDisabledError(String(refreshedBlocked.name), parsed.data.arguments ?? {});
          }
        }
      }
    }
    if (entry === undefined) {
      throw new Error(`action "${target}" is not available. Use ${TOOL_SEARCH} to find available actions.`);
    }
    return dispatchEntry(api, entry, parsed.data.arguments ?? {}, invalidateCatalog, waitCapMs, allowBlocking, signal, turnLease);
  }

  let entry = cached.callableByTool.get(name);
  if (entry === undefined) {
    const blocked = cached.blockedByTool.get(name) ?? cached.blockedByAction.get(name);
    if (blocked !== undefined) {
      throw blockingActionDisabledError(String(blocked.name), args);
    }
    if (!refreshed) {
      cached = await refreshCatalog(api);
      entry = cached.callableByTool.get(name);
      if (entry === undefined) {
        const refreshedBlocked = cached.blockedByTool.get(name) ?? cached.blockedByAction.get(name);
        if (refreshedBlocked !== undefined) {
          throw blockingActionDisabledError(String(refreshedBlocked.name), args);
        }
      }
    }
  }
  // A tool the session may not see is not a tool at all: the call is refused by name.
  if (entry === undefined) {
    throw new Error(`there is no tool "${name}"`);
  }
  return dispatchEntry(api, entry, args, invalidateCatalog, waitCapMs, allowBlocking, signal, turnLease);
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
