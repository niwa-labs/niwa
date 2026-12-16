/**
 * Pure Bun SQLite history reader for OpenCode (`opencode.db`).
 *
 * Reads local history directly from SQLite in read-only mode without starting OpenCode or its
 * automation scheduler. Supports both OpenCode v2 (`session_v2`, `session_message`,
 * `session_part`, `blob`) and OpenCode v1 (`session`, `session_message`, `message`, `part`)
 * database schemas, including committed WAL rows.
 */

import { lstatSync, realpathSync, statSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { resolve } from "node:path";

import type { Database } from "bun:sqlite";

import { openReadonlySqlite } from "@niwa-labs/harness";
import { realPlace } from "@niwa-labs/sandbox";

import { sessionStorageIssueOf } from "./storage.ts";

/** File attachment on a user message. */
export interface OpenCodeFileAttachment {
  readonly data?: string;
  readonly uri?: string;
  readonly mime: string;
  readonly name?: string;
  readonly description?: string;
  readonly source?: { readonly type: "inline" } | { readonly type: "uri"; readonly uri: string };
  readonly mention?: { readonly start: number; readonly end: number; readonly text: string };
}

/** Content block in a completed or failed tool result. */
export type OpenCodeToolContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "file"; readonly uri: string; readonly mime: string; readonly name?: string };

/** Lifecycle state of an assistant tool call part. */
export type OpenCodeToolState =
  | { readonly status: "streaming"; readonly input: unknown }
  | { readonly status: "running"; readonly input: unknown; readonly metadata?: Record<string, unknown> }
  | {
      readonly status: "completed";
      readonly input: unknown;
      readonly content?: readonly OpenCodeToolContentBlock[];
      readonly metadata?: Record<string, unknown>;
    }
  | {
      readonly status: "error";
      readonly input: unknown;
      readonly error?: { readonly type?: string; readonly message?: string };
      readonly content?: readonly OpenCodeToolContentBlock[];
      readonly metadata?: Record<string, unknown>;
    };

/** One part of an assistant message's `content` array. */
export type OpenCodeAssistantPart =
  | {
      readonly type: "text";
      readonly text: string;
      readonly native?: Record<string, unknown>;
      readonly time?: { readonly created: number; readonly completed?: number };
    }
  | {
      readonly type: "reasoning";
      readonly text: string;
      readonly native?: Record<string, unknown>;
      readonly time?: { readonly created: number; readonly completed?: number };
    }
  | {
      readonly type: "tool";
      readonly id: string;
      readonly name: string;
      readonly state: OpenCodeToolState;
      readonly native?: Record<string, unknown>;
      readonly time: { readonly created: number; readonly completed?: number };
    };

/** Normalized transcript message produced by {@link OpenCodeHistory} and mapped by {@link OpenCodeReading}. */
export type OpenCodeWireMessage =
  | {
      readonly id: string;
      readonly type: "user";
      readonly text: string;
      readonly files?: readonly OpenCodeFileAttachment[];
      readonly time: { readonly created: number };
      readonly [key: string]: unknown;
    }
  | {
      readonly id: string;
      readonly type: "assistant";
      readonly agent?: string;
      readonly model: { readonly id: string; readonly providerID: string; readonly variant?: string };
      readonly content: readonly OpenCodeAssistantPart[];
      readonly time: { readonly created: number; readonly completed?: number };
      readonly [key: string]: unknown;
    }
  | {
      readonly id: string;
      readonly type: "compaction";
      readonly status: string;
      readonly summary: string;
      readonly reason?: string;
      readonly time: { readonly created: number };
      readonly [key: string]: unknown;
    }
  | {
      readonly id: string;
      readonly type: "idle";
      readonly outcome?: string;
      readonly time: { readonly created: number };
      readonly [key: string]: unknown;
    }
  | {
      readonly id: string;
      readonly type:
        | "system"
        | "synthetic"
        | "skill"
        | "shell"
        | "agent-switched"
        | "model-switched"
        | "location-switched";
      readonly time: { readonly created: number };
      readonly [key: string]: unknown;
    }
  | {
      readonly id: string;
      readonly type: string;
      readonly time: { readonly created: number };
      readonly [key: string]: unknown;
    };

export interface SummaryRow {
  readonly id: string;
  readonly title: string | null;
  readonly directory: string;
  readonly time_created: number;
  readonly time_updated: number;
}

interface MessageRow {
  readonly id: string;
  readonly type: string;
  readonly data: string;
}

interface PartRow {
  readonly message_id: string;
  readonly data: string;
}

interface LegacyV1MessageRow {
  readonly id: string;
  readonly time_created: number;
  readonly data: string;
}

interface LegacyV1PartRow {
  readonly id: string;
  readonly message_id: string;
  readonly time_created: number;
  readonly data: string;
}

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseObject(text: string): JsonObject {
  const decoded: unknown = JSON.parse(text);
  if (!isObject(decoded)) throw new Error("the stored OpenCode data is not a JSON object");
  return decoded;
}

export class HistoryUnavailable extends Error {}

const SIDECARS = ["-wal", "-shm", "-journal"] as const;

function diskState(path: string) {
  return [path, ...SIDECARS.map((suffix) => path + suffix)].map((name) =>
    lstatSync(name, { bigint: true, throwIfNoEntry: false }),
  );
}

function sameFile(before: BigIntStats | undefined, after: BigIntStats | undefined): boolean {
  if (before === undefined || after === undefined) return before === after;
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

function queryFile<T>(path: string, select: (database: Database) => T): T {
  const database = openReadonlySqlite(path);
  try {
    database.run("PRAGMA trusted_schema = OFF");
    return database.transaction(() => select(database))();
  } finally {
    database.close();
  }
}

function hasTable(database: Database, name: string): boolean {
  return database.query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !== null;
}

function sessionTableOf(database: Database): "session_v2" | "session" | undefined {
  if (hasTable(database, "session_v2")) return "session_v2";
  if (hasTable(database, "session")) return "session";
  return undefined;
}

/** A consistent, read-only SQLite view for each list, transcript, or raw session lookup. */
export class OpenCodeHistory {
  readonly #path: string;
  readonly #realHome: string;

  constructor(
    private readonly home: string,
    private readonly databaseFile: string,
  ) {
    this.#path = resolve(home, databaseFile);
    this.#realHome = realPlace(home);
    this.#validate();
  }

  #validate(): void {
    if (realPlace(this.home) !== this.#realHome) {
      throw new HistoryUnavailable("the OpenCode installation home now points to a different directory");
    }
    const issue = sessionStorageIssueOf({ OPENCODE_DB: this.databaseFile }, undefined, this.home);
    if (issue !== undefined) throw new HistoryUnavailable(issue);
  }

  #read<T>(select: (database: Database) => T): T {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      this.#validate();
      if (statSync(this.#path, { throwIfNoEntry: false })?.isFile() !== true) {
        throw new HistoryUnavailable("the OpenCode database is missing");
      }
      const path = realpathSync(this.#path);
      const before = diskState(path);
      const [, wal, shm, journal] = before;
      if (wal?.isFile() && shm?.isFile()) return queryFile(path, select);
      if (journal !== undefined || (wal !== undefined && wal.size !== 0n)) {
        throw new Error("the OpenCode database needs SQLite journal recovery before it can be read without writes");
      }
      // A checkpointed WAL-mode database can have no auxiliary files. `openReadonlySqlite` falls
      // back to an immutable handle when SQLite refuses to create `-shm` on a read-only handle.
      // Discard the result if a writer touched the file or created a journal while it was open.
      const unchanged = () => {
        this.#validate();
        const after = diskState(path);
        return realpathSync(this.#path) === path && before.every((file, index) => sameFile(file, after[index]));
      };
      let result: T;
      try {
        result = queryFile(path, select);
      } catch (error) {
        if (unchanged()) throw error;
        continue;
      }
      if (unchanged()) return result;
    }
    throw new Error("the OpenCode database changed during the history read");
  }

  list(directory: string | undefined, since: number | undefined): SummaryRow[] {
    return this.#read((database) => {
      const table = sessionTableOf(database);
      if (table === undefined) return [];
      return database
        .query<SummaryRow, [string | null, number | null]>(
          `SELECT id, title, directory, time_created, time_updated FROM ${table}
           WHERE (?1 IS NULL OR directory = ?1) AND (?2 IS NULL OR time_updated >= ?2)
           ORDER BY time_updated DESC, id DESC`,
        )
        .all(directory ?? null, since ?? null);
    });
  }

  /** Look up a persisted session's working directory without throwing on missing DB/session. */
  directoryOf(native: string): string | undefined {
    try {
      return this.#read((database) => {
        const table = sessionTableOf(database);
        if (table === undefined) return undefined;
        const row = database
          .query<{ readonly directory: string | null }, [string]>(`SELECT directory FROM ${table} WHERE id = ?`)
          .get(native);
        return typeof row?.directory === "string" && row.directory !== "" ? row.directory : undefined;
      });
    } catch {
      return undefined;
    }
  }

  load(native: string):
    | {
        messages: OpenCodeWireMessage[];
        children: Array<{ native: string; created: number }>;
      }
    | undefined {
    return this.#read((database) => {
      const table = sessionTableOf(database);
      if (table === undefined) return undefined;
      if (database.query(`SELECT id FROM ${table} WHERE id = ?`).get(native) === null) return undefined;

      const children = database
        .query<{ native: string; created: number }, [string]>(
          `SELECT id AS native, time_created AS created FROM ${table} WHERE parent_id = ?`,
        )
        .all(native);

      if (hasTable(database, "session_message")) {
        const rows = database
          .query<MessageRow, [string]>(
            `SELECT id, type, data FROM session_message WHERE session_id = ? ORDER BY seq`,
          )
          .all(native);
        if (rows.length > 0 || !hasTable(database, "message")) {
          // Older OpenCode v2 builds kept assistant content inline before the parts projection.
          const parts = new Map<string, JsonObject[]>();
          if (hasTable(database, "session_part")) {
            for (const row of database
              .query<PartRow, [string]>(
                `SELECT message_id, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal`,
              )
              .all(native)) {
              const data = parseObject(row.data);
              const group = parts.get(row.message_id);
              if (group === undefined) parts.set(row.message_id, [data]);
              else group.push(data);
            }
          }
          return { messages: rows.map((row) => messageOf(database, row, parts.get(row.id))), children };
        }
      }

      if (hasTable(database, "message")) {
        return { messages: loadV1Messages(database, native), children };
      }

      return { messages: [], children };
    });
  }

  rawSession(native: string): unknown {
    return this.#read((database) => {
      const table = sessionTableOf(database);
      if (table === undefined) throw new HistoryUnavailable(`the OpenCode session ${native} is missing`);
      const row = database
        .query<Record<string, unknown>, [string]>(`SELECT * FROM ${table} WHERE id = ?`)
        .get(native);
      if (row === null) throw new HistoryUnavailable(`the OpenCode session ${native} is missing`);
      const json = (value: unknown): JsonObject | undefined =>
        typeof value === "string" ? parseObject(value) : undefined;
      const model = json(row["model"]);
      const revert = json(row["revert"]);
      const wire = {
        id: row["id"],
        projectID: row["project_id"] ?? "global",
        title: row["title"] ?? undefined,
        parentID: row["parent_id"] ?? undefined,
        fork:
          row["fork_session_id"] && row["fork_boundary"]
            ? { sessionID: row["fork_session_id"], boundary: json(row["fork_boundary"]) }
            : undefined,
        agent: row["agent"] ?? undefined,
        model: model && { ...model, variant: model["variant"] ?? "default" },
        cost: typeof row["cost"] === "number" ? row["cost"] : 0,
        tokens: {
          input: typeof row["tokens_input"] === "number" ? row["tokens_input"] : 0,
          output: typeof row["tokens_output"] === "number" ? row["tokens_output"] : 0,
          reasoning: typeof row["tokens_reasoning"] === "number" ? row["tokens_reasoning"] : 0,
          cache: {
            read: typeof row["tokens_cache_read"] === "number" ? row["tokens_cache_read"] : 0,
            write: typeof row["tokens_cache_write"] === "number" ? row["tokens_cache_write"] : 0,
          },
        },
        location: { directory: row["directory"] },
        subpath: row["path"] || undefined,
        metadata: json(row["metadata"]),
        permissions: typeof row["permission"] === "string" ? JSON.parse(row["permission"]) : undefined,
        revert: revert === undefined ? undefined : normalizeRevert(revert),
        outcome: row["idle_outcome"] ?? undefined,
        time: {
          created: row["time_created"],
          updated: row["time_updated"],
          busy: row["time_busy"] ?? undefined,
          idle: row["time_idle"] ?? undefined,
          viewed: row["time_viewed"] ?? undefined,
          archived: row["time_archived"] ?? undefined,
        },
      };
      return JSON.parse(JSON.stringify(wire));
    });
  }
}

// -- OpenCode v2 legacy upgrades & normalization -------------------------------

function rename(value: JsonObject, from: string, to: string): JsonObject {
  if (!(from in value)) return value;
  const { [from]: moved, ...rest } = value;
  return to in rest ? rest : { ...rest, [to]: moved };
}

function omit(value: JsonObject, key: string): JsonObject {
  if (!(key in value)) return value;
  const { [key]: _, ...rest } = value;
  return rest;
}

function upgradeToolResult(value: JsonObject): JsonObject {
  if (!("providerResultState" in value)) return value;
  const { providerResultState, ...rest } = value;
  if (!isObject(providerResultState)) return rest;
  return {
    ...rest,
    native: { ...(isObject(rest["native"]) ? rest["native"] : {}), ...providerResultState },
  };
}

function upgradeAssistantPart(value: unknown): unknown {
  if (!isObject(value)) return value;
  if (value["type"] === "text" || value["type"] === "reasoning") {
    return rename(value, "state", "native");
  }
  if (value["type"] === "tool") {
    return upgradeToolResult(rename(value, "providerState", "native"));
  }
  return value;
}

function upgradeCompactionRecent(data: JsonObject): JsonObject {
  const text = data["recent"];
  const rest = omit(data, "recent");
  if (typeof text !== "string" || text === "") return rest;
  const metadata = isObject(rest["metadata"]) ? rest["metadata"] : {};
  return { ...rest, metadata: { recent: text, ...metadata } };
}

function upgradeMediaPart(message: unknown): unknown {
  if (!isObject(message) || !Array.isArray(message["content"])) return message;
  return {
    ...message,
    content: message["content"].map((part) => {
      if (!isObject(part) || part["type"] !== "media" || part["media"] !== undefined || typeof part["data"] !== "string") {
        return part;
      }
      const { mediaType, data, ...rest } = part;
      return { ...rest, media: { source: { type: "base64", data, mediaType } } };
    }),
  };
}

function upgradeProviderContext(data: JsonObject): JsonObject {
  const context = data["providerContext"];
  const rest = omit(data, "providerContext");
  if (!isObject(context)) return rest;
  const messages = context["messages"];
  return {
    ...rest,
    native: { messages: Array.isArray(messages) ? messages.map(upgradeMediaPart) : messages },
  };
}

function upgradeLegacyMessage(type: string, data: JsonObject): JsonObject {
  if (type === "assistant") {
    const upgraded = rename(data, "providerState", "native");
    if (!Array.isArray(upgraded["content"])) return upgraded;
    return { ...upgraded, content: upgraded["content"].map(upgradeAssistantPart) };
  }
  if (type === "compaction") {
    return upgradeProviderContext(upgradeCompactionRecent(rename(data, "providerState", "native")));
  }
  return data;
}

function normalizeRevert(revert: JsonObject): JsonObject {
  if (!Array.isArray(revert["files"])) return revert;
  return {
    ...revert,
    files: revert["files"].map((entry) => {
      if (!isObject(entry) || typeof entry["path"] !== "string" || typeof entry["file"] === "string") return entry;
      const { path, ...rest } = entry;
      return { ...rest, file: path };
    }),
  };
}

/** Mirrors OpenCode's inline media projection: missing stored blobs become plain text notes. */
function messageOf(database: Database, row: MessageRow, parts?: JsonObject[]): OpenCodeWireMessage {
  const data = parseObject(row.data);
  if (row.type === "assistant" && parts !== undefined) {
    data["content"] = Array.isArray(data["content"]) ? [...parts, ...data["content"]] : parts;
  }
  if (row.type === "user" && Array.isArray(data["files"])) {
    data["files"] = data["files"].map((file: unknown) => inlineMedia(database, file, "attachment"));
  }
  if (row.type === "assistant" && Array.isArray(data["content"])) {
    data["content"] = data["content"].map((part: unknown) => {
      if (!isObject(part) || part["type"] !== "tool" || !isObject(part["state"])) return part;
      const state = part["state"];
      if ((state["status"] !== "completed" && state["status"] !== "error") || !Array.isArray(state["content"])) {
        return part;
      }
      return {
        ...part,
        state: { ...state, content: state["content"].map((item: unknown) => inlineMedia(database, item, "tool")) },
      };
    });
  }
  const normalized: JsonObject = { ...upgradeLegacyMessage(row.type, data), id: row.id, type: row.type };
  const time = normalized["time"];
  if (!isObject(time) || typeof time["created"] !== "number" || !Number.isFinite(time["created"])) {
    throw new Error(`the stored OpenCode message ${row.id} is missing a valid creation timestamp`);
  }
  return normalized as OpenCodeWireMessage;
}

function inlineMedia(database: Database, value: unknown, kind: "attachment" | "tool"): unknown {
  if (!isObject(value) || (kind === "tool" && value["type"] !== "file")) return value;
  const { uri, mime, name, ...rest } = value;
  if (typeof uri !== "string" || !/^media:[a-f0-9]{64}$/.test(uri) || typeof mime !== "string") return value;
  const stored = hasTable(database, "blob")
    ? database.query<{ data: Uint8Array }, [string]>("SELECT data FROM blob WHERE hash = ?").get(uri.slice(6))
    : null;
  const named = name === undefined ? {} : { name };
  if (stored !== null) {
    const encoded = Buffer.from(stored.data).toString("base64");
    return kind === "attachment"
      ? { ...rest, mime, ...named, data: encoded }
      : { ...value, uri: `data:${mime};base64,${encoded}` };
  }
  const text = `[media unavailable: ${typeof name === "string" ? `${name} (${mime})` : mime}]`;
  return kind === "attachment"
    ? { ...rest, ...named, mime: "text/plain", data: Buffer.from(text).toString("base64") }
    : { type: "text", text };
}

// -- OpenCode v1 (`message` + `part`) projection -------------------------------

function loadV1Messages(database: Database, native: string): OpenCodeWireMessage[] {
  const rows = database
    .query<LegacyV1MessageRow, [string]>(
      `SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC`,
    )
    .all(native);
  const partsByMessage = new Map<string, LegacyV1PartRow[]>();
  if (hasTable(database, "part")) {
    for (const part of database
      .query<LegacyV1PartRow, [string]>(
        `SELECT id, message_id, time_created, data FROM part WHERE session_id = ? ORDER BY time_created ASC, id ASC`,
      )
      .all(native)) {
      const list = partsByMessage.get(part.message_id);
      if (list === undefined) partsByMessage.set(part.message_id, [part]);
      else list.push(part);
    }
  }

  const out: OpenCodeWireMessage[] = [];
  for (const row of rows) {
    const data = parseObject(row.data);
    const role = typeof data["role"] === "string" ? data["role"] : "";
    const timeObj = isObject(data["time"]) ? data["time"] : undefined;
    const created =
      typeof timeObj?.["created"] === "number" && Number.isFinite(timeObj["created"])
        ? timeObj["created"]
        : row.time_created;
    const completed =
      typeof timeObj?.["completed"] === "number" && Number.isFinite(timeObj["completed"])
        ? timeObj["completed"]
        : undefined;
    const rawParts = partsByMessage.get(row.id) ?? [];

    if (role === "user") {
      const texts: string[] = [];
      const files: OpenCodeFileAttachment[] = [];
      for (const entry of rawParts) {
        const part = parseObject(entry.data);
        if (part["type"] === "text" && typeof part["text"] === "string") {
          texts.push(part["text"]);
        } else if (part["type"] === "file" && typeof part["mime"] === "string") {
          files.push({
            mime: part["mime"],
            ...(typeof part["filename"] === "string" ? { name: part["filename"] } : {}),
            ...(typeof part["url"] === "string" ? { uri: part["url"] } : {}),
          });
        }
      }
      out.push({
        ...data,
        id: row.id,
        type: "user",
        text: texts.join("\n"),
        ...(files.length > 0 ? { files } : {}),
        time: { created },
      });
      continue;
    }

    if (role === "assistant") {
      const providerID =
        typeof data["providerID"] === "string" && data["providerID"] !== ""
          ? data["providerID"]
          : isObject(data["model"]) && typeof data["model"]["providerID"] === "string"
            ? data["model"]["providerID"]
            : "opencode";
      const modelID =
        typeof data["modelID"] === "string" && data["modelID"] !== ""
          ? data["modelID"]
          : isObject(data["model"]) && typeof data["model"]["modelID"] === "string"
            ? data["model"]["modelID"]
            : "unknown";
      const content: OpenCodeAssistantPart[] = [];
      for (const entry of rawParts) {
        const part = parseObject(entry.data);
        const partType = part["type"];
        const partTime = isObject(part["time"]) ? part["time"] : undefined;
        const partCreated =
          typeof partTime?.["start"] === "number"
            ? partTime["start"]
            : typeof partTime?.["created"] === "number"
              ? partTime["created"]
              : entry.time_created;
        const partCompleted =
          typeof partTime?.["end"] === "number"
            ? partTime["end"]
            : typeof partTime?.["completed"] === "number"
              ? partTime["completed"]
              : undefined;

        if (partType === "text" && typeof part["text"] === "string") {
          content.push({
            type: "text",
            text: part["text"],
            time: { created: partCreated, ...(partCompleted === undefined ? {} : { completed: partCompleted }) },
          });
        } else if (partType === "reasoning" && typeof part["text"] === "string") {
          content.push({
            type: "reasoning",
            text: part["text"],
            time: { created: partCreated, ...(partCompleted === undefined ? {} : { completed: partCompleted }) },
          });
        } else if (partType === "tool" && typeof part["tool"] === "string") {
          const rawState = isObject(part["state"]) ? part["state"] : {};
          const rawStatus = typeof rawState["status"] === "string" ? rawState["status"] : "running";
          const stateTime = isObject(rawState["time"]) ? rawState["time"] : undefined;
          const toolCreated =
            typeof stateTime?.["start"] === "number" ? stateTime["start"] : partCreated;
          const toolCompleted =
            typeof stateTime?.["end"] === "number" ? stateTime["end"] : partCompleted;
          const callId = typeof part["callID"] === "string" && part["callID"] !== "" ? part["callID"] : entry.id;
          let state: OpenCodeToolState;
          if (rawStatus === "completed") {
            const blocks: OpenCodeToolContentBlock[] = [];
            if (typeof rawState["output"] === "string") {
              blocks.push({ type: "text", text: rawState["output"] });
            }
            if (Array.isArray(rawState["attachments"])) {
              for (const att of rawState["attachments"]) {
                if (isObject(att) && typeof att["mime"] === "string" && typeof att["url"] === "string") {
                  blocks.push({ type: "file", uri: att["url"], mime: att["mime"] });
                }
              }
            }
            state = { status: "completed", input: rawState["input"] ?? {}, content: blocks };
          } else if (rawStatus === "error") {
            const errMsg = typeof rawState["error"] === "string" ? rawState["error"] : undefined;
            state = {
              status: "error",
              input: rawState["input"] ?? {},
              ...(errMsg === undefined ? {} : { error: { type: "Error", message: errMsg } }),
            };
          } else {
            state = { status: "running", input: rawState["input"] ?? {} };
          }
          content.push({
            type: "tool",
            id: callId,
            name: part["tool"],
            state,
            time: { created: toolCreated, ...(toolCompleted === undefined ? {} : { completed: toolCompleted }) },
          });
        } else if (partType === "compaction") {
          out.push({
            ...part,
            id: entry.id,
            type: "compaction",
            status: "completed",
            summary: typeof part["summary"] === "string" ? part["summary"] : "",
            time: { created: partCreated },
          });
        }
      }
      out.push({
        ...data,
        id: row.id,
        type: "assistant",
        model: { id: modelID, providerID },
        content,
        time: { created, ...(completed === undefined ? {} : { completed }) },
      });
      continue;
    }

    out.push({
      ...data,
      id: row.id,
      type: role || "unknown",
      time: { created },
    });
  }
  return out;
}
