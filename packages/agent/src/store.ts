/**
 * Indexed Drizzle ORM persistence for `@niwa-labs/agent`.
 *
 * Replaces O(N) `since(seq(0))` folds across agents, main sessions, inbox turns, attachments,
 * digest cursors, and session lifecycle markers with indexed SQLite tables.
 */

import { and, asc, desc, eq, gte, isNull, lt, or } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { CORE_TYPES, storedText } from "@niwa-labs/core";
import type { ArtifactRef, ArtifactStore, JournalReader } from "@niwa-labs/core";
import type { DrizzleDb, PluginDb, PluginMigration } from "@niwa-labs/plugin";
import {
  SessionMarked,
  SessionTurnStarted,
} from "@niwa-labs/sessions/records";
import type { DeliveryReceipt } from "@niwa-labs/sessions/records";

import {
  AgentAttached,
  AgentDefinition,
  AgentDigestAdvanced,
  AgentSessionStarted,
  AgentTurnDelivered,
  AgentTurnFailed,
  AgentTurnQueued,
  AgentTurnRouted,
} from "./records.ts";
import type { TurnAuthor, TurnSource } from "./records.ts";

/** Runtime-created agents (`agent.create`). */
export const agentsTable = sqliteTable("agents", {
  name: text("name").primaryKey(),
  definitionJson: text("definition_json").notNull(),
  createdSeq: integer("created_seq").notNull().default(0),
});

/** Main sessions started for agents (`agent.session.started`). */
export const agentSessionsTable = sqliteTable(
  "agent_sessions",
  {
    recordId: text("record_id").primaryKey(),
    seq: integer("seq").notNull().default(0),
    agent: text("agent").notNull(),
    session: text("session").notNull(),
    sessionId: text("session_id").notNull(),
    harness: text("harness").notNull(),
    role: text("role"),
    firstTurn: text("first_turn"),
    firstTurnReceiptJson: text("first_turn_receipt_json"),
    partsJson: text("parts_json").notNull(),
    originJson: text("origin_json").notNull(),
  },
  (table) => [
    index("idx_agent_sessions_agent_seq").on(table.agent, table.seq),
    index("idx_agent_sessions_session").on(table.session),
    index("idx_agent_sessions_agent_first_turn").on(table.agent, table.firstTurn),
  ],
);

/** Agent inbox turns and their routing/delivery/reply lifecycle. */
export const agentTurnsTable = sqliteTable(
  "agent_turns",
  {
    turn: text("turn").primaryKey(),
    agent: text("agent").notNull(),
    seq: integer("seq").notNull().default(0),
    kind: text("kind").notNull(),
    status: text("status").notNull(),
    authorJson: text("author_json").notNull(),
    replyToJson: text("reply_to_json"),
    text: text("text").notNull(),
    textArtifactJson: text("text_artifact_json"),
    sourceJson: text("source_json"),
    attachment: text("attachment"),
    more: integer("more"),
    routedSession: text("routed_session"),
    routedHeld: integer("routed_held"),
    deliveredSession: text("delivered_session"),
    deliveredReceiptJson: text("delivered_receipt_json"),
    failedStatus: text("failed_status"),
    failedReason: text("failed_reason"),
    repliedText: text("replied_text"),
  },
  (table) => [
    index("idx_agent_turns_agent_status_seq").on(table.agent, table.status, table.seq),
    index("idx_agent_turns_agent_kind_seq").on(table.agent, table.kind, table.seq),
    index("idx_agent_turns_attachment_seq").on(table.attachment, table.seq),
  ],
);

/** Attached native sessions, with interval bounds (`attached_seq`, `detached_seq`) for exact point-in-time queries. */
export const agentAttachmentsTable = sqliteTable(
  "agent_attachments",
  {
    id: text("id").primaryKey(),
    session: text("session").notNull(),
    agent: text("agent").notNull(),
    cwd: text("cwd").notNull(),
    fromLocator: text("from_locator"),
    upto: text("upto"),
    pending: integer("pending").notNull().default(0),
    attachedSeq: integer("attached_seq").notNull(),
    detachedSeq: integer("detached_seq"),
  },
  (table) => [
    index("idx_agent_attachments_session_detached").on(table.session, table.detachedSeq),
    index("idx_agent_attachments_agent_detached").on(table.agent, table.detachedSeq),
    index("idx_agent_attachments_session_seq").on(table.session, table.attachedSeq, table.detachedSeq),
  ],
);

/** Digest boundary advances written without queuing a fact (`agent.digest.advanced`). */
export const agentDigestAdvancesTable = sqliteTable(
  "agent_digest_advances",
  {
    operation: text("operation").primaryKey(),
    session: text("session").notNull(),
    attachment: text("attachment").notNull(),
    upto: text("upto"),
    more: integer("more").notNull(),
    seq: integer("seq").notNull().default(0),
  },
  (table) => [index("idx_agent_digest_advances_attachment_seq").on(table.attachment, table.seq)],
);

/** Latest session lifecycle markers and compaction summaries needed for routing and seeding. */
export const agentSessionStateTable = sqliteTable("agent_session_state", {
  session: text("session").primaryKey(),
  lastLifeType: text("last_life_type"),
  lastLifeAt: integer("last_life_at"),
  lastTurnType: text("last_turn_type"),
  lastTurnAt: integer("last_turn_at"),
  lastMark: text("last_mark"),
  compactionSummary: text("compaction_summary"),
});

/** Session principal marks mapped to their session ref. */
export const agentSessionMarksTable = sqliteTable("agent_session_marks", {
  mark: text("mark").primaryKey(),
  session: text("session").notNull(),
});

/** Additive migrations owned by `@niwa-labs/agent`. */
export const AGENT_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_agent_tables",
    sql: `
CREATE TABLE IF NOT EXISTS agents (
  name            TEXT    PRIMARY KEY,
  definition_json TEXT    NOT NULL,
  created_seq     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS agent_sessions (
  record_id               TEXT    PRIMARY KEY,
  seq                     INTEGER NOT NULL DEFAULT 0,
  agent                   TEXT    NOT NULL,
  session                 TEXT    NOT NULL,
  session_id              TEXT    NOT NULL,
  harness                 TEXT    NOT NULL,
  role                    TEXT,
  first_turn              TEXT,
  first_turn_receipt_json TEXT,
  parts_json              TEXT    NOT NULL,
  origin_json             TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_sessions_agent_seq ON agent_sessions(agent, seq);
CREATE INDEX IF NOT EXISTS idx_agent_sessions_session ON agent_sessions(session);
CREATE INDEX IF NOT EXISTS idx_agent_sessions_agent_first_turn ON agent_sessions(agent, first_turn);

CREATE TABLE IF NOT EXISTS agent_turns (
  turn                   TEXT    PRIMARY KEY,
  agent                  TEXT    NOT NULL,
  seq                    INTEGER NOT NULL DEFAULT 0,
  kind                   TEXT    NOT NULL,
  status                 TEXT    NOT NULL,
  author_json            TEXT    NOT NULL,
  reply_to_json          TEXT,
  text                   TEXT    NOT NULL,
  source_json            TEXT,
  attachment             TEXT,
  more                   INTEGER,
  routed_session         TEXT,
  routed_held            INTEGER,
  delivered_session      TEXT,
  delivered_receipt_json TEXT,
  failed_status          TEXT,
  failed_reason          TEXT,
  replied_text           TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_turns_agent_status_seq ON agent_turns(agent, status, seq);
CREATE INDEX IF NOT EXISTS idx_agent_turns_agent_kind_seq ON agent_turns(agent, kind, seq);
CREATE INDEX IF NOT EXISTS idx_agent_turns_attachment_seq ON agent_turns(attachment, seq);

CREATE TABLE IF NOT EXISTS agent_attachments (
  id           TEXT    PRIMARY KEY,
  session      TEXT    NOT NULL,
  agent        TEXT    NOT NULL,
  cwd          TEXT    NOT NULL,
  from_locator TEXT,
  upto         TEXT,
  pending      INTEGER NOT NULL DEFAULT 0,
  attached_seq INTEGER NOT NULL,
  detached_seq INTEGER
);
CREATE INDEX IF NOT EXISTS idx_agent_attachments_session_detached ON agent_attachments(session, detached_seq);
CREATE INDEX IF NOT EXISTS idx_agent_attachments_agent_detached ON agent_attachments(agent, detached_seq);
CREATE INDEX IF NOT EXISTS idx_agent_attachments_session_seq ON agent_attachments(session, attached_seq, detached_seq);

CREATE TABLE IF NOT EXISTS agent_digest_advances (
  operation  TEXT    PRIMARY KEY,
  session    TEXT    NOT NULL,
  attachment TEXT    NOT NULL,
  upto       TEXT,
  more       INTEGER NOT NULL,
  seq        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_agent_digest_advances_attachment_seq ON agent_digest_advances(attachment, seq);

CREATE TABLE IF NOT EXISTS agent_session_state (
  session            TEXT    PRIMARY KEY,
  last_life_type     TEXT,
  last_life_at       INTEGER,
  last_turn_type     TEXT,
  last_turn_at       INTEGER,
  last_mark          TEXT,
  compaction_summary TEXT
);

CREATE TABLE IF NOT EXISTS agent_session_marks (
  mark    TEXT PRIMARY KEY,
  session TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    name: "add_agent_turn_text_artifact",
    sql: `ALTER TABLE agent_turns ADD COLUMN text_artifact_json TEXT;`,
  },
];

type TurnRow = typeof agentTurnsTable.$inferSelect;
type SessionRow = typeof agentSessionsTable.$inferSelect;
type AttachmentRow = typeof agentAttachmentsTable.$inferSelect;

export interface StoredTurn {
  readonly agent: string;
  readonly turn: string;
  readonly kind: "message" | "fact";
  readonly status: "queued" | "delivered" | "failed";
  readonly author: TurnAuthor;
  readonly replyTo?: ReturnType<typeof AgentTurnQueued.schema.parse>["replyTo"];
  readonly text: string;
  readonly source?: TurnSource;
  readonly attachment?: string;
  readonly more?: boolean;
  readonly routedSession?: string;
  readonly routedHeld?: boolean;
  readonly deliveredSession?: string;
  readonly failedStatus?: "unsent" | "possibly-sent";
  readonly failedReason?: string;
  readonly repliedText?: string;
}

export interface StoredAgentSession {
  readonly agent: string;
  readonly session: string;
  readonly id: string;
  readonly harness: string;
  readonly role?: string;
  readonly firstTurn?: { readonly turn: string; readonly receipt?: DeliveryReceipt };
}

export interface StoredAttachment {
  readonly id: string;
  readonly session: string;
  readonly agent: string;
  readonly cwd: string;
  readonly from?: string;
  readonly upto?: string;
  readonly pending: boolean;
}

function decodeTurn(row: TurnRow, artifacts: ArtifactStore | undefined): StoredTurn {
  const textArtifact = row.textArtifactJson === null ? undefined : (JSON.parse(row.textArtifactJson) as ArtifactRef);
  return {
    agent: row.agent,
    turn: row.turn,
    kind: row.kind as "message" | "fact",
    status: row.status as "queued" | "delivered" | "failed",
    author: JSON.parse(row.authorJson) as TurnAuthor,
    ...(row.replyToJson === null ? {} : { replyTo: JSON.parse(row.replyToJson) as StoredTurn["replyTo"] }),
    text: storedText(row.text, textArtifact, artifacts),
    ...(row.sourceJson === null ? {} : { source: JSON.parse(row.sourceJson) as TurnSource }),
    ...(row.attachment === null ? {} : { attachment: row.attachment }),
    ...(row.more === null ? {} : { more: row.more !== 0 }),
    ...(row.routedSession === null ? {} : { routedSession: row.routedSession }),
    ...(row.routedHeld === null ? {} : { routedHeld: row.routedHeld !== 0 }),
    ...(row.deliveredSession === null ? {} : { deliveredSession: row.deliveredSession }),
    ...(row.failedStatus === null ? {} : { failedStatus: row.failedStatus as "unsent" | "possibly-sent" }),
    ...(row.failedReason === null ? {} : { failedReason: row.failedReason }),
    ...(row.repliedText === null ? {} : { repliedText: row.repliedText }),
  };
}

function decodeSession(row: SessionRow): StoredAgentSession {
  return {
    agent: row.agent,
    session: row.session,
    id: row.sessionId,
    harness: row.harness,
    ...(row.role === null ? {} : { role: row.role }),
    ...(row.firstTurn === null
      ? {}
      : {
          firstTurn: {
            turn: row.firstTurn,
            ...(row.firstTurnReceiptJson === null
              ? {}
              : { receipt: JSON.parse(row.firstTurnReceiptJson) as DeliveryReceipt }),
          },
        }),
  };
}

function decodeAttachment(row: AttachmentRow): StoredAttachment {
  return {
    id: row.id,
    session: row.session,
    agent: row.agent,
    cwd: row.cwd,
    ...(row.fromLocator === null ? {} : { from: row.fromLocator }),
    ...(row.upto === null ? {} : { upto: row.upto }),
    pending: row.pending !== 0,
  };
}

/** Indexed Drizzle-backed store for `@niwa-labs/agent`. */
export class AgentStore {
  constructor(
    private readonly db: PluginDb,
    readonly artifacts?: ArtifactStore,
  ) {}

  /** All runtime-created agents in creation order. */
  runtimeAgents(): Array<{ readonly name: string; readonly definition: AgentDefinition }> {
    if (!this.db.open) return [];
    return this.db.client
      .select()
      .from(agentsTable)
      .orderBy(asc(agentsTable.createdSeq), asc(agentsTable.name))
      .all()
      .map((row) => ({
        name: row.name,
        definition: AgentDefinition.parse(JSON.parse(row.definitionJson)),
      }));
  }

  /** Latest main session for an agent, or undefined. */
  mainOf(agent: string): StoredAgentSession | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select()
      .from(agentSessionsTable)
      .where(eq(agentSessionsTable.agent, agent))
      .orderBy(desc(agentSessionsTable.seq))
      .limit(1)
      .get();
    return row === undefined ? undefined : decodeSession(row);
  }

  /** All main session refs ever started for an agent. */
  mainSessionRefs(agent: string): string[] {
    if (!this.db.open) return [];
    return this.db.client
      .select({ session: agentSessionsTable.session })
      .from(agentSessionsTable)
      .where(eq(agentSessionsTable.agent, agent))
      .orderBy(asc(agentSessionsTable.seq))
      .all()
      .map((row) => row.session);
  }

  /** Find a main session started for a specific first turn. */
  sessionForFirstTurn(agent: string, turn: string): StoredAgentSession | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select()
      .from(agentSessionsTable)
      .where(and(eq(agentSessionsTable.agent, agent), eq(agentSessionsTable.firstTurn, turn)))
      .orderBy(asc(agentSessionsTable.seq))
      .limit(1)
      .get();
    return row === undefined ? undefined : decodeSession(row);
  }

  /** O(1) lookup of the agent owning a given main session ref. */
  agentOfSession(session: string): string | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select({ agent: agentSessionsTable.agent })
      .from(agentSessionsTable)
      .where(eq(agentSessionsTable.session, session))
      .orderBy(asc(agentSessionsTable.seq))
      .limit(1)
      .get();
    return row?.agent;
  }

  /** Queued (unsettled) turns for an agent, oldest first. */
  waitingOf(agent: string): StoredTurn[] {
    if (!this.db.open) return [];
    return this.db.client
      .select()
      .from(agentTurnsTable)
      .where(and(eq(agentTurnsTable.agent, agent), eq(agentTurnsTable.status, "queued")))
      .orderBy(asc(agentTurnsTable.seq))
      .all()
      .map((row) => decodeTurn(row, this.artifacts));
  }

  /** Failed turns for an agent, newest first. */
  failedOf(agent: string): StoredTurn[] {
    if (!this.db.open) return [];
    return this.db.client
      .select()
      .from(agentTurnsTable)
      .where(and(eq(agentTurnsTable.agent, agent), eq(agentTurnsTable.status, "failed")))
      .orderBy(desc(agentTurnsTable.seq))
      .all()
      .map((row) => decodeTurn(row, this.artifacts));
  }

  /** Whether a specific turn is still waiting (status = 'queued') for an agent. */
  isWaiting(agent: string, turn: string): boolean {
    if (!this.db.open) return false;
    const row = this.db.client
      .select({ turn: agentTurnsTable.turn })
      .from(agentTurnsTable)
      .where(and(eq(agentTurnsTable.turn, turn), eq(agentTurnsTable.agent, agent), eq(agentTurnsTable.status, "queued")))
      .get();
    return row !== undefined;
  }

  /** Latest `limit` facts queued for an agent, oldest-to-newest among those latest. */
  latestFacts(agent: string, limit: number): StoredTurn[] {
    if (!this.db.open) return [];
    return this.db.client
      .select()
      .from(agentTurnsTable)
      .where(and(eq(agentTurnsTable.agent, agent), eq(agentTurnsTable.kind, "fact")))
      .orderBy(desc(agentTurnsTable.seq))
      .limit(limit)
      .all()
      .reverse()
      .map((row) => decodeTurn(row, this.artifacts));
  }

  /** Direct O(1) lookup of a turn by id. */
  turnById(turn: string): StoredTurn | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client.select().from(agentTurnsTable).where(eq(agentTurnsTable.turn, turn)).get();
    return row === undefined ? undefined : decodeTurn(row, this.artifacts);
  }

  /** Direct O(1) lookup of a recorded digest advance by operation id. */
  digestAdvance(operation: string): { readonly more: boolean; readonly upto?: string } | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select()
      .from(agentDigestAdvancesTable)
      .where(eq(agentDigestAdvancesTable.operation, operation))
      .get();
    if (row === undefined) return undefined;
    return { more: row.more !== 0, ...(row.upto === null ? {} : { upto: row.upto }) };
  }

  /** Current active attachment for a session, or undefined. */
  currentAttachment(session: string): StoredAttachment | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select()
      .from(agentAttachmentsTable)
      .where(and(eq(agentAttachmentsTable.session, session), isNull(agentAttachmentsTable.detachedSeq)))
      .orderBy(desc(agentAttachmentsTable.attachedSeq))
      .limit(1)
      .get();
    return row === undefined ? undefined : decodeAttachment(row);
  }

  /** All currently active attachments for one agent. */
  activeAttachmentsForAgent(agent: string): StoredAttachment[] {
    if (!this.db.open) return [];
    return this.db.client
      .select()
      .from(agentAttachmentsTable)
      .where(and(eq(agentAttachmentsTable.agent, agent), isNull(agentAttachmentsTable.detachedSeq)))
      .orderBy(asc(agentAttachmentsTable.attachedSeq))
      .all()
      .map(decodeAttachment);
  }

  /** Attachment active at `before` seq (or current if omitted) for a single session. */
  attachmentAt(session: string, before?: number): StoredAttachment | undefined {
    if (!this.db.open) return undefined;
    if (before === undefined) return this.currentAttachment(session);
    const row = this.db.client
      .select()
      .from(agentAttachmentsTable)
      .where(
        and(
          eq(agentAttachmentsTable.session, session),
          lt(agentAttachmentsTable.attachedSeq, before),
          or(isNull(agentAttachmentsTable.detachedSeq), gte(agentAttachmentsTable.detachedSeq, before)),
        ),
      )
      .orderBy(desc(agentAttachmentsTable.attachedSeq))
      .limit(1)
      .get();
    return row === undefined ? undefined : decodeAttachment(row);
  }

  /** All attachments active at `before` seq (used by `agent.attach` to signal prior siblings). */
  attachmentsAt(before: number): Map<string, StoredAttachment> {
    if (!this.db.open) return new Map();
    const rows = this.db.client
      .select()
      .from(agentAttachmentsTable)
      .where(
        and(
          lt(agentAttachmentsTable.attachedSeq, before),
          or(isNull(agentAttachmentsTable.detachedSeq), gte(agentAttachmentsTable.detachedSeq, before)),
        ),
      )
      .orderBy(asc(agentAttachmentsTable.attachedSeq))
      .all();
    const map = new Map<string, StoredAttachment>();
    for (const row of rows) map.set(row.session, decodeAttachment(row));
    return map;
  }

  /** Whether the host currently holds `session`'s process (marked since `servedAt` and not detached/ended). */
  heldNow(session: string, servedAt: number): boolean {
    if (!this.db.open) return false;
    const row = this.db.client
      .select({ type: agentSessionStateTable.lastLifeType, at: agentSessionStateTable.lastLifeAt })
      .from(agentSessionStateTable)
      .where(eq(agentSessionStateTable.session, session))
      .get();
    return row?.type === SessionMarked.name && row.at !== null && row.at >= servedAt;
  }

  /** Whether `session` is currently inside a running turn (since `servedAt`). */
  inTurn(session: string, servedAt: number): boolean {
    if (!this.db.open) return false;
    const row = this.db.client
      .select({ type: agentSessionStateTable.lastTurnType, at: agentSessionStateTable.lastTurnAt })
      .from(agentSessionStateTable)
      .where(eq(agentSessionStateTable.session, session))
      .get();
    return row?.type === SessionTurnStarted.name && row.at !== null && row.at >= servedAt;
  }

  /** Latest non-empty compaction summary for `session`, if any. */
  compactionSummary(session: string): string | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select({ summary: agentSessionStateTable.compactionSummary })
      .from(agentSessionStateTable)
      .where(eq(agentSessionStateTable.session, session))
      .get();
    return row?.summary ?? undefined;
  }

  /** O(1) lookup of the session ref bound to a session principal mark. */
  sessionByMark(mark: string): string | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select({ session: agentSessionMarksTable.session })
      .from(agentSessionMarksTable)
      .where(eq(agentSessionMarksTable.mark, mark))
      .get();
    return row?.session ?? undefined;
  }

  /** Latest grant rules of a session (via its latest mark, read bounded from the journal tail). */
  grantOf(session: string, journal?: JournalReader): string[] | undefined {
    if (!this.db.open || journal === undefined) return undefined;
    const state = this.db.client
      .select({ mark: agentSessionStateTable.lastMark })
      .from(agentSessionStateTable)
      .where(eq(agentSessionStateTable.session, session))
      .get();
    if (state?.mark === null || state?.mark === undefined) return undefined;
    const record = journal.tail(
      {
        types: [CORE_TYPES.accessGranted],
        filter: { "principal.kind": "session", "principal.id": state.mark },
      },
      1,
    )[0];
    if (record === undefined) return undefined;
    const data = record.data as { rules?: unknown };
    if (!Array.isArray(data.rules)) return undefined;
    return data.rules.map((rule) => (typeof rule === "string" ? rule : JSON.stringify(rule)));
  }

  /** Direct write helpers for atomic action transactions. */
  recordCreated(client: DrizzleDb, agent: string, definition: AgentDefinition, seq: number): void {
    client
      .insert(agentsTable)
      .values({ name: agent, definitionJson: JSON.stringify(definition), createdSeq: seq })
      .onConflictDoNothing({ target: agentsTable.name })
      .run();
  }

  recordTurnQueued(client: DrizzleDb, d: ReturnType<typeof AgentTurnQueued.schema.parse>, seq: number): void {
    client
      .insert(agentTurnsTable)
      .values({
        turn: d.turn,
        agent: d.agent,
        seq,
        kind: d.kind,
        status: "queued",
        authorJson: JSON.stringify(d.author),
        replyToJson: d.replyTo === undefined ? null : JSON.stringify(d.replyTo),
        text: d.text,
        textArtifactJson: d.textArtifact === undefined ? null : JSON.stringify(d.textArtifact),
        sourceJson: d.source === undefined ? null : JSON.stringify(d.source),
        attachment: d.attachment ?? null,
        more: d.more === undefined ? null : d.more ? 1 : 0,
        routedSession: null,
        routedHeld: null,
        deliveredSession: null,
        deliveredReceiptJson: null,
        failedStatus: null,
        failedReason: null,
        repliedText: null,
      })
      .onConflictDoNothing({ target: agentTurnsTable.turn })
      .run();
    if (d.attachment !== undefined) {
      const upto = d.source?.kind === "session-digest" ? d.source.upto : null;
      client
        .update(agentAttachmentsTable)
        .set({ pending: 0, upto })
        .where(eq(agentAttachmentsTable.id, d.attachment))
        .run();
    }
  }

  recordReplied(client: DrizzleDb, turn: string, text: string): void {
    client.update(agentTurnsTable).set({ repliedText: text }).where(eq(agentTurnsTable.turn, turn)).run();
  }

  recordAttached(client: DrizzleDb, d: ReturnType<typeof AgentAttached.schema.parse>, id: string, seq: number): void {
    const existing = client
      .select({ id: agentAttachmentsTable.id })
      .from(agentAttachmentsTable)
      .where(eq(agentAttachmentsTable.id, id))
      .get();
    if (existing !== undefined) return;
    client
      .update(agentAttachmentsTable)
      .set({ detachedSeq: seq })
      .where(
        and(
          eq(agentAttachmentsTable.session, d.session),
          isNull(agentAttachmentsTable.detachedSeq),
          lt(agentAttachmentsTable.attachedSeq, seq),
        ),
      )
      .run();
    client
      .insert(agentAttachmentsTable)
      .values({
        id,
        session: d.session,
        agent: d.agent,
        cwd: d.cwd,
        fromLocator: d.from ?? null,
        upto: d.from ?? null,
        pending: d.pending === true ? 1 : 0,
        attachedSeq: seq,
        detachedSeq: null,
      })
      .onConflictDoNothing({ target: agentAttachmentsTable.id })
      .run();
  }

  recordDetached(client: DrizzleDb, session: string, seq: number): void {
    client
      .update(agentAttachmentsTable)
      .set({ detachedSeq: seq })
      .where(
        and(
          eq(agentAttachmentsTable.session, session),
          isNull(agentAttachmentsTable.detachedSeq),
          lt(agentAttachmentsTable.attachedSeq, seq),
        ),
      )
      .run();
  }

  recordDigestAdvanced(client: DrizzleDb, d: ReturnType<typeof AgentDigestAdvanced.schema.parse>, seq: number): void {
    client
      .insert(agentDigestAdvancesTable)
      .values({
        operation: d.operation,
        session: d.session,
        attachment: d.attachment,
        upto: d.upto ?? null,
        more: d.more ? 1 : 0,
        seq,
      })
      .onConflictDoNothing({ target: agentDigestAdvancesTable.operation })
      .run();
    client
      .update(agentAttachmentsTable)
      .set({ pending: 0, upto: d.upto ?? null })
      .where(eq(agentAttachmentsTable.id, d.attachment))
      .run();
  }

  recordSessionStarted(
    client: DrizzleDb,
    d: ReturnType<typeof AgentSessionStarted.schema.parse>,
    recordId: string,
    seq: number,
  ): void {
    client
      .insert(agentSessionsTable)
      .values({
        recordId,
        seq,
        agent: d.agent,
        session: d.session,
        sessionId: d.id,
        harness: d.harness,
        role: d.role ?? null,
        firstTurn: d.firstTurn?.turn ?? null,
        firstTurnReceiptJson: d.firstTurn?.receipt === undefined ? null : JSON.stringify(d.firstTurn.receipt),
        partsJson: JSON.stringify(d.parts),
        originJson: JSON.stringify(d.origin),
      })
      .onConflictDoNothing({ target: agentSessionsTable.recordId })
      .run();
  }

  recordTurnRouted(client: DrizzleDb, d: ReturnType<typeof AgentTurnRouted.schema.parse>): void {
    client
      .update(agentTurnsTable)
      .set({
        routedSession: d.session ?? null,
        routedHeld: d.held ? 1 : 0,
      })
      .where(eq(agentTurnsTable.turn, d.turn))
      .run();
  }

  recordTurnDelivered(client: DrizzleDb, d: ReturnType<typeof AgentTurnDelivered.schema.parse>): void {
    client
      .update(agentTurnsTable)
      .set({
        status: "delivered",
        deliveredSession: d.session,
        deliveredReceiptJson: JSON.stringify(d.receipt),
      })
      .where(eq(agentTurnsTable.turn, d.turn))
      .run();
  }

  recordTurnFailed(client: DrizzleDb, d: ReturnType<typeof AgentTurnFailed.schema.parse>): void {
    client
      .update(agentTurnsTable)
      .set({
        status: "failed",
        failedStatus: d.status,
        failedReason: d.reason,
      })
      .where(eq(agentTurnsTable.turn, d.turn))
      .run();
  }

  recordSessionMarked(client: DrizzleDb, session: string, mark: string | null, at: number): void {
    client
      .insert(agentSessionStateTable)
      .values({
        session,
        lastLifeType: SessionMarked.name,
        lastLifeAt: at,
        lastTurnType: SessionMarked.name,
        lastTurnAt: at,
        lastMark: mark,
        compactionSummary: null,
      })
      .onConflictDoUpdate({
        target: agentSessionStateTable.session,
        set: {
          lastLifeType: SessionMarked.name,
          lastLifeAt: at,
          lastTurnType: SessionMarked.name,
          lastTurnAt: at,
          ...(mark === null ? {} : { lastMark: mark }),
        },
      })
      .run();
    if (mark !== null) {
      client
        .insert(agentSessionMarksTable)
        .values({ mark, session })
        .onConflictDoUpdate({
          target: agentSessionMarksTable.mark,
          set: { session },
        })
        .run();
    }
  }

  recordSessionLifeEnded(client: DrizzleDb, session: string, type: string, at: number): void {
    client
      .insert(agentSessionStateTable)
      .values({
        session,
        lastLifeType: type,
        lastLifeAt: at,
        lastTurnType: type,
        lastTurnAt: at,
        lastMark: null,
        compactionSummary: null,
      })
      .onConflictDoUpdate({
        target: agentSessionStateTable.session,
        set: {
          lastLifeType: type,
          lastLifeAt: at,
          lastTurnType: type,
          lastTurnAt: at,
        },
      })
      .run();
  }

  recordSessionTurn(client: DrizzleDb, session: string, type: string, at: number): void {
    client
      .insert(agentSessionStateTable)
      .values({
        session,
        lastLifeType: null,
        lastLifeAt: null,
        lastTurnType: type,
        lastTurnAt: at,
        lastMark: null,
        compactionSummary: null,
      })
      .onConflictDoUpdate({
        target: agentSessionStateTable.session,
        set: {
          lastTurnType: type,
          lastTurnAt: at,
        },
      })
      .run();
  }

  recordSessionCompacted(client: DrizzleDb, session: string, summary: string): void {
    client
      .insert(agentSessionStateTable)
      .values({
        session,
        lastLifeType: null,
        lastLifeAt: null,
        lastTurnType: null,
        lastTurnAt: null,
        lastMark: null,
        compactionSummary: summary,
      })
      .onConflictDoUpdate({
        target: agentSessionStateTable.session,
        set: { compactionSummary: summary },
      })
      .run();
  }
}
