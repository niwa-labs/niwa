/**
 * Indexed Drizzle ORM persistence for `@niwa-labs/telegram`.
 *
 * Replaces the O(N) `since(seq(0))` startup offset scan and `Posted` journal scans with indexed
 * SQLite tables (`telegram_offsets` and `telegram_posted_requests`).
 */

import { and, eq } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

import type { DrizzleDb, PluginDb, PluginMigration } from "@niwa-labs/plugin";
import { RequestId } from "@niwa-labs/requests/records";

import { chatSchema, messageSchema } from "./bot.ts";
import type { ChatId, MessageId } from "./bot.ts";

/** Drizzle table persisting each bot's polling epoch, next update offset, and last activity time. */
export const telegramOffsetsTable = sqliteTable("telegram_offsets", {
  bot: text("bot").primaryKey(),
  epoch: integer("epoch").notNull(),
  offset: integer("offset").notNull(),
  lastActivity: integer("last_activity").notNull(),
});

/** Drizzle table mapping posted Telegram messages to the requests they represent. */
export const telegramPostedRequestsTable = sqliteTable(
  "telegram_posted_requests",
  {
    bot: text("bot").notNull(),
    chat: integer("chat").notNull(),
    message: integer("message").notNull(),
    request: text("request").notNull(),
    question: text("question").notNull(),
    kind: text("kind").notNull(),
    allowOther: integer("allow_other").notNull(),
    choicesJson: text("choices_json").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.bot, table.chat, table.message] }),
    index("idx_telegram_posted_request_bot_chat").on(table.request, table.bot, table.chat),
  ],
);

/** Drizzle table mapping owner retry requests to undelivered Telegram messages. */
export const telegramPendingDeliveriesTable = sqliteTable("telegram_pending_deliveries", {
  requestId: text("request_id").primaryKey(),
  bot: text("bot").notNull(),
  chat: integer("chat").notNull(),
  message: integer("message").notNull(),
  text: text("text").notNull(),
});

/** Drizzle table recording incoming Telegram records whose agent delivery has already been attempted. */
export const telegramAttemptedDeliveriesTable = sqliteTable("telegram_attempted_deliveries", {
  recordId: text("record_id").primaryKey(),
});

/** Additive migrations owned by `@niwa-labs/telegram`. */
export const TELEGRAM_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_telegram_tables",
    sql: `
CREATE TABLE IF NOT EXISTS telegram_offsets (
  bot           TEXT    PRIMARY KEY,
  epoch         INTEGER NOT NULL,
  offset        INTEGER NOT NULL,
  last_activity INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS telegram_posted_requests (
  bot          TEXT    NOT NULL,
  chat         INTEGER NOT NULL,
  message      INTEGER NOT NULL,
  request      TEXT    NOT NULL,
  question     TEXT    NOT NULL,
  kind         TEXT    NOT NULL,
  allow_other  INTEGER NOT NULL,
  choices_json TEXT    NOT NULL,
  PRIMARY KEY (bot, chat, message)
);
CREATE INDEX IF NOT EXISTS idx_telegram_posted_request_bot_chat ON telegram_posted_requests(request, bot, chat);
`,
  },
  {
    version: 2,
    name: "create_telegram_pending_deliveries",
    sql: `
CREATE TABLE IF NOT EXISTS telegram_pending_deliveries (
  request_id TEXT    PRIMARY KEY,
  bot        TEXT    NOT NULL,
  chat       INTEGER NOT NULL,
  message    INTEGER NOT NULL,
  text       TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS telegram_attempted_deliveries (
  record_id  TEXT    PRIMARY KEY
);
`,
  },
];

export interface SavedOffset {
  readonly epoch: number;
  readonly offset: number;
  readonly lastActivity: number;
}

export interface PostedRequestRow {
  readonly bot: string;
  readonly request: RequestId;
  readonly chat: ChatId;
  readonly message: MessageId;
  readonly question: string;
  readonly kind: "choice" | "multi" | "confirm" | "text" | "form" | "permission";
  readonly allowOther: boolean;
  readonly choices: string[];
}

/** Indexed Drizzle-backed store for Telegram polling offsets and posted request messages. */
export class TelegramStore {
  constructor(private readonly db: PluginDb) {}

  /** O(1) lookup of the bot's saved offset and epoch. */
  offsetOf(bot: string): SavedOffset | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select()
      .from(telegramOffsetsTable)
      .where(eq(telegramOffsetsTable.bot, bot))
      .get();
    if (row === undefined) return undefined;
    return { epoch: row.epoch, offset: row.offset, lastActivity: row.lastActivity };
  }

  /** Advance and persist a bot's offset atomically inside the caller's transaction. */
  saveOffset(client: DrizzleDb, bot: string, epoch: number, nextOffset: number, activityAt: number): void {
    const existing = client
      .select()
      .from(telegramOffsetsTable)
      .where(eq(telegramOffsetsTable.bot, bot))
      .get();
    if (existing === undefined) {
      client
        .insert(telegramOffsetsTable)
        .values({ bot, epoch, offset: nextOffset, lastActivity: activityAt })
        .run();
      return;
    }
    if (existing.epoch === epoch) {
      client
        .update(telegramOffsetsTable)
        .set({
          offset: Math.max(existing.offset, nextOffset),
          lastActivity: Math.max(existing.lastActivity, activityAt),
        })
        .where(eq(telegramOffsetsTable.bot, bot))
        .run();
      return;
    }
    client
      .update(telegramOffsetsTable)
      .set({ epoch, offset: nextOffset, lastActivity: activityAt })
      .where(eq(telegramOffsetsTable.bot, bot))
      .run();
  }

  /** Whether a request has already been posted to `(bot, chat)`. */
  postedTo(request: string, bot: string, chat: ChatId): boolean {
    if (!this.db.open) return false;
    const row = this.db.client
      .select({ message: telegramPostedRequestsTable.message })
      .from(telegramPostedRequestsTable)
      .where(
        and(
          eq(telegramPostedRequestsTable.request, request),
          eq(telegramPostedRequestsTable.bot, bot),
          eq(telegramPostedRequestsTable.chat, chat),
        ),
      )
      .limit(1)
      .get();
    return row !== undefined;
  }

  /** O(1) lookup of the posted request shown by `(bot, chat, message)`. */
  postedFor(bot: string, chat: ChatId, message: MessageId): PostedRequestRow | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select()
      .from(telegramPostedRequestsTable)
      .where(
        and(
          eq(telegramPostedRequestsTable.bot, bot),
          eq(telegramPostedRequestsTable.chat, chat),
          eq(telegramPostedRequestsTable.message, message),
        ),
      )
      .get();
    if (row === undefined) return undefined;
    return {
      bot: row.bot,
      request: RequestId.parse(row.request),
      chat: chatSchema.parse(row.chat),
      message: messageSchema.parse(row.message),
      question: row.question,
      kind: row.kind as PostedRequestRow["kind"],
      allowOther: row.allowOther !== 0,
      choices: JSON.parse(row.choicesJson) as string[],
    };
  }

  /** Upsert one posted request message row. */
  recordPosted(client: DrizzleDb, data: PostedRequestRow): void {
    client
      .insert(telegramPostedRequestsTable)
      .values({
        bot: data.bot,
        chat: data.chat,
        message: data.message,
        request: data.request,
        question: data.question,
        kind: data.kind,
        allowOther: data.allowOther ? 1 : 0,
        choicesJson: JSON.stringify(data.choices),
      })
      .onConflictDoUpdate({
        target: [telegramPostedRequestsTable.bot, telegramPostedRequestsTable.chat, telegramPostedRequestsTable.message],
        set: {
          request: data.request,
          question: data.question,
          kind: data.kind,
          allowOther: data.allowOther ? 1 : 0,
          choicesJson: JSON.stringify(data.choices),
        },
      })
      .run();
  }

  /** Record a pending owner retry request for an undelivered Telegram message. */
  savePendingDelivery(
    client: DrizzleDb,
    row: { readonly requestId: string; readonly bot: string; readonly chat: ChatId; readonly message: MessageId; readonly text: string },
  ): void {
    client
      .insert(telegramPendingDeliveriesTable)
      .values({
        requestId: row.requestId,
        bot: row.bot,
        chat: row.chat,
        message: row.message,
        text: row.text,
      })
      .onConflictDoNothing()
      .run();
  }

  /** Read a pending delivery row for a retry request without deleting it. */
  getPendingDelivery(
    requestId: string,
  ): { readonly bot: string; readonly chat: ChatId; readonly message: MessageId; readonly text: string } | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select()
      .from(telegramPendingDeliveriesTable)
      .where(eq(telegramPendingDeliveriesTable.requestId, requestId))
      .get();
    if (row === undefined) return undefined;
    return {
      bot: row.bot,
      chat: chatSchema.parse(row.chat),
      message: messageSchema.parse(row.message),
      text: row.text,
    };
  }

  /** Delete a pending delivery row after retry resolution completes. */
  deletePendingDelivery(requestId: string): void {
    if (!this.db.open) return;
    this.db.client
      .delete(telegramPendingDeliveriesTable)
      .where(eq(telegramPendingDeliveriesTable.requestId, requestId))
      .run();
  }

  /** Atomically claim the single delivery attempt for a received Telegram record; returns false if already attempted. */
  claimDeliveryAttempt(recordId: string): boolean {
    if (!this.db.open) return false;
    const inserted = this.db.client
      .insert(telegramAttemptedDeliveriesTable)
      .values({ recordId })
      .onConflictDoNothing()
      .returning({ recordId: telegramAttemptedDeliveriesTable.recordId })
      .all();
    return inserted.length > 0;
  }
}
