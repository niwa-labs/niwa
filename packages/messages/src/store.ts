/**
 * Indexed Drizzle ORM persistence for `@niwa-labs/messages`.
 *
 * Replaces O(N) `since(seq(0))` folds over `message.sent` and `message.received` with an indexed
 * `messages` SQLite table for O(1)/O(log N) ID issuance, short-ID lookup, and filtered listing.
 */

import { createHash } from "node:crypto";
import { and, asc, eq, gt, gte, inArray, lt, or, sql } from "drizzle-orm";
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
import type { Address, IssuedId, RecordId, StoredRecord } from "@niwa-labs/core";
import type { DrizzleDb, PluginDb, PluginMigration } from "@niwa-labs/plugin";

import { Message, MessageId } from "./envelope.ts";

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
];

type MessageRow = typeof messagesTable.$inferSelect;

function prefixUpperBound(prefix: string): string | undefined {
  const points = Array.from(prefix);
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const cp = points[i]!.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) return undefined;
    if (cp < 0x10ffff) {
      const next = cp === 0xd7ff ? 0xe000 : cp + 1;
      return points.slice(0, i).join("") + String.fromCodePoint(next);
    }
  }
  return undefined;
}

function candidateMessageIds(seed: RecordId): string[] {
  const hash = createHash("sha256").update(`message\0${seed}`).digest("hex");
  const out: string[] = [];
  for (let len = ID_HASH_MIN; len <= ID_HASH_MAX; len += 1) {
    out.push(`${ID_PREFIXES.message}-${hash.slice(0, len)}`);
  }
  return out;
}

function decodeRow(row: MessageRow): Message {
  return {
    id: MessageId.parse(row.id),
    from: JSON.parse(row.fromJson) as Address,
    to: JSON.parse(row.toJson) as Address,
    ...(row.task === null ? {} : { task: row.task as Message["task"] }),
    ...(row.replyToJson === null ? {} : { replyTo: JSON.parse(row.replyToJson) as Message["replyTo"] }),
    body: JSON.parse(row.bodyJson) as Message["body"],
  };
}

/** Indexed Drizzle-backed store for sent and received messages. */
export class MessageStore {
  constructor(private readonly db: PluginDb) {}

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
    if (exact !== undefined) return decodeRow(exact);

    const bare = text.replace(/^…/, "");
    const rows =
      bare.length === 0
        ? this.db.client.select().from(messagesTable).orderBy(asc(messagesTable.seq), asc(messagesTable.id)).all()
        : (() => {
            const upper = prefixUpperBound(bare);
            const prefixCond =
              upper !== undefined
                ? and(gte(messagesTable.id, bare), lt(messagesTable.id, upper))
                : sql`substr(${messagesTable.id}, 1, ${bare.length}) = ${bare}`;
            const suffixCond = sql`length(${messagesTable.id}) >= ${bare.length} AND substr(${messagesTable.id}, -${bare.length}) = ${bare}`;
            return this.db.client
              .select()
              .from(messagesTable)
              .where(or(prefixCond, suffixCond))
              .orderBy(asc(messagesTable.seq), asc(messagesTable.id))
              .all();
          })();
    const matched = resolveId(
      text,
      rows.map((row) => row.id),
      "message",
    );
    if (matched === undefined) throw new UnknownId(text, "message");
    const found = rows.find((row) => row.id === matched);
    if (found === undefined) throw new UnknownId(text, "message");
    return decodeRow(found);
  }

  /** List messages oldest first with optional indexed filters on task, to, from, and seq cursor. */
  list(filter: {
    readonly task?: string;
    readonly to?: Address;
    readonly from?: Address;
    readonly afterSeq?: number;
    readonly limit?: number;
  } = {}): Message[] {
    if (!this.db.open) return [];
    const clauses = [];
    if (filter.task !== undefined) clauses.push(eq(messagesTable.task, filter.task));
    if (filter.to !== undefined) clauses.push(eq(messagesTable.toJson, stableJson(filter.to)));
    if (filter.from !== undefined) clauses.push(eq(messagesTable.fromJson, stableJson(filter.from)));
    if (filter.afterSeq !== undefined) clauses.push(gt(messagesTable.seq, filter.afterSeq));
    const base = this.db.client.select().from(messagesTable);
    const filtered = (clauses.length === 0 ? base : base.where(and(...clauses))).orderBy(
      asc(messagesTable.seq),
      asc(messagesTable.id),
    );
    const rows = filter.limit !== undefined ? filtered.limit(filter.limit).all() : filtered.all();
    return rows.map(decodeRow);
  }

  /** Insert a message row (idempotent on duplicate id). */
  insert(
    client: DrizzleDb,
    direction: "sent" | "received",
    message: Message,
    record: Pick<StoredRecord, "id" | "seq">,
  ): void {
    client
      .insert(messagesTable)
      .values({
        id: message.id,
        seedRecordId: record.id,
        direction,
        seq: record.seq,
        fromJson: stableJson(message.from),
        toJson: stableJson(message.to),
        task: message.task ?? null,
        kind: message.body.type,
        replyToJson: message.replyTo === undefined ? null : JSON.stringify(message.replyTo),
        bodyJson: JSON.stringify(message.body),
      })
      .onConflictDoNothing({ target: messagesTable.id })
      .run();
  }
}
