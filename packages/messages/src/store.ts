/**
 * Indexed Drizzle ORM persistence for `@niwa-labs/messages`.
 *
 * Replaces O(N) `since(seq(0))` folds over `message.sent` and `message.received` with an indexed
 * `messages` SQLite table for O(1)/O(log N) ID issuance, short-ID lookup, and filtered listing.
 */

import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, lt, or } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import {
  ID_HASH_MAX,
  ID_HASH_MIN,
  ID_PREFIXES,
  UnknownId,
  issueId,
  resolveId,
  stableJson,
} from "@niwa-labs/core";
import type { Address, ArtifactRef, ArtifactStore, IssuedId, RecordId, StoredRecord } from "@niwa-labs/core";
import { shortIdCondition } from "@niwa-labs/plugin";
import type { DrizzleDb, PluginDb, PluginMigration } from "@niwa-labs/plugin";

import { Message, MessageId } from "./envelope.ts";
import type { MessageBodyType } from "./envelope.ts";
import { hydratedMessage, keptMessage } from "./offload.ts";

/** Drizzle table holding sent and received message envelopes. */
export const messagesTable = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    seedRecordId: text("seed_record_id").notNull(),
    direction: text("direction").notNull(),
    seq: integer("seq").notNull().default(0),
    fromJson: text("from_json").notNull(),
    toJson: text("to_json").notNull(),
    task: text("task"),
    kind: text("kind").notNull(),
    replyToJson: text("reply_to_json"),
    bodyJson: text("body_json").notNull(),
    bodyArtifactJson: text("body_artifact_json"),
  },
  (table) => [
    index("idx_messages_seq").on(table.seq, table.id),
    index("idx_messages_task_seq").on(table.task, table.seq),
    index("idx_messages_to_seq").on(table.toJson, table.seq),
    index("idx_messages_from_seq").on(table.fromJson, table.seq),
    index("idx_messages_seed_record_id").on(table.seedRecordId),
  ],
);

/** Additive migrations owned by `@niwa-labs/messages`. */
export const MESSAGES_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_messages_table",
    sql: `
CREATE TABLE IF NOT EXISTS messages (
  id             TEXT    PRIMARY KEY,
  seed_record_id TEXT    NOT NULL,
  direction      TEXT    NOT NULL,
  seq            INTEGER NOT NULL DEFAULT 0,
  from_json      TEXT    NOT NULL,
  to_json        TEXT    NOT NULL,
  task           TEXT,
  kind           TEXT    NOT NULL,
  reply_to_json  TEXT,
  body_json      TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_seq ON messages(seq, id);
CREATE INDEX IF NOT EXISTS idx_messages_task_seq ON messages(task, seq);
CREATE INDEX IF NOT EXISTS idx_messages_to_seq ON messages(to_json, seq);
CREATE INDEX IF NOT EXISTS idx_messages_from_seq ON messages(from_json, seq);
CREATE INDEX IF NOT EXISTS idx_messages_seed_record_id ON messages(seed_record_id);
`,
  },
  {
    version: 2,
    name: "add_messages_body_artifact",
    sql: `ALTER TABLE messages ADD COLUMN body_artifact_json TEXT;`,
  },
];

type MessageRow = typeof messagesTable.$inferSelect;

function candidateMessageIds(seed: RecordId): string[] {
  const hash = createHash("sha256").update(`message\0${seed}`).digest("hex");
  const out: string[] = [];
  for (let len = ID_HASH_MIN; len <= ID_HASH_MAX; len += 1) {
    out.push(`${ID_PREFIXES.message}-${hash.slice(0, len)}`);
  }
  return out;
}

function decodeRow(row: MessageRow, artifacts: ArtifactStore | undefined): Message {
  const stored: Message = {
    id: MessageId.parse(row.id),
    from: JSON.parse(row.fromJson) as Address,
    to: JSON.parse(row.toJson) as Address,
    ...(row.task === null ? {} : { task: row.task as Message["task"] }),
    ...(row.replyToJson === null ? {} : { replyTo: JSON.parse(row.replyToJson) as Message["replyTo"] }),
    body: JSON.parse(row.bodyJson) as Message["body"],
    ...(row.bodyArtifactJson === null
      ? {}
      : { bodyArtifact: JSON.parse(row.bodyArtifactJson) as ArtifactRef }),
  };
  return hydratedMessage(stored, artifacts);
}

/** Indexed Drizzle-backed store for sent and received messages. */
export class MessageStore {
  constructor(
    private readonly db: PluginDb,
    readonly artifacts?: ArtifactStore,
  ) {}

  /** Issue a deterministic `msg-...` id for a seed record using indexed lookups. */
  issueId(seed: RecordId): MessageId {
    if (!this.db.open) return issueId("message", seed, []);
    const client = this.db.client;
    const existing = client
      .select({ id: messagesTable.id })
      .from(messagesTable)
      .where(eq(messagesTable.seedRecordId, seed))
      .limit(1)
      .get();
    if (existing !== undefined) return MessageId.parse(existing.id);

    const candidates = candidateMessageIds(seed);
    const taken = client
      .select({ id: messagesTable.id, seed: messagesTable.seedRecordId })
      .from(messagesTable)
      .where(inArray(messagesTable.id, candidates))
      .all() as IssuedId[];
    return issueId("message", seed, taken);
  }

  /** Direct or short-ID lookup of one message; throws `UnknownId` or `AmbiguousId`. */
  get(text: string): Message {
    if (!this.db.open) throw new UnknownId(text, "message");
    const exact = this.db.client.select().from(messagesTable).where(eq(messagesTable.id, text)).get();
    if (exact !== undefined) return decodeRow(exact, this.artifacts);

    const cond = shortIdCondition(messagesTable.id, text);
    const base = this.db.client.select().from(messagesTable);
    const rows = (cond === undefined ? base : base.where(cond))
      .orderBy(asc(messagesTable.seq), asc(messagesTable.id))
      .all();
    const matched = resolveId(
      text,
      rows.map((row) => row.id),
      "message",
    );
    if (matched === undefined) throw new UnknownId(text, "message");
    const found = rows.find((row) => row.id === matched);
    if (found === undefined) throw new UnknownId(text, "message");
    return decodeRow(found, this.artifacts);
  }

  /** O(1) lookup by exact message id returning `{ seq, message }` without throwing. */
  findEntry(id: string): { readonly seq: number; readonly message: Message } | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client.select().from(messagesTable).where(eq(messagesTable.id, id)).get();
    return row === undefined ? undefined : { seq: row.seq, message: decodeRow(row, this.artifacts) };
  }

  /** Latest journal seq of any message sent from `from` to `to`, or `undefined`. */
  latestSeqBetween(from: Address, to: Address): number | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select({ seq: messagesTable.seq })
      .from(messagesTable)
      .where(and(eq(messagesTable.fromJson, stableJson(from)), eq(messagesTable.toJson, stableJson(to))))
      .orderBy(desc(messagesTable.seq))
      .limit(1)
      .get();
    return row?.seq;
  }

  /** Message ids sent from `from` to `to`, for targeted reply invalidation. */
  idsBetween(from: Address, to: Address, limit = 50): string[] {
    if (!this.db.open) return [];
    return this.db.client
      .select({ id: messagesTable.id })
      .from(messagesTable)
      .where(and(eq(messagesTable.fromJson, stableJson(from)), eq(messagesTable.toJson, stableJson(to))))
      .orderBy(desc(messagesTable.seq))
      .limit(limit)
      .all()
      .map((row) => row.id);
  }

  /** List messages oldest first with optional indexed filters on task, to, from, kind, and seq cursor. */
  list(filter: {
    readonly task?: string;
    readonly to?: Address;
    readonly from?: Address;
    readonly kind?: MessageBodyType;
    readonly afterSeq?: number;
    readonly limit?: number;
  } = {}): Message[] {
    return this.listEntries({ ...filter, order: "asc" }).map((entry) => entry.message);
  }

  /** List messages with their journal seq in either ascending or descending order with optional cursor tuple. */
  listEntries(filter: {
    readonly task?: string;
    readonly to?: Address;
    readonly from?: Address;
    readonly kind?: MessageBodyType;
    readonly afterSeq?: number;
    readonly beforeCursor?: readonly [number, string];
    readonly order?: "asc" | "desc";
    readonly limit?: number;
  } = {}): Array<{ readonly seq: number; readonly message: Message }> {
    if (!this.db.open) return [];
    const clauses = [];
    if (filter.task !== undefined) clauses.push(eq(messagesTable.task, filter.task));
    if (filter.to !== undefined) clauses.push(eq(messagesTable.toJson, stableJson(filter.to)));
    if (filter.from !== undefined) clauses.push(eq(messagesTable.fromJson, stableJson(filter.from)));
    if (filter.kind !== undefined) clauses.push(eq(messagesTable.kind, filter.kind));
    if (filter.afterSeq !== undefined) clauses.push(gt(messagesTable.seq, filter.afterSeq));
    if (filter.beforeCursor !== undefined) {
      const [cursorSeq, cursorId] = filter.beforeCursor;
      clauses.push(
        or(
          lt(messagesTable.seq, cursorSeq),
          and(eq(messagesTable.seq, cursorSeq), lt(messagesTable.id, cursorId)),
        )!,
      );
    }
    const base = this.db.client.select().from(messagesTable);
    const ordering =
      filter.order === "desc"
        ? [desc(messagesTable.seq), desc(messagesTable.id)]
        : [asc(messagesTable.seq), asc(messagesTable.id)];
    const filtered = (clauses.length === 0 ? base : base.where(and(...clauses))).orderBy(...ordering);
    const rows = filter.limit !== undefined ? filtered.limit(filter.limit).all() : filtered.all();
    return rows.map((row) => ({ seq: row.seq, message: decodeRow(row, this.artifacts) }));
  }

  /** Insert a message row (idempotent on duplicate id). */
  insert(
    client: DrizzleDb,
    direction: "sent" | "received",
    message: Message,
    record: Pick<StoredRecord, "id" | "seq">,
  ): void {
    const stored = keptMessage(message, this.artifacts);
    client
      .insert(messagesTable)
      .values({
        id: stored.id,
        seedRecordId: record.id,
        direction,
        seq: record.seq,
        fromJson: stableJson(stored.from),
        toJson: stableJson(stored.to),
        task: stored.task ?? null,
        kind: stored.body.type,
        replyToJson: stored.replyTo === undefined ? null : JSON.stringify(stored.replyTo),
        bodyJson: JSON.stringify(stored.body),
        bodyArtifactJson: stored.bodyArtifact === undefined ? null : JSON.stringify(stored.bodyArtifact),
      })
      .onConflictDoNothing({ target: messagesTable.id })
      .run();
  }
}
