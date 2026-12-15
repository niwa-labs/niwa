/**
 * search.ts — progressive MCP catalog discovery (`tool_search`) and dispatch (`tool_call`).
 *
 * Supports:
 * - Exact multi-name resolution when all whitespace/comma-separated query tokens match exact
 *   action or tool names (zero BM25 noise).
 * - Compact `detail: "signature"` default using `agentSignature()` with an explicit retrieval
 *   pointer to `detail: "schema"` for full compacted JSON Schemas.
 * - Cross-tool `$defs` deduplication in `detail: "schema"` mode.
 * - Precomputed BM25 search index built once per catalog version and reused across searches.
 */

import { z } from "zod";

import { deduplicateSchemaDefs } from "@niwa-labs/core";
import type {
  Description,
  Effect,
  JsonSchema,
  PartialDescription,
  PluginDescription,
  Recovery,
} from "@niwa-labs/core";

import type { CatalogEntry, Tool } from "./tools.ts";

/** Name of the progressive discovery tool. */
export const TOOL_SEARCH = "tool_search";

/** Name of the progressive invocation tool. */
export const TOOL_CALL = "tool_call";

/** Default number of tools returned by `tool_search`. */
export const SEARCH_DEFAULT_LIMIT = 10;

/** Maximum number of tools returned by `tool_search`. */
export const SEARCH_MAX_LIMIT = 30;

/** Compact UTF-8 byte ceiling for a single `tool_search` response (32 KiB). */
export const SEARCH_MAX_BYTES = 32_768;

/** Retrieval pointer emitted in `detail: "signature"` responses. */
export const TOOL_SEARCH_SCHEMA_HINT = 'Use detail="schema" for full JSON Schema.';

const BM25_K1 = 1.2;
const BM25_B = 0.75;

const WEIGHT_NAME = 3;
const WEIGHT_PLUGIN = 2;
const WEIGHT_DESCRIPTION = 1.5;
const WEIGHT_PROPERTY = 1;

const utf8Encoder = new TextEncoder();

/** Detail level for `tool_search` results. */
export type ToolSearchDetail = "signature" | "schema";

/** Validated input schema for `tool_search`. */
export const ToolSearchInput = z
  .object({
    query: z.string().optional(),
    plugin: z.string().optional(),
    detail: z.enum(["signature", "schema"]).optional(),
    limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT).optional(),
    offset: z.number().int().min(0).optional(),
  })
  .strict();

export type ToolSearchParams = z.output<typeof ToolSearchInput>;

/** Validated input schema for `tool_call`. */
export const ToolCallInput = z
  .object({
    name: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export type ToolCallParams = z.output<typeof ToolCallInput>;

/** One discovered action returned by `tool_search`. */
export interface ToolSearchItem {
  readonly action: string;
  readonly tool?: string;
  readonly plugin?: string;
  /** Compact deterministic TS-like signature (present when `detail: "signature"`). */
  readonly signature?: string;
  /** Full metadata and compacted JSON Schema (present when `detail: "schema"`). */
  readonly effect?: Effect;
  readonly recovery?: Recovery;
  readonly description?: string;
  readonly inputSchema?: JsonSchema;
}

/** Response envelope returned by `tool_search`. */
export interface ToolSearchResult {
  readonly detail: ToolSearchDetail;
  readonly tools: ToolSearchItem[];
  /** Shared `$defs` lifted across 2+ tools when `detail: "schema"`. */
  readonly $defs?: Record<string, JsonSchema>;
  readonly total: number;
  readonly nextOffset?: number;
  readonly skills?: string[];
  /** Explicit retrieval hint for fetching full JSON Schema when `detail: "signature"`. */
  readonly schemaHint?: string;
}

/**
 * Tokenize text for BM25 without stemming.
 *
 * Splits alphanumeric runs (`[A-Za-z0-9]+`) to lowercase and additionally splits camelCase/acronym
 * identifiers (`includePipelines` -> `includepipelines`, `include`, `pipelines`) so both exact
 * parameter names and component words match.
 */
export function tokenize(text: string): string[] {
  const matches = text.match(/[A-Za-z0-9]+/g);
  if (matches === null) return [];
  const tokens: string[] = [];
  for (const segment of matches) {
    const lower = segment.toLowerCase();
    tokens.push(lower);
    const split = segment
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(" ");
    if (split.length > 1) {
      for (const part of split) {
        const normalized = part.toLowerCase();
        if (normalized.length > 0 && normalized !== lower) {
          tokens.push(normalized);
        }
      }
    }
  }
  return tokens;
}

/** Active visible plugins with non-empty summaries that have at least one searchable action. */
export function visibleDomainPlugins(
  description: Description | PartialDescription,
  searchableEntries: readonly CatalogEntry[],
): PluginDescription[] {
  if (description.plugins === undefined || description.plugins.length === 0) return [];
  const active = new Set<string>();
  for (const entry of searchableEntries) {
    if (entry.action.plugin !== undefined) active.add(String(entry.action.plugin));
  }
  const domains: PluginDescription[] = [];
  for (const plugin of description.plugins) {
    const summary = plugin.summary?.trim();
    if (summary === undefined || summary.length === 0) continue;
    if (!active.has(String(plugin.name))) continue;
    const skill = plugin.skill?.trim();
    domains.push({
      name: plugin.name,
      summary,
      ...(skill !== undefined && skill.length > 0 ? { skill } : {}),
    });
  }
  return domains;
}

/**
 * Build the `tool_search` MCP tool definition.
 *
 * Keeps `tools/list` lean by NOT duplicating the full domain summaries and skill tags that
 * already live in MCP `initialize.instructions` — lists only active visible domain names.
 */
export function buildToolSearchTool(domains: readonly PluginDescription[]): Tool {
  const lines: string[] = [
    "Search available Niwa actions by keyword, plugin domain, or exact action names before calling them with tool_call.",
  ];
  if (domains.length > 0) {
    lines.push(
      `Domains: ${domains.map((domain) => String(domain.name)).join(", ")} (see server instructions for summaries and skills).`,
    );
  }
  return {
    name: TOOL_SEARCH,
    description: lines.join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Exact space/comma-separated action names (returns only those matches) or BM25 keywords; omit to browse.",
        },
        plugin: {
          type: "string",
          description: "Filter by plugin/domain name (e.g. sessions, workflow, forge, memory).",
        },
        detail: {
          enum: ["signature", "schema"],
          description:
            'Output detail: "signature" (default, compact TS-like signatures) or "schema" (full JSON Schema with deduplicated $defs).',
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: SEARCH_MAX_LIMIT,
          description: `Max tools to return (default ${String(SEARCH_DEFAULT_LIMIT)}, max ${String(SEARCH_MAX_LIMIT)}).`,
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Pagination offset from previous nextOffset.",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  };
}

/** Build the `tool_call` MCP tool definition. */
export function buildToolCallTool(): Tool {
  return {
    name: TOOL_CALL,
    description:
      "Invoke any available Niwa action discovered via tool_search by passing its action name and JSON arguments.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          minLength: 1,
          description: 'Action name (e.g. "forge.pr.list") or MCP tool name ("forge_pr_list").',
        },
        arguments: {
          type: "object",
          description: "Action input arguments matching its inputSchema (default {}).",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  };
}

interface IndexedDoc {
  readonly entry: CatalogEntry;
  readonly actionLower: string;
  readonly toolLower: string;
  readonly pluginLower: string | undefined;
  readonly tf: ReadonlyMap<string, number>;
  readonly dl: number;
}

interface CorpusStats {
  readonly docs: readonly IndexedDoc[];
  readonly sorted: readonly CatalogEntry[];
  readonly avgdl: number;
  readonly df: ReadonlyMap<string, number>;
}

/** Cached BM25 + exact-lookup search index built once per catalog version. */
export interface SearchIndex {
  readonly all: CorpusStats;
  readonly byActionLower: ReadonlyMap<string, CatalogEntry>;
  readonly byToolLower: ReadonlyMap<string, CatalogEntry>;
  readonly pluginSkill: ReadonlyMap<string, string>;
  readonly byPlugin: Map<string, CorpusStats>;
}

function addWeighted(tf: Map<string, number>, tokens: readonly string[], weight: number): number {
  let added = 0;
  for (const token of tokens) {
    tf.set(token, (tf.get(token) ?? 0) + weight);
    added += weight;
  }
  return added;
}

function topLevelPropertyTokens(schema: JsonSchema): string[] {
  const props = schema.properties;
  if (typeof props !== "object" || props === null || Array.isArray(props)) return [];
  const tokens: string[] = [];
  for (const [propName, propSchema] of Object.entries(props)) {
    tokens.push(...tokenize(propName));
    if (
      typeof propSchema === "object" &&
      propSchema !== null &&
      !Array.isArray(propSchema) &&
      typeof propSchema.description === "string"
    ) {
      tokens.push(...tokenize(propSchema.description));
    }
  }
  return tokens;
}

function indexEntry(entry: CatalogEntry): IndexedDoc {
  const tf = new Map<string, number>();
  let dl = 0;
  const actionStr = String(entry.action.name);
  dl += addWeighted(tf, tokenize(actionStr), WEIGHT_NAME);
  if (entry.action.plugin !== undefined) {
    dl += addWeighted(tf, tokenize(String(entry.action.plugin)), WEIGHT_PLUGIN);
  }
  dl += addWeighted(tf, tokenize(entry.tool.description), WEIGHT_DESCRIPTION);
  dl += addWeighted(tf, topLevelPropertyTokens(entry.tool.inputSchema), WEIGHT_PROPERTY);
  return {
    entry,
    actionLower: actionStr.toLowerCase(),
    toolLower: entry.tool.name.toLowerCase(),
    pluginLower: entry.action.plugin === undefined ? undefined : String(entry.action.plugin).toLowerCase(),
    tf,
    dl: Math.max(1, dl),
  };
}

function compareByName(a: CatalogEntry, b: CatalogEntry): number {
  const left = String(a.action.name);
  const right = String(b.action.name);
  return left < right ? -1 : left > right ? 1 : 0;
}

function buildCorpusStats(docs: readonly IndexedDoc[]): CorpusStats {
  const n = docs.length;
  const avgdl = n === 0 ? 1 : docs.reduce((sum, doc) => sum + doc.dl, 0) / n;
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const token of doc.tf.keys()) {
      df.set(token, (df.get(token) ?? 0) + 1);
    }
  }
  const sorted = docs.map((d) => d.entry).sort(compareByName);
  return { docs, sorted, avgdl, df };
}

/** Build a reusable BM25 + exact-name search index once per host catalog version. */
export function buildSearchIndex(
  entries: readonly CatalogEntry[],
  plugins?: readonly PluginDescription[],
): SearchIndex {
  const docs = entries.map(indexEntry);
  const byActionLower = new Map<string, CatalogEntry>();
  const byToolLower = new Map<string, CatalogEntry>();
  for (const doc of docs) {
    byActionLower.set(doc.actionLower, doc.entry);
    byToolLower.set(doc.toolLower, doc.entry);
  }
  const pluginSkill = new Map<string, string>();
  for (const plugin of plugins ?? []) {
    const skill = plugin.skill?.trim();
    if (skill !== undefined && skill.length > 0) {
      pluginSkill.set(String(plugin.name), skill);
    }
  }
  return {
    all: buildCorpusStats(docs),
    byActionLower,
    byToolLower,
    pluginSkill,
    byPlugin: new Map(),
  };
}

function corpusForPlugin(index: SearchIndex, pluginFilter: string | undefined): CorpusStats {
  if (pluginFilter === undefined || pluginFilter.length === 0) return index.all;
  const cached = index.byPlugin.get(pluginFilter);
  if (cached !== undefined) return cached;
  const filteredDocs = index.all.docs.filter((doc) => doc.pluginLower === pluginFilter);
  const stats = buildCorpusStats(filteredDocs);
  index.byPlugin.set(pluginFilter, stats);
  return stats;
}

function toSignatureItem(entry: CatalogEntry): ToolSearchItem {
  return {
    action: String(entry.action.name),
    ...(entry.action.plugin === undefined ? {} : { plugin: String(entry.action.plugin) }),
    signature: entry.signature,
  };
}

function toSchemaItem(entry: CatalogEntry, inputSchema: JsonSchema): ToolSearchItem {
  return {
    action: String(entry.action.name),
    tool: entry.tool.name,
    ...(entry.action.plugin === undefined ? {} : { plugin: String(entry.action.plugin) }),
    effect: entry.action.effect,
    recovery: entry.action.recovery,
    description: entry.tool.description,
    inputSchema,
  };
}

function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/**
 * If every whitespace/comma-separated token in `queryRaw` matches an exact action or tool name
 * (respecting `pluginFilter`), return those exact entries in caller order with zero BM25 noise.
 */
function resolveExactNames(
  index: SearchIndex,
  queryRaw: string,
  pluginFilter: string | undefined,
): CatalogEntry[] | undefined {
  const tokens = queryRaw
    .split(/[\s,]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return undefined;
  const resolved: CatalogEntry[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const entry = index.byActionLower.get(token) ?? index.byToolLower.get(token);
    if (entry === undefined) return undefined;
    if (pluginFilter !== undefined && pluginFilter.length > 0) {
      const entryPlugin = entry.action.plugin === undefined ? undefined : String(entry.action.plugin).toLowerCase();
      if (entryPlugin !== pluginFilter) return undefined;
    }
    const key = String(entry.action.name);
    if (!seen.has(key)) {
      seen.add(key);
      resolved.push(entry);
    }
  }
  return resolved;
}

/**
 * Search and paginate over a pre-built `SearchIndex`.
 *
 * - Exact multi-name resolution when all whitespace/comma-separated query terms match exact action/tool names.
 * - Cached BM25 ranking for keyword queries, or lexicographical browse when `query` is omitted.
 * - Default `detail: "signature"` emits compact TS-like signatures with a retrieval pointer to `detail: "schema"`.
 * - `detail: "schema"` emits full compacted JSON Schemas with cross-tool `$defs` deduplication.
 * - Packs strictly within `maxBytes` (default 32 KiB), always returning >= 1 item when `offset < total`.
 */
export function searchIndex(
  index: SearchIndex,
  params: ToolSearchParams,
  maxBytes: number = SEARCH_MAX_BYTES,
): ToolSearchResult {
  const detail: ToolSearchDetail = params.detail ?? "signature";
  const pluginFilter = params.plugin?.trim().toLowerCase();
  const corpus = corpusForPlugin(index, pluginFilter);

  const skillsFor = (entries: readonly CatalogEntry[]): string[] => {
    if (index.pluginSkill.size === 0) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of entries) {
      if (entry.action.plugin === undefined) continue;
      const skill = index.pluginSkill.get(String(entry.action.plugin));
      if (skill !== undefined && !seen.has(skill)) {
        seen.add(skill);
        out.push(skill);
      }
    }
    return out;
  };

  const queryRaw = params.query?.trim() ?? "";
  let ordered: readonly CatalogEntry[];

  if (queryRaw.length === 0) {
    ordered = corpus.sorted;
  } else {
    const exactMulti = resolveExactNames(index, queryRaw, pluginFilter);
    if (exactMulti !== undefined) {
      ordered = exactMulti;
    } else {
      const queryLower = queryRaw.toLowerCase();
      const queryTokens = [...new Set(tokenize(queryRaw))];
      const n = corpus.docs.length;
      const avgdl = corpus.avgdl;
      const df = corpus.df;

      const scored: Array<{ entry: CatalogEntry; exact: boolean; score: number }> = [];
      for (const doc of corpus.docs) {
        const exact = doc.actionLower === queryLower || doc.toolLower === queryLower;
        let score = 0;
        for (const token of queryTokens) {
          const f = doc.tf.get(token);
          if (f === undefined) continue;
          const docFreq = df.get(token) ?? 0;
          const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5));
          score += idf * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + BM25_B * (doc.dl / avgdl))));
        }
        if (exact || score > 0) {
          scored.push({ entry: doc.entry, exact, score });
        }
      }

      scored.sort((a, b) => {
        if (a.exact !== b.exact) return a.exact ? -1 : 1;
        if (b.score !== a.score) return b.score - a.score;
        return compareByName(a.entry, b.entry);
      });
      ordered = scored.map((item) => item.entry);
    }
  }

  const total = ordered.length;
  const offset = params.offset ?? 0;
  const limit = params.limit ?? SEARCH_DEFAULT_LIMIT;
  if (offset >= total) {
    return { detail, tools: [], total };
  }

  const window = ordered.slice(offset, offset + limit);

  const buildEnvelope = (entriesSlice: readonly CatalogEntry[]): ToolSearchResult => {
    const hasMoreAfter = offset + entriesSlice.length < total;
    const nextOffset = hasMoreAfter ? offset + entriesSlice.length : undefined;
    const skills = skillsFor(entriesSlice);

    if (detail === "signature") {
      return {
        detail,
        tools: entriesSlice.map(toSignatureItem),
        total,
        ...(nextOffset === undefined ? {} : { nextOffset }),
        ...(skills.length > 0 ? { skills } : {}),
        ...(entriesSlice.length > 0 ? { schemaHint: TOOL_SEARCH_SCHEMA_HINT } : {}),
      };
    }

    const deduped = deduplicateSchemaDefs(entriesSlice.map((entry) => entry.tool.inputSchema));
    const items = entriesSlice.map((entry, idx) => toSchemaItem(entry, deduped.schemas[idx] ?? entry.tool.inputSchema));
    return {
      detail,
      tools: items,
      ...(deduped.defs === undefined ? {} : { $defs: deduped.defs }),
      total,
      ...(nextOffset === undefined ? {} : { nextOffset }),
      ...(skills.length > 0 ? { skills } : {}),
    };
  };

  let packed: CatalogEntry[] = [];
  let packedEnvelope: ToolSearchResult | undefined;
  for (const entry of window) {
    const candidate = [...packed, entry];
    const envelope = buildEnvelope(candidate);
    if (packed.length > 0 && utf8Bytes(JSON.stringify(envelope)) > maxBytes) {
      break;
    }
    packed = candidate;
    packedEnvelope = envelope;
  }

  return packedEnvelope ?? buildEnvelope([]);
}

/**
 * Convenience wrapper building a one-off search index and searching `entries`.
 * Production MCP paths reuse `CachedCatalog.searchIndex` built once per host digest.
 */
export function searchCatalog(
  entries: readonly CatalogEntry[],
  params: ToolSearchParams,
  maxBytes: number = SEARCH_MAX_BYTES,
  plugins?: readonly PluginDescription[],
): ToolSearchResult {
  return searchIndex(buildSearchIndex(entries, plugins), params, maxBytes);
}
