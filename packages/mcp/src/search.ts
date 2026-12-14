/**
 * search.ts — progressive MCP catalog discovery (`tool_search`) and dispatch (`tool_call`).
 *
 * Ranks visible public actions with BM25 over action names, plugin domains, descriptions, and
 * top-level property names/descriptions, packing results strictly within a 32 KiB UTF-8 budget
 * with deterministic offset continuation and zero silent truncation.
 */

import { z } from "zod";

import type { Description, Effect, JsonSchema, PluginDescription, Recovery } from "@niwa-labs/core";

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

const BM25_K1 = 1.2;
const BM25_B = 0.75;

const WEIGHT_NAME = 3;
const WEIGHT_PLUGIN = 2;
const WEIGHT_DESCRIPTION = 1.5;
const WEIGHT_PROPERTY = 1;

const utf8Encoder = new TextEncoder();

/** Validated input schema for `tool_search`. */
export const ToolSearchInput = z
  .object({
    query: z.string().optional(),
    plugin: z.string().optional(),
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
  readonly tool: string;
  readonly plugin?: string;
  readonly effect: Effect;
  readonly recovery: Recovery;
  readonly description: string;
  readonly inputSchema: JsonSchema;
}

/** Response envelope returned by `tool_search`. */
export interface ToolSearchResult {
  readonly tools: ToolSearchItem[];
  readonly total: number;
  readonly nextOffset?: number;
  readonly skills?: string[];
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
  description: Description,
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
    "Search available Niwa actions by keyword or plugin domain before calling them with tool_call.",
  ];
  if (domains.length > 0) {
    lines.push(`Domains: ${domains.map((domain) => String(domain.name)).join(", ")} (see server instructions for summaries and skills).`);
  }
  return {
    name: TOOL_SEARCH,
    description: lines.join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords, action name, or domain terms (BM25 ranked); omit to browse.",
        },
        plugin: {
          type: "string",
          description: "Filter by plugin/domain name (e.g. sessions, workflow, forge, memory).",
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
  readonly tf: ReadonlyMap<string, number>;
  readonly dl: number;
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
  dl += addWeighted(tf, tokenize(String(entry.action.name)), WEIGHT_NAME);
  if (entry.action.plugin !== undefined) {
    dl += addWeighted(tf, tokenize(String(entry.action.plugin)), WEIGHT_PLUGIN);
  }
  dl += addWeighted(tf, tokenize(entry.tool.description), WEIGHT_DESCRIPTION);
  dl += addWeighted(tf, topLevelPropertyTokens(entry.tool.inputSchema), WEIGHT_PROPERTY);
  return { entry, tf, dl: Math.max(1, dl) };
}

function toSearchItem(entry: CatalogEntry): ToolSearchItem {
  return {
    action: String(entry.action.name),
    tool: entry.tool.name,
    ...(entry.action.plugin === undefined ? {} : { plugin: String(entry.action.plugin) }),
    effect: entry.action.effect,
    recovery: entry.action.recovery,
    description: entry.tool.description,
    inputSchema: entry.tool.inputSchema,
  };
}

function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function compareByName(a: CatalogEntry, b: CatalogEntry): number {
  const left = String(a.action.name);
  const right = String(b.action.name);
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Search and paginate over the session's searchable public actions.
 *
 * Ranks matches with BM25 (exact action/tool name match boosted first), or browses in
 * lexicographical order when `query` is omitted/empty, packing items strictly within `maxBytes`
 * (default 32 KiB) and always returning at least 1 item when `offset < total`.
 */
export function searchCatalog(
  entries: readonly CatalogEntry[],
  params: ToolSearchParams,
  maxBytes: number = SEARCH_MAX_BYTES,
  plugins?: readonly PluginDescription[],
): ToolSearchResult {
  const pluginSkill = new Map<string, string>();
  for (const plugin of plugins ?? []) {
    const skill = plugin.skill?.trim();
    if (skill !== undefined && skill.length > 0) {
      pluginSkill.set(String(plugin.name), skill);
    }
  }
  const skillsFor = (items: readonly ToolSearchItem[]): string[] => {
    if (pluginSkill.size === 0) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of items) {
      if (item.plugin === undefined) continue;
      const skill = pluginSkill.get(item.plugin);
      if (skill !== undefined && !seen.has(skill)) {
        seen.add(skill);
        out.push(skill);
      }
    }
    return out;
  };
  const pluginFilter = params.plugin?.trim().toLowerCase();
  const filtered =
    pluginFilter !== undefined && pluginFilter.length > 0
      ? entries.filter((entry) => entry.action.plugin !== undefined && String(entry.action.plugin).toLowerCase() === pluginFilter)
      : [...entries];

  const queryRaw = params.query?.trim() ?? "";
  let ordered: CatalogEntry[];

  if (queryRaw.length === 0) {
    ordered = [...filtered].sort(compareByName);
  } else {
    const queryLower = queryRaw.toLowerCase();
    const queryTokens = [...new Set(tokenize(queryRaw))];
    const docs = filtered.map(indexEntry);
    const n = docs.length;
    const avgdl = n === 0 ? 1 : docs.reduce((sum, doc) => sum + doc.dl, 0) / n;
    const df = new Map<string, number>();
    for (const doc of docs) {
      for (const token of doc.tf.keys()) {
        df.set(token, (df.get(token) ?? 0) + 1);
      }
    }

    const scored: Array<{ entry: CatalogEntry; exact: boolean; score: number }> = [];
    for (const doc of docs) {
      const actionLower = String(doc.entry.action.name).toLowerCase();
      const toolLower = doc.entry.tool.name.toLowerCase();
      const exact = actionLower === queryLower || toolLower === queryLower;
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

  const total = ordered.length;
  const offset = params.offset ?? 0;
  const limit = params.limit ?? SEARCH_DEFAULT_LIMIT;
  if (offset >= total) {
    return { tools: [], total };
  }

  const window = ordered.slice(offset, offset + limit);
  const packed: ToolSearchItem[] = [];
  for (const entry of window) {
    const item = toSearchItem(entry);
    const candidate = [...packed, item];
    const hasMoreAfter = offset + candidate.length < total;
    const candidateSkills = skillsFor(candidate);
    const envelope: ToolSearchResult = {
      tools: candidate,
      total,
      ...(hasMoreAfter ? { nextOffset: offset + candidate.length } : {}),
      ...(candidateSkills.length > 0 ? { skills: candidateSkills } : {}),
    };
    if (packed.length > 0 && utf8Bytes(JSON.stringify(envelope)) > maxBytes) {
      break;
    }
    packed.push(item);
  }

  const nextOffset = offset + packed.length < total ? offset + packed.length : undefined;
  const packedSkills = skillsFor(packed);
  return {
    tools: packed,
    total,
    ...(nextOffset === undefined ? {} : { nextOffset }),
    ...(packedSkills.length > 0 ? { skills: packedSkills } : {}),
  };
}
