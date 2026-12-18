/**
 * Indexed Drizzle ORM persistence for `@niwa-labs/requests`.
 *
 * Replaces the O(N) full-journal `RequestLedger` fold with an indexed `requests` SQLite table
 * queried by status, deadline, question, cause, addressee, and run/client sender.
 */

import { createHash } from "node:crypto";
import { and, asc, count, desc, eq, inArray, isNotNull, lt, lte, min, or } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import {
  ID_HASH_MAX,
  ID_HASH_MIN,
  ID_PREFIXES,
  UnknownId,
  issueId,
  resolveId,
  stableJson,
} from "@niwa-labs/core";
import type { Address, Answer, ArtifactRef, ArtifactStore, IssuedId, JournalReader, RecordId, StoredRecord } from "@niwa-labs/core";
import { prefixCondition, shortIdCondition } from "@niwa-labs/plugin";
import type { CallerBinding, DrizzleDb, PluginDb, PluginMigration } from "@niwa-labs/plugin";

import { RequestId } from "./records.ts";
import { hydratedAnswer, hydratedCreated, storedAnswer, storedCreated } from "./offload.ts";
import { RequestRefusal } from "./state.ts";
import type { Created, RequestState } from "./state.ts";

/** Drizzle table holding every request's current materialized state. */
export const requestsTable = sqliteTable(
  "requests",
  {
    id: text("id").primaryKey(),
    seedRecordId: text("seed_record_id").notNull(),
    cause: text("cause"),
    status: text("status").notNull(),
    question: text("question").notNull(),
    toJson: text("to_json").notNull(),
    fromJson: text("from_json"),
    fromClientId: text("from_client_id"),
    answerPolicy: text("answer_policy"),
    inputJson: text("input_json").notNull(),
    inputArtifactJson: text("input_artifact_json"),
    deadline: integer("deadline"),
    answerJson: text("answer_json"),
    answerArtifactJson: text("answer_artifact_json"),
    byJson: text("by_json"),
    createdSeq: integer("created_seq").notNull().default(0),
  },
  (table) => [
    index("idx_requests_status_deadline").on(table.status, table.deadline),
    index("idx_requests_status_question").on(table.status, table.question),
    index("idx_requests_cause_question").on(table.cause, table.question),
    index("idx_requests_to_status").on(table.toJson, table.status),
    index("idx_requests_from_client_status").on(table.fromClientId, table.status),
    index("idx_requests_seed_record_id").on(table.seedRecordId),
  ],
);

/** Additive migrations owned by `@niwa-labs/requests`. */
export const REQUESTS_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_requests_tables",
    sql: `
CREATE TABLE IF NOT EXISTS requests (
  id             TEXT    PRIMARY KEY,
  seed_record_id TEXT    NOT NULL,
  cause          TEXT,
  status         TEXT    NOT NULL,
  question       TEXT    NOT NULL,
  to_json        TEXT    NOT NULL,
  from_json      TEXT,
  from_client_id TEXT,
  answer_policy  TEXT,
  input_json     TEXT    NOT NULL,
  deadline       INTEGER,
  answer_json    TEXT,
  by_json        TEXT,
  created_seq    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_requests_status_deadline ON requests(status, deadline);
CREATE INDEX IF NOT EXISTS idx_requests_status_question ON requests(status, question);
CREATE INDEX IF NOT EXISTS idx_requests_cause_question ON requests(cause, question);
CREATE INDEX IF NOT EXISTS idx_requests_to_status ON requests(to_json, status);
CREATE INDEX IF NOT EXISTS idx_requests_from_client_status ON requests(from_client_id, status);
CREATE INDEX IF NOT EXISTS idx_requests_seed_record_id ON requests(seed_record_id);
`,
  },
  {
    version: 2,
    name: "add_requests_artifact_columns",
    sql: `
ALTER TABLE requests ADD COLUMN input_artifact_json TEXT;
ALTER TABLE requests ADD COLUMN answer_artifact_json TEXT;
`,
  },
];

type RequestRow = typeof requestsTable.$inferSelect;

function decodeCreated(row: RequestRow, artifacts: ArtifactStore | undefined): Created {
  const to = JSON.parse(row.toJson) as Address;
  const input = JSON.parse(row.inputJson) as Created["input"];
  const from = row.fromJson === null ? undefined : (JSON.parse(row.fromJson) as Address);
  const stored: Created = {
    id: RequestId.parse(row.id),
    to,
    ...(row.answerPolicy === "owner-only" ? { answerPolicy: "owner-only" as const } : {}),
    question: row.question as Created["question"],
    input,
    ...(row.inputArtifactJson === null
      ? {}
      : { inputArtifact: JSON.parse(row.inputArtifactJson) as ArtifactRef }),
    ...(from === undefined ? {} : { from }),
    ...(row.deadline === null ? {} : { deadline: row.deadline as Created["deadline"] }),
  };
  return hydratedCreated(stored, artifacts);
}

function decodeState(row: RequestRow, artifacts: ArtifactStore | undefined): RequestState {
  const created = decodeCreated(row, artifacts);
  if (row.status === "answered") {
    const answer = hydratedAnswer(
      JSON.parse(row.answerJson!) as Answer,
      row.answerArtifactJson === null ? undefined : (JSON.parse(row.answerArtifactJson) as ArtifactRef),
      artifacts,
    );
    const by = row.byJson === null ? undefined : (JSON.parse(row.byJson) as Address);
    return { status: "answered", created, answer, ...(by === undefined ? {} : { by }) };
  }
  if (row.status === "cancelled") {
    const by = row.byJson === null ? undefined : (JSON.parse(row.byJson) as Address);
    return { status: "cancelled", created, ...(by === undefined ? {} : { by }) };
  }
  if (row.status === "expired") {
    return { status: "expired", created };
  }
  return { status: "open", created };
}

function candidateRequestIds(seed: RecordId): string[] {
  const hash = createHash("sha256").update(`request\0${seed}`).digest("hex");
  const out: string[] = [];
  for (let len = ID_HASH_MIN; len <= ID_HASH_MAX; len += 1) {
    out.push(`${ID_PREFIXES.request}-${hash.slice(0, len)}`);
  }
  return out;
}

/** Indexed Drizzle-backed store for requests. */
export class RequestStore {
  constructor(
    private readonly db: PluginDb,
    private readonly reader: () => JournalReader | undefined,
    private readonly _bind?: CallerBinding,
    readonly artifacts?: ArtifactStore,
  ) {}

  /** A record of the journal by its id (O(1) primary-key lookup), when the host is serving. */
  recordOf(id: RecordId): StoredRecord | undefined {
    return this.reader()?.get(id);
  }

  /** Issue a deterministic `req-...` id for a seed record using indexed lookups. */
  issueId(seed: RecordId): RequestId {
    if (!this.db.open) return issueId("request", seed, []);
    const client = this.db.client;
    const existingSeed = client
      .select({ id: requestsTable.id })
      .from(requestsTable)
      .where(eq(requestsTable.seedRecordId, seed))
      .limit(1)
      .get();
    if (existingSeed !== undefined) return RequestId.parse(existingSeed.id);

    const candidates = candidateRequestIds(seed);
    const taken = client
      .select({ id: requestsTable.id, seed: requestsTable.seedRecordId })
      .from(requestsTable)
      .where(inArray(requestsTable.id, candidates))
      .all() as IssuedId[];
    return issueId("request", seed, taken);
  }

  /** Direct O(1) lookup of one request by its full id. */
  getById(id: RequestId): RequestState | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client.select().from(requestsTable).where(eq(requestsTable.id, id)).get();
    return row === undefined ? undefined : decodeState(row, this.artifacts);
  }

  /**
   * The request a command names: an id, a unique prefix or suffix of one, or the run whose one
   * open ask it is. A whole id of an existing request names that one before any short form is tried.
   */
  named(input: { id?: string | undefined; run?: string | undefined }, sees: (request: Created) => boolean = () => true): RequestId {
    if (input.id !== undefined) {
      const whole = RequestId.safeParse(input.id);
      if (whole.success && this.exists(whole.data)) return whole.data;

      const candidates = this.matchingRows(input.id)
        .map((row) => decodeState(row, this.artifacts))
        .filter((state) => sees(state.created));
      const openIds = candidates.filter((state) => state.status === "open").map((state) => state.created.id);
      const seenIds = candidates.map((state) => state.created.id);
      const matched =
        resolveId(input.id, openIds, "request") ?? resolveId(input.id, seenIds, "request");
      if (matched !== undefined) return RequestId.parse(matched);
      if (whole.success) return whole.data;
      throw new RequestRefusal("unknown", `the request "${input.id}" does not exist`);
    }

    const run = input.run ?? "";
    const prefix = `run:${run}`;
    const cond = and(
      eq(requestsTable.status, "open"),
      isNotNull(requestsTable.fromClientId),
      prefixCondition(requestsTable.fromClientId, prefix),
    );
    const rows = this.db.open
      ? this.db.client.select().from(requestsTable).where(cond).orderBy(asc(requestsTable.createdSeq), asc(requestsTable.id)).all()
      : [];
    const asks = rows
      .map((row) => decodeCreated(row, this.artifacts))
      .filter((created) => sees(created))
      .map((created) => created.id);
    const [only, ...more] = asks;
    if (only === undefined) throw new RequestRefusal("no-open-ask", `the run "${run}" has no open ask`);
    if (more.length > 0) throw new RequestRefusal("several-asks", `the run "${run}" has ${String(asks.length)} open asks: ${asks.join(", ")}: name one`);
    return only;
  }

  /** The request a text names: an id, a unique prefix or suffix of one. A text that names none is `UnknownId`. */
  get(text: string): RequestState {
    if (!this.db.open) throw new UnknownId(text, "request");
    const exact = this.db.client.select().from(requestsTable).where(eq(requestsTable.id, text)).get();
    if (exact !== undefined) return decodeState(exact, this.artifacts);

    const rows = this.matchingRows(text);
    const resolved = resolveId(
      text,
      rows.map((row) => row.id),
      "request",
    );
    if (resolved === undefined) throw new UnknownId(text, "request");
    const found = rows.find((row) => row.id === resolved);
    if (found === undefined) throw new UnknownId(text, "request");
    return decodeState(found, this.artifacts);
  }

  /** Open requests, optionally narrowed to one addressee, oldest first. */
  open(to?: Address): Created[] {
    if (!this.db.open) return [];
    const cond =
      to === undefined
        ? eq(requestsTable.status, "open")
        : and(eq(requestsTable.status, "open"), eq(requestsTable.toJson, stableJson(to)));
    return this.db.client
      .select()
      .from(requestsTable)
      .where(cond)
      .orderBy(asc(requestsTable.createdSeq), asc(requestsTable.id))
      .all()
      .map((row) => decodeCreated(row, this.artifacts));
  }

  /** Open requests, newest first, with optional addressee filter and cursor pagination. */
  openPage(filter: {
    readonly to?: Address;
    readonly beforeCursor?: readonly [number, string];
    readonly limit?: number;
  } = {}): Array<{ readonly createdSeq: number; readonly created: Created }> {
    if (!this.db.open) return [];
    const clauses = [eq(requestsTable.status, "open")];
    if (filter.to !== undefined) clauses.push(eq(requestsTable.toJson, stableJson(filter.to)));
    if (filter.beforeCursor !== undefined) {
      const [cursorSeq, cursorId] = filter.beforeCursor;
      clauses.push(
        or(
          lt(requestsTable.createdSeq, cursorSeq),
          and(eq(requestsTable.createdSeq, cursorSeq), lt(requestsTable.id, cursorId)),
        )!,
      );
    }
    const base = this.db.client
      .select()
      .from(requestsTable)
      .where(and(...clauses))
      .orderBy(desc(requestsTable.createdSeq), desc(requestsTable.id));
    const rows = filter.limit !== undefined ? base.limit(filter.limit).all() : base.all();
    return rows.map((row) => ({ createdSeq: row.createdSeq, created: decodeCreated(row, this.artifacts) }));
  }

  /** Requests filtered by status, addressee, sender, and/or question name, oldest first. */
  list(filter: {
    readonly status?: RequestState["status"];
    readonly to?: Address;
    readonly from?: Address;
    readonly question?: string;
  }): RequestState[] {
    if (!this.db.open) return [];
    const clauses = [];
    if (filter.status !== undefined) clauses.push(eq(requestsTable.status, filter.status));
    if (filter.to !== undefined) clauses.push(eq(requestsTable.toJson, stableJson(filter.to)));
    if (filter.from !== undefined) clauses.push(eq(requestsTable.fromJson, stableJson(filter.from)));
    if (filter.question !== undefined) clauses.push(eq(requestsTable.question, filter.question));
    const query = this.db.client.select().from(requestsTable);
    const filtered = clauses.length === 0 ? query : query.where(and(...clauses));
    return filtered
      .orderBy(asc(requestsTable.createdSeq), asc(requestsTable.id))
      .all()
      .map((row) => decodeState(row, this.artifacts));
  }

  /** Requests filtered by status, addressee, sender, and/or question name, newest first with cursor pagination. */
  listPage(filter: {
    readonly status?: RequestState["status"];
    readonly to?: Address;
    readonly from?: Address;
    readonly question?: string;
    readonly beforeCursor?: readonly [number, string];
    readonly limit?: number;
  }): Array<{ readonly createdSeq: number; readonly state: RequestState }> {
    if (!this.db.open) return [];
    const clauses = [];
    if (filter.status !== undefined) clauses.push(eq(requestsTable.status, filter.status));
    if (filter.to !== undefined) clauses.push(eq(requestsTable.toJson, stableJson(filter.to)));
    if (filter.from !== undefined) clauses.push(eq(requestsTable.fromJson, stableJson(filter.from)));
    if (filter.question !== undefined) clauses.push(eq(requestsTable.question, filter.question));
    if (filter.beforeCursor !== undefined) {
      const [cursorSeq, cursorId] = filter.beforeCursor;
      clauses.push(
        or(
          lt(requestsTable.createdSeq, cursorSeq),
          and(eq(requestsTable.createdSeq, cursorSeq), lt(requestsTable.id, cursorId)),
        )!,
      );
    }
    const query = this.db.client.select().from(requestsTable);
    const filtered = (clauses.length === 0 ? query : query.where(and(...clauses))).orderBy(
      desc(requestsTable.createdSeq),
      desc(requestsTable.id),
    );
    const rows = filter.limit !== undefined ? filtered.limit(filter.limit).all() : filtered.all();
    return rows.map((row) => ({ createdSeq: row.createdSeq, state: decodeState(row, this.artifacts) }));
  }

  /** Count of open requests for `api.summarize`. */
  countOpen(): number {
    if (!this.db.open) return 0;
    const row = this.db.client
      .select({ total: count() })
      .from(requestsTable)
      .where(eq(requestsTable.status, "open"))
      .get();
    return row?.total ?? 0;
  }

  /** Nearest deadline among open requests, or undefined when none has one. */
  nearestDeadline(): number | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select({ nearest: min(requestsTable.deadline) })
      .from(requestsTable)
      .where(and(eq(requestsTable.status, "open"), isNotNull(requestsTable.deadline)))
      .get();
    return row?.nearest ?? undefined;
  }

  /** Open requests whose deadline has passed as of `now`. */
  dueExpired(now: number): RequestId[] {
    if (!this.db.open) return [];
    return this.db.client
      .select({ id: requestsTable.id })
      .from(requestsTable)
      .where(and(eq(requestsTable.status, "open"), isNotNull(requestsTable.deadline), lte(requestsTable.deadline, now)))
      .orderBy(asc(requestsTable.deadline), asc(requestsTable.id))
      .all()
      .map((row) => RequestId.parse(row.id));
  }

  /** Open requests of a given question name (used for boot-cancelling stale `access.ask` requests). */
  openByQuestion(question: string): RequestId[] {
    if (!this.db.open) return [];
    return this.db.client
      .select({ id: requestsTable.id })
      .from(requestsTable)
      .where(and(eq(requestsTable.status, "open"), eq(requestsTable.question, question)))
      .orderBy(asc(requestsTable.createdSeq), asc(requestsTable.id))
      .all()
      .map((row) => RequestId.parse(row.id));
  }

  /** Find the request of this question caused by a given record (O(log N) indexed lookup). */
  findByCause(cause: RecordId, question: string): RequestId | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select({ id: requestsTable.id })
      .from(requestsTable)
      .where(and(eq(requestsTable.cause, cause), eq(requestsTable.question, question)))
      .orderBy(asc(requestsTable.createdSeq), asc(requestsTable.id))
      .limit(1)
      .get();
    return row === undefined ? undefined : RequestId.parse(row.id);
  }

  /** Insert a newly created request row (idempotent on duplicate id). */
  insertCreated(
    client: DrizzleDb,
    created: Created,
    meta: { readonly seedRecordId: RecordId; readonly cause: RecordId | null; readonly seq: number },
  ): void {
    const stored = storedCreated(created, this.artifacts);
    client
      .insert(requestsTable)
      .values({
        id: stored.id,
        seedRecordId: meta.seedRecordId,
        cause: meta.cause,
        status: "open",
        question: stored.question,
        toJson: stableJson(stored.to),
        fromJson: stored.from === undefined ? null : stableJson(stored.from),
        fromClientId: stored.from?.kind === "client" ? stored.from.id : null,
        answerPolicy: stored.answerPolicy ?? null,
        inputJson: JSON.stringify(stored.input),
        inputArtifactJson: stored.inputArtifact === undefined ? null : JSON.stringify(stored.inputArtifact),
        deadline: stored.deadline ?? null,
        answerJson: null,
        answerArtifactJson: null,
        byJson: null,
        createdSeq: meta.seq,
      })
      .onConflictDoNothing({ target: requestsTable.id })
      .run();
  }

  /** Transition an open request to answered; returns true iff this write won the open slot. */
  markAnswered(
    client: DrizzleDb,
    id: RequestId,
    answer: Answer,
    by: Address | undefined,
    operatorOk: boolean,
  ): boolean {
    const existing = client
      .select({ status: requestsTable.status, answerPolicy: requestsTable.answerPolicy })
      .from(requestsTable)
      .where(eq(requestsTable.id, id))
      .get();
    if (existing === undefined || existing.status !== "open") return false;
    if (existing.answerPolicy === "owner-only" && !operatorOk) return false;
    const stored = storedAnswer(answer, this.artifacts, id);
    const updated = client
      .update(requestsTable)
      .set({
        status: "answered",
        answerJson: JSON.stringify(stored.answer),
        answerArtifactJson: stored.answerArtifact === undefined ? null : JSON.stringify(stored.answerArtifact),
        byJson: by === undefined ? null : stableJson(by),
      })
      .where(and(eq(requestsTable.id, id), eq(requestsTable.status, "open")))
      .returning({ id: requestsTable.id })
      .all();
    return updated.length > 0;
  }

  /** Transition an open request to cancelled; returns true iff this write won the open slot. */
  markCancelled(client: DrizzleDb, id: RequestId, by?: Address): boolean {
    const updated = client
      .update(requestsTable)
      .set({
        status: "cancelled",
        byJson: by === undefined ? null : stableJson(by),
      })
      .where(and(eq(requestsTable.id, id), eq(requestsTable.status, "open")))
      .returning({ id: requestsTable.id })
      .all();
    return updated.length > 0;
  }

  /** Transition an open request to expired; returns true iff this write won the open slot. */
  markExpired(client: DrizzleDb, id: RequestId): boolean {
    const updated = client
      .update(requestsTable)
      .set({ status: "expired" })
      .where(and(eq(requestsTable.id, id), eq(requestsTable.status, "open")))
      .returning({ id: requestsTable.id })
      .all();
    return updated.length > 0;
  }

  private exists(id: RequestId): boolean {
    if (!this.db.open) return false;
    return (
      this.db.client.select({ id: requestsTable.id }).from(requestsTable).where(eq(requestsTable.id, id)).get() !==
      undefined
    );
  }

  private matchingRows(text: string): RequestRow[] {
    if (!this.db.open) return [];
    const cond = shortIdCondition(requestsTable.id, text);
    const query = this.db.client.select().from(requestsTable);
    const filtered = cond === undefined ? query : query.where(cond);
    return filtered.orderBy(asc(requestsTable.createdSeq), asc(requestsTable.id)).all();
  }
}
