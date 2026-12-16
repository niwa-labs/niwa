/**
 * Reads the OpenCode transcript directly from SQLite (`opencode.db`) without starting OpenCode.
 *
 * A locator is `opencode:v1:<message>:<part>`: the 0-based place of the message in the session's
 * full ordered message list, and the 0-based place of the record among that message's mapped
 * records — an assistant message of a text and a tool yields part 0 (the text), part 1 (the call)
 * and part 2 (the result). A session spawned inside this one sits where it was created: after the
 * last message that existed then, as a part of its own beyond that message's own records; a child
 * created before the first message sits at message -1.
 */

import { statSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import { optionalJsonOf, timestamp } from "@niwa-labs/core";
import {
  EMPTY,
  HarnessIdSchema,
  LocatorSchema,
  NOT_SCANNED,
  NativeSessionIdSchema,
  canonicalStorageRoot,
  failedCoverage,
  modelName,
  takeImages,
  unavailableCoverage,
} from "@niwa-labs/harness";
import type {
  Coverage,
  HarnessId,
  ImageMark,
  Locator,
  SessionFilter,
  SessionId,
  SessionInfo,
  SessionReading,
  SessionRecord,
  SessionSourceFingerprint,
} from "@niwa-labs/harness";

import { HistoryUnavailable, OpenCodeHistory } from "./history.ts";
import type { OpenCodeWireMessage } from "./history.ts";
import { defaultOpenCodeHome, installationHome, storageEnvOf } from "./storage.ts";
import { opencodeToolShape } from "./tools.ts";

export interface OpenCodeReadingOptions {
  /** The id of the installation this side serves. */
  readonly harness: HarnessId;
  /**
   * The installation's state directory, ending in `opencode`. The default is
   * `$XDG_DATA_HOME/opencode` or `~/.local/share/opencode`.
   */
  readonly home?: string;
  /** Installation environment. An explicit `home` takes precedence over `XDG_DATA_HOME`. */
  readonly env?: Readonly<Record<string, string>>;
}

/** A record before the reading side has put its locator in. */
type Unlocated = SessionRecord extends infer R ? (R extends unknown ? Omit<R, "locator"> : never) : never;

/** The place of a record in its session. */
interface Position {
  readonly message: number;
  readonly part: number;
}

interface Item {
  readonly at: Position;
  readonly record: Unlocated;
}

/** A loaded session: its messages in order, and the sessions spawned inside it. */
export interface LoadedSession {
  readonly messages: readonly OpenCodeWireMessage[];
  readonly children: ReadonlyArray<{ readonly native: string; readonly created: number }>;
}

const LOCATOR = /^opencode:v1:(-?\d+):(\d+)$/;

function encode(at: Position): Locator {
  return LocatorSchema.parse(`opencode:v1:${at.message}:${at.part}`);
}

function decode(locator: Locator): Position {
  const match = LOCATOR.exec(locator);
  if (match === null) throw new Error(`opencode: ${locator} is not a locator of this side`);
  return { message: Number(match[1]), part: Number(match[2]) };
}

function compare(a: Position, b: Position): number {
  return a.message - b.message || a.part - b.part;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isImage(value: { readonly mime?: string }): boolean {
  return value.mime?.startsWith("image/") ?? false;
}

/**
 * What one message says, as common records without their locators. `isLast` names the last
 * message of the session: only its tail can still be at work, and only an assistant message that
 * has no completion time of its own is the half-written line.
 */
export function recordsOfMessage(message: OpenCodeWireMessage, isLast: boolean): Unlocated[] {
  const running =
    isLast &&
    message.type === "assistant" &&
    (message as Extract<OpenCodeWireMessage, { type: "assistant" }>).time.completed === undefined;
  const created = message.time.created;
  switch (message.type) {
    case "user": {
      const user = message as Extract<OpenCodeWireMessage, { type: "user" }>;
      const images: ImageMark[] = [];
      for (const file of user.files ?? []) {
        if (!isImage(file)) continue;
        images.push({ at: file.mention?.start ?? user.text.length, mime: file.mime });
      }
      return [
        {
          kind: "user",
          text: user.text,
          ...(images.length === 0 ? {} : { images }),
          at: user.time.created,
          incomplete: false,
        },
      ];
    }
    case "assistant": {
      const assistant = message as Extract<OpenCodeWireMessage, { type: "assistant" }>;
      const model = modelName(`${assistant.model.providerID}/${assistant.model.id}`);
      const records: Unlocated[] = [];
      for (const part of assistant.content) {
        if (part.type === "text") {
          records.push({
            kind: "assistant",
            text: part.text,
            model,
            at: assistant.time.created,
            incomplete: running,
          });
        } else if (part.type === "reasoning") {
          records.push({
            kind: "thinking",
            text: part.text,
            redacted: false,
            at: part.time?.created ?? assistant.time.created,
            incomplete: running,
          });
        } else {
          const state = part.state;
          const atWork = state.status === "streaming" || state.status === "running";
          records.push({
            kind: "tool-call",
            callId: part.id,
            name: part.name,
            ...opencodeToolShape(part.name, state.input),
            input: optionalJsonOf(state.input),
            at: part.time.created,
            incomplete: running || (isLast && atWork),
          });
          if (atWork) continue;
          const blocks = state.content ?? [];
          const { rest, images } = takeImages(blocks, (block) =>
            block.type === "file" && isImage(block) ? { mime: block.mime } : undefined,
          );
          records.push({
            kind: "tool-result",
            callId: part.id,
            name: part.name,
            output: optionalJsonOf(rest),
            ok: state.status === "completed",
            ...(images.length === 0 ? {} : { images }),
            at: part.time.completed ?? part.time.created,
            incomplete: running,
          });
        }
      }
      return records;
    }
    case "compaction": {
      const compaction = message as Extract<OpenCodeWireMessage, { type: "compaction" }>;
      if (compaction.status === "failed") {
        return [{ kind: "unknown", metadata: true, raw: message, at: compaction.time.created, incomplete: false }];
      }
      return [
        {
          kind: "compaction",
          summary: compaction.summary,
          at: compaction.time.created,
          incomplete: compaction.status === "running",
        },
      ];
    }
    case "idle":
      return [];
    case "system":
    case "synthetic":
    case "skill":
    case "shell":
    case "agent-switched":
    case "model-switched":
    case "location-switched":
      return [{ kind: "unknown", metadata: true, raw: message, at: created, incomplete: false }];
    default:
      return [{ kind: "unknown", raw: message, at: created, incomplete: false }];
  }
}

/** Where the sessions spawned inside a session sit: after the last message that existed when each was created. */
function nestedItems(harness: HarnessId, loaded: LoadedSession): Item[] {
  const { messages, children } = loaded;
  if (children.length === 0) return [];
  const anchorOf = (created: number): number => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const found = messages[index];
      if (found !== undefined && found.time.created <= created) return index;
    }
    return -1;
  };
  const sorted = [...children].sort((a, b) => a.created - b.created || a.native.localeCompare(b.native));
  const taken = new Map<number, number>();
  return sorted.map((child) => {
    const anchor = anchorOf(child.created);
    const base = anchor === -1 ? 0 : recordsOfMessage(messages[anchor]!, anchor === messages.length - 1).length;
    const index = taken.get(anchor) ?? 0;
    taken.set(anchor, index + 1);
    return {
      at: { message: anchor, part: base + index },
      record: {
        kind: "nested",
        child: { harness, native: NativeSessionIdSchema.parse(child.native) },
        at: child.created,
        incomplete: false,
      },
    };
  });
}

/**
 * The records of a session in the order they sit, with where each is. Only what follows `after`
 * is given. From the first record that is not whole on, nothing is: a reader does not move past a
 * half-written line — a child anchored past the line is as incomplete as the line it sits in.
 */
export function* itemsOf(harness: HarnessId, loaded: LoadedSession, after: Position | undefined): Generator<Item> {
  const given = (at: Position): boolean => after === undefined || compare(at, after) > 0;
  const marked = (item: Item): Item => (tail ? { ...item, record: { ...item.record, incomplete: true } } : item);
  const nested = nestedItems(harness, loaded)[Symbol.iterator]();
  let ahead = nested.next();
  let tail = false;
  for (; !ahead.done && ahead.value.at.message === -1; ahead = nested.next()) {
    if (given(ahead.value.at)) yield marked(ahead.value);
  }
  const isLast = loaded.messages.length - 1;
  for (const [place, message] of loaded.messages.entries()) {
    for (const [part, record] of recordsOfMessage(message, place === isLast).entries()) {
      tail ||= record.incomplete;
      const at = { message: place, part };
      if (!given(at)) continue;
      yield { at, record: tail ? { ...record, incomplete: true } : record };
    }
    for (; !ahead.done && ahead.value.at.message === place; ahead = nested.next()) {
      if (given(ahead.value.at)) yield marked(ahead.value);
    }
  }
  for (; !ahead.done; ahead = nested.next()) {
    if (given(ahead.value.at)) yield marked(ahead.value);
  }
}

/** What `raw` gives back: the stored JSON of a message, or of the session that was spawned. */
const RawRecordSchema = z.looseObject({ id: z.string().min(1) });

/** A read-only Bun SQLite history reader for OpenCode (`opencode.db`). */
export class OpenCodeReading implements SessionReading {
  readonly #harness: HarnessId;
  readonly #history: OpenCodeHistory;
  readonly #storageRoot: string;
  #probeCache?: { readonly stamp: string; readonly items: readonly SessionSourceFingerprint[] };

  constructor(options: OpenCodeReadingOptions) {
    this.#harness = HarnessIdSchema.parse(options.harness);
    const home = installationHome(options.home ?? defaultOpenCodeHome(options.env));
    const storage = storageEnvOf(options.env);
    const dbName = storage["OPENCODE_DB"] ?? "opencode.db";
    this.#history = new OpenCodeHistory(home, dbName);
    this.#storageRoot = join(home, dbName);
  }

  readonly rawSchema = RawRecordSchema;

  storageGroup() {
    return {
      root: canonicalStorageRoot(this.#storageRoot),
      format: "opencode",
    };
  }

  /** Fast SQLite sessions-table probe with pre-resolved metadata for local OpenCode databases. */
  async probe(): Promise<readonly SessionSourceFingerprint[]> {
    const dbStat = statSync(this.#storageRoot, { throwIfNoEntry: false });
    if (dbStat === undefined) {
      this.#probeCache = undefined;
      return [];
    }
    const walStat = statSync(`${this.#storageRoot}-wal`, { throwIfNoEntry: false });
    const stamp = `${String(Math.trunc(dbStat.mtimeMs))}:${String(dbStat.size)}:${String(Math.trunc(walStat?.mtimeMs ?? 0))}:${String(walStat?.size ?? 0)}`;
    if (this.#probeCache?.stamp === stamp) return this.#probeCache.items;
    try {
      const rows = this.#history.list(undefined, undefined);
      const items: SessionSourceFingerprint[] = rows.map((row) => {
        const native = NativeSessionIdSchema.parse(row.id);
        const title = row.title?.replace(/\s+/g, " ").trim();
        const info: SessionInfo = {
          id: { harness: this.#harness, native },
          ...(title === undefined || title === "" ? {} : { title }),
          cwd: row.directory,
          startedAt: timestamp(row.time_created),
          updatedAt: timestamp(row.time_updated),
        };
        return {
          native,
          sourcePath: `${this.#storageRoot}/${row.id}`,
          mtimeMs: Math.max(0, Math.trunc(row.time_updated)),
          size: Math.max(0, Math.trunc(row.time_updated)),
          auxStamp: `${title ?? ""}\u0000${row.directory}`,
          info,
        };
      });
      this.#probeCache = { stamp, items };
      return items;
    } catch {
      return [];
    }
  }

  async *list(filter?: SessionFilter): AsyncIterable<SessionInfo> {
    try {
      const wanted = filter?.natives !== undefined ? new Set(filter.natives) : undefined;
      for (const row of this.#history.list(filter?.cwd, filter?.since)) {
        if (wanted !== undefined && !wanted.has(row.id)) continue;
        if (filter?.since !== undefined && row.time_updated < filter.since) continue;
        const title = row.title?.replace(/\s+/g, " ").trim();
        yield {
          id: { harness: this.#harness, native: NativeSessionIdSchema.parse(row.id) },
          ...(title === undefined || title === "" ? {} : { title }),
          cwd: row.directory,
          startedAt: timestamp(row.time_created),
          updatedAt: timestamp(row.time_updated),
        };
      }
    } catch {
      // A listing that cannot be read ends there; the reading side never crashes the caller.
    }
  }

  /** Records of a session, after `from` when given. */
  async *read(id: SessionId, from?: Locator): AsyncIterable<SessionRecord> {
    const after = from === undefined ? undefined : decode(from);
    try {
      const loaded = this.#history.load(id.native);
      if (loaded === undefined) return;
      for (const { at, record } of itemsOf(this.#harness, loaded, after)) {
        yield { ...record, locator: encode(at) } as SessionRecord;
      }
    } catch {
      // A session that cannot be read yields what it has; the reading side never crashes the caller.
    }
  }

  /** The stored JSON at a locator: the message whole, or the session that was spawned. */
  async raw(id: SessionId, locator: Locator): Promise<unknown> {
    const at = decode(locator);
    const loaded = this.#history.load(id.native);
    if (loaded === undefined) throw new Error(`opencode: no session ${id.native}`);
    const message = at.message >= 0 ? loaded.messages[at.message] : undefined;
    if (message !== undefined) {
      const isLast = at.message === loaded.messages.length - 1;
      if (at.part < recordsOfMessage(message, isLast).length) return message;
    }
    const nested = nestedItems(this.#harness, loaded).find((item) => compare(item.at, at) === 0);
    if (nested?.record.kind === "nested") {
      return this.#history.rawSession(nested.record.child.native);
    }
    throw new Error(`opencode: no record at ${locator} in session ${id.native}`);
  }

  /**
   * Coverage and reading use the same projection, including incomplete records and nested
   * sessions. A missing store or session is unavailable. An error reading it is a failed scan.
   */
  async coverage(id: SessionId, from?: Locator): Promise<Coverage> {
    try {
      const after = from === undefined ? undefined : decode(from);
      const loaded = this.#history.load(id.native);
      if (loaded === undefined) return unavailableCoverage(`opencode: no session ${id.native}`);
      for (const _ of itemsOf(this.#harness, loaded, after)) return NOT_SCANNED;
      return EMPTY;
    } catch (error) {
      if (error instanceof HistoryUnavailable) return unavailableCoverage(`opencode: ${messageOf(error)}`);
      return failedCoverage(`opencode: session ${id.native} could not be scanned: ${messageOf(error)}`);
    }
  }
}
