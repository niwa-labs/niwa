/**
 * Sanitized tool-call and response-round telemetry collector (`session_tool_fact`,
 * `session_round_fact`, and bounded `SessionToolDelta` emissions).
 *
 * Captures normalized `tool-call`, `tool-result`, and `assistant` events BEFORE the activity
 * throttle in `follow()`. Strips ALL raw inputs, targets, paths, outputs, images, and response
 * text so analytics receive exact deduplicated counts and round boundaries without leaking
 * sensitive conversation payloads.
 */

import { createHash } from "node:crypto";

import { and, eq } from "drizzle-orm";

import type { SessionEvent } from "@niwa-labs/harness";
import type { DrizzleDb, SyncResult } from "@niwa-labs/plugin";

import type { ToolDeltaCoverage, ToolDeltaEntry, ToolDeltaRound } from "./contracts.ts";
import { sessionRoundFactTable, sessionToolFactTable } from "./db.ts";
import type { SessionRef } from "./identity.ts";
import { ActivityToolSchema, SessionToolDelta } from "./records.ts";

/** Hard batch cap on entries per emitted `SessionToolDelta` record. */
export const MAX_TOOL_DELTA_ENTRIES = 64;

/** Hard serialized UTF-8 byte budget per emitted `SessionToolDelta` record (16 KiB). */
export const MAX_TOOL_DELTA_BYTES = 16_384;

/** Maximum time a dirty buffer waits before a time-based flush (3 seconds). */
export const MAX_TOOL_DELTA_FLUSH_DELAY_MS = 3_000;

/** Smaller dirty batch that flushes without waiting for the hard cap or the time delay. */
export const TOOL_DELTA_BATCH_ENTRIES = 16;

/** Minimum spacing between batch-sized flushes, so a burst stays coalesced without journal spam. */
export const TOOL_DELTA_MIN_FLUSH_INTERVAL_MS = 1_000;

/** Optional round/response metadata attached to live harness events. */
interface RoundHint {
  readonly roundId?: string;
  readonly responseId?: string;
  readonly roundOrdinal?: number;
  readonly final?: boolean;
}

interface PendingAttemptTelemetry {
  readonly session: SessionRef;
  readonly op: string;
  readonly attempt: number;
  turn?: number;
  coverage: ToolDeltaCoverage;
  nextOrdinal: number;
  syntheticRoundId?: string;
  syntheticCallSeq: number;
  rev: number;
  readonly dirtyRounds: Map<string, ToolDeltaRound>;
  readonly dirtyEntries: Map<string, ToolDeltaEntry>;
  lastFlushAt?: number;
  cancelTimer?: () => void;
}

export interface ToolFactsCollectorDeps {
  readonly db: () => DrizzleDb | undefined;
  readonly transaction: <T>(fn: (client: DrizzleDb) => T & SyncResult<T>) => T;
  readonly now: () => number;
  readonly schedule?: (at: number, fn: () => void | Promise<void>) => () => void;
  readonly emitDelta: (data: {
    readonly v: 1;
    readonly id: string;
    readonly at: number;
    readonly rev: number;
    readonly session: SessionRef;
    readonly op: string;
    readonly attempt: number;
    readonly turn?: number;
    readonly coverage: ToolDeltaCoverage;
    readonly rounds: ToolDeltaRound[];
    readonly entries: ToolDeltaEntry[];
  }) => Promise<void> | void;
}

function sanitizeToolName(name: string | undefined): string {
  if (name === undefined) return "unknown";
  const parsed = ActivityToolSchema.safeParse(name);
  if (parsed.success) return parsed.data;
  const cleaned = name.replace(/[^A-Za-z0-9_.:\-]/g, "_").slice(0, 64);
  return cleaned.length > 0 ? cleaned : "unknown";
}

function extractRoundHint(event: SessionEvent): RoundHint {
  const raw = event as unknown as {
    readonly roundId?: unknown;
    readonly responseId?: unknown;
    readonly roundOrdinal?: unknown;
    readonly final?: unknown;
  };
  return {
    ...(typeof raw.roundId === "string" && raw.roundId.trim().length > 0 ? { roundId: raw.roundId.trim() } : {}),
    ...(typeof raw.responseId === "string" && raw.responseId.trim().length > 0
      ? { responseId: raw.responseId.trim() }
      : {}),
    ...(typeof raw.roundOrdinal === "number" && Number.isInteger(raw.roundOrdinal) && raw.roundOrdinal > 0
      ? { roundOrdinal: raw.roundOrdinal }
      : {}),
    ...(typeof raw.final === "boolean" ? { final: raw.final } : {}),
  };
}

function deltaRecordId(session: SessionRef, op: string, attempt: number, rev: number): string {
  const h = createHash("sha256")
    .update(`${session}\0${op}\0${String(attempt)}\0${String(rev)}`)
    .digest("hex")
    .slice(0, 32);
  return `td:${h}`;
}

/**
 * Deduplicated, sanitized tool & round fact collector bound to live session streams.
 */
export class ToolFactsCollector {
  readonly #deps: ToolFactsCollectorDeps;
  readonly #buffers = new Map<string, PendingAttemptTelemetry>();
  readonly #schedule: (at: number, fn: () => void | Promise<void>) => () => void;

  constructor(deps: ToolFactsCollectorDeps) {
    this.#deps = deps;
    this.#schedule =
      deps.schedule ??
      ((at, fn) => {
        const timer = setTimeout(() => {
          void fn();
        }, Math.max(0, at - this.#deps.now()));
        timer.unref?.();
        return () => clearTimeout(timer);
      });
  }

  #keyOf(session: SessionRef, op: string, attempt: number): string {
    return `${session}\0${op}\0${String(attempt)}`;
  }

  #bufferFor(session: SessionRef, op: string, attempt: number, turn?: number): PendingAttemptTelemetry {
    const key = this.#keyOf(session, op, attempt);
    let buf = this.#buffers.get(key);
    if (buf === undefined) {
      buf = {
        session,
        op,
        attempt,
        ...(turn === undefined ? {} : { turn }),
        coverage: "none",
        nextOrdinal: 1,
        syntheticCallSeq: 0,
        rev: 0,
        dirtyRounds: new Map(),
        dirtyEntries: new Map(),
      };
      this.#buffers.set(key, buf);
    } else if (turn !== undefined && buf.turn === undefined) {
      buf.turn = turn;
    }
    return buf;
  }

  /**
   * Ingest one live `SessionEvent` BEFORE the activity throttle.
   * Persists unique facts to SQLite immediately and flushes bounded `SessionToolDelta` batches.
   */
  observe(args: {
    readonly session: SessionRef;
    readonly op: string;
    readonly attempt: number;
    readonly turn?: number;
    readonly event: SessionEvent;
  }): void {
    const { session, op, attempt, turn, event } = args;
    if (event.kind !== "tool-call" && event.kind !== "tool-result" && event.kind !== "assistant") {
      return;
    }
    const db = this.#deps.db();
    if (db === undefined) return;

    const at = event.at ?? this.#deps.now();
    const hint = extractRoundHint(event);
    const buf = this.#bufferFor(session, op, attempt, turn);

    if (event.kind === "tool-call") {
      const explicitRoundId = hint.roundId ?? hint.responseId;
      let roundId: string;
      if (explicitRoundId !== undefined) {
        roundId = explicitRoundId;
        buf.coverage = buf.coverage === "partial" ? "partial" : "full";
      } else {
        if (buf.syntheticRoundId === undefined) {
          buf.syntheticRoundId = `syn:${op}:${String(attempt)}:${String(buf.nextOrdinal)}`;
        }
        roundId = buf.syntheticRoundId;
        buf.coverage = buf.coverage === "full" ? "partial" : "partial";
      }

      const callId =
        event.callId !== undefined && event.callId.trim().length > 0
          ? event.callId.trim()
          : `syn-call:${op}:${String(attempt)}:${String(++buf.syntheticCallSeq)}`;
      const tool = sanitizeToolName(event.name);

      this.#deps.transaction((client) => {
        this.#upsertRoundTx(client, buf, roundId, at, hint.roundOrdinal, false);

        const existing = client
          .select()
          .from(sessionToolFactTable)
          .where(
            and(
              eq(sessionToolFactTable.session, session),
              eq(sessionToolFactTable.op, op),
              eq(sessionToolFactTable.n, attempt),
              eq(sessionToolFactTable.callId, callId),
            ),
          )
          .get();

        if (existing === undefined) {
          client
            .insert(sessionToolFactTable)
            .values({
              session,
              op,
              n: attempt,
              callId,
              roundId,
              tool,
              started: at,
              ended: null,
              status: "pending",
            })
            .onConflictDoNothing()
            .run();
          buf.dirtyEntries.set(callId, {
            callId,
            roundId,
            tool,
            started: at,
            status: "pending",
          });
        }
      });
    } else if (event.kind === "tool-result") {
      // A tool-result finishes a tool batch; subsequent tool calls start a new synthetic round.
      buf.syntheticRoundId = undefined;

      const explicitRoundId = hint.roundId ?? hint.responseId;
      const callId =
        event.callId !== undefined && event.callId.trim().length > 0
          ? event.callId.trim()
          : `syn-call:${op}:${String(attempt)}:${String(Math.max(1, buf.syntheticCallSeq))}`;
      const status: "done" | "failed" = event.ok === false ? "failed" : "done";

      this.#deps.transaction((client) => {
        const existing = client
          .select()
          .from(sessionToolFactTable)
          .where(
            and(
              eq(sessionToolFactTable.session, session),
              eq(sessionToolFactTable.op, op),
              eq(sessionToolFactTable.n, attempt),
              eq(sessionToolFactTable.callId, callId),
            ),
          )
          .get();

        if (existing !== undefined) {
          if (existing.ended === null || existing.status !== status) {
            client
              .update(sessionToolFactTable)
              .set({
                ended: at,
                status,
                ...(explicitRoundId !== undefined && existing.roundId === null ? { roundId: explicitRoundId } : {}),
              })
              .where(
                and(
                  eq(sessionToolFactTable.session, session),
                  eq(sessionToolFactTable.op, op),
                  eq(sessionToolFactTable.n, attempt),
                  eq(sessionToolFactTable.callId, callId),
                ),
              )
              .run();
            buf.dirtyEntries.set(callId, {
              callId,
              ...(existing.roundId ?? explicitRoundId ? { roundId: existing.roundId ?? explicitRoundId } : {}),
              tool: sanitizeToolName(existing.tool),
              started: existing.started,
              ended: at,
              status,
            });
          }
        } else {
          // Result observed without a prior call event: record sanitized fact safely.
          const tool = sanitizeToolName(event.name);
          client
            .insert(sessionToolFactTable)
            .values({
              session,
              op,
              n: attempt,
              callId,
              roundId: explicitRoundId ?? null,
              tool,
              started: at,
              ended: at,
              status,
            })
            .onConflictDoNothing()
            .run();
          buf.dirtyEntries.set(callId, {
            callId,
            ...(explicitRoundId === undefined ? {} : { roundId: explicitRoundId }),
            tool,
            started: at,
            ended: at,
            status,
          });
        }
      });
    } else if (event.kind === "assistant") {
      // Model response boundary (including tool-free final responses!).
      buf.syntheticRoundId = undefined;
      const explicitRoundId = hint.roundId ?? hint.responseId;
      const isFinal = hint.final === true;
      const roundId = explicitRoundId ?? `syn:${op}:${String(attempt)}:${String(buf.nextOrdinal)}`;
      if (explicitRoundId !== undefined) {
        buf.coverage = buf.coverage === "partial" ? "partial" : "full";
      } else {
        buf.coverage = buf.coverage === "full" ? "partial" : "partial";
      }
      this.#deps.transaction((client) => {
        this.#upsertRoundTx(client, buf, roundId, at, hint.roundOrdinal, isFinal);
      });
    }

    if (this.#shouldFlush(buf, this.#deps.now())) {
      this.#flushBuffer(buf);
    } else if (buf.dirtyEntries.size > 0 || buf.dirtyRounds.size > 0) {
      this.#armFlushTimer(buf);
    }
  }

  /**
   * Flush all buffered tool/round facts on turn settlement (and record a final round marker on
   * completed turns that had no explicit final response marker; zero rounds on rejected failures!).
   */
  settleAttempt(args: {
    readonly session: SessionRef;
    readonly op: string;
    readonly attempt: number;
    readonly turn?: number;
    readonly outcome: "completed" | "failed" | "interrupted" | "unknown";
    readonly rejectedBeforeModel?: boolean;
  }): void {
    const key = this.#keyOf(args.session, args.op, args.attempt);
    const db = this.#deps.db();
    let buf = this.#buffers.get(key);

    if (args.rejectedBeforeModel === true) {
      // Request rejected before any model response contributes ZERO rounds.
      if (buf !== undefined) this.#cancelFlushTimer(buf);
      this.#buffers.delete(key);
      return;
    }

    if (buf !== undefined && args.outcome === "completed" && db !== undefined) {
      if (args.turn !== undefined) buf.turn = args.turn;
      // Ensure the final observed round is marked `final: true` if none was explicitly marked.
      this.#deps.transaction((client) => {
        const rounds = client
          .select()
          .from(sessionRoundFactTable)
          .where(
            and(
              eq(sessionRoundFactTable.session, args.session),
              eq(sessionRoundFactTable.op, args.op),
              eq(sessionRoundFactTable.n, args.attempt),
            ),
          )
          .all();
        if (rounds.length > 0 && !rounds.some((r) => r.final === 1)) {
          const latest = rounds.sort((a, b) => b.ordinal - a.ordinal)[0]!;
          client
            .update(sessionRoundFactTable)
            .set({ final: 1 })
            .where(
              and(
                eq(sessionRoundFactTable.session, args.session),
                eq(sessionRoundFactTable.op, args.op),
                eq(sessionRoundFactTable.n, args.attempt),
                eq(sessionRoundFactTable.roundId, latest.roundId),
              ),
            )
            .run();
          buf!.dirtyRounds.set(latest.roundId, {
            roundId: latest.roundId,
            at: latest.at,
            ordinal: latest.ordinal,
            final: true,
          });
        }
      });
    }

    if (buf !== undefined) {
      if (args.turn !== undefined) buf.turn = args.turn;
      this.#flushBuffer(buf);
      this.#buffers.delete(key);
    }
  }

  /** Clear in-memory buffers on host dispose. */
  dispose(): void {
    for (const buf of this.#buffers.values()) this.#cancelFlushTimer(buf);
    this.#buffers.clear();
  }

  #upsertRoundTx(
    client: DrizzleDb,
    buf: PendingAttemptTelemetry,
    roundId: string,
    at: number,
    explicitOrdinal: number | undefined,
    finalFlag: boolean,
  ): void {
    const existing = client
      .select()
      .from(sessionRoundFactTable)
      .where(
        and(
          eq(sessionRoundFactTable.session, buf.session),
          eq(sessionRoundFactTable.op, buf.op),
          eq(sessionRoundFactTable.n, buf.attempt),
          eq(sessionRoundFactTable.roundId, roundId),
        ),
      )
      .get();

    if (existing === undefined) {
      const ordinal = explicitOrdinal ?? buf.nextOrdinal;
      buf.nextOrdinal = Math.max(buf.nextOrdinal + 1, ordinal + 1);
      client
        .insert(sessionRoundFactTable)
        .values({
          session: buf.session,
          op: buf.op,
          n: buf.attempt,
          roundId,
          at,
          ordinal,
          final: finalFlag ? 1 : 0,
          coverage: buf.coverage,
        })
        .onConflictDoNothing()
        .run();
      buf.dirtyRounds.set(roundId, {
        roundId,
        at,
        ordinal,
        final: finalFlag,
      });
    } else if (finalFlag && existing.final === 0) {
      client
        .update(sessionRoundFactTable)
        .set({ final: 1 })
        .where(
          and(
            eq(sessionRoundFactTable.session, buf.session),
            eq(sessionRoundFactTable.op, buf.op),
            eq(sessionRoundFactTable.n, buf.attempt),
            eq(sessionRoundFactTable.roundId, roundId),
          ),
        )
        .run();
      buf.dirtyRounds.set(roundId, {
        roundId,
        at: existing.at,
        ordinal: existing.ordinal,
        final: true,
      });
    }
  }

  #shouldFlush(buf: PendingAttemptTelemetry, now: number): boolean {
    const entries = buf.dirtyEntries.size;
    const rounds = buf.dirtyRounds.size;
    if (entries === 0 && rounds === 0) return false;
    if (entries >= MAX_TOOL_DELTA_ENTRIES || rounds >= MAX_TOOL_DELTA_ENTRIES) {
      return true;
    }
    const approxBytes = Buffer.byteLength(
      JSON.stringify({
        rounds: [...buf.dirtyRounds.values()],
        entries: [...buf.dirtyEntries.values()],
      }),
      "utf8",
    );
    if (approxBytes >= MAX_TOOL_DELTA_BYTES - 1_024) return true;
    if (entries < TOOL_DELTA_BATCH_ENTRIES) return false;
    return buf.lastFlushAt === undefined || now - buf.lastFlushAt >= TOOL_DELTA_MIN_FLUSH_INTERVAL_MS;
  }

  #armFlushTimer(buf: PendingAttemptTelemetry): void {
    if (buf.cancelTimer !== undefined) return;
    if (buf.dirtyEntries.size === 0 && buf.dirtyRounds.size === 0) return;
    const due = this.#deps.now() + MAX_TOOL_DELTA_FLUSH_DELAY_MS;
    let fired = false;
    const cancel = this.#schedule(due, () => {
      fired = true;
      buf.cancelTimer = undefined;
      if (this.#buffers.get(this.#keyOf(buf.session, buf.op, buf.attempt)) !== buf) return;
      this.#flushBuffer(buf);
    });
    if (!fired) buf.cancelTimer = cancel;
  }

  #cancelFlushTimer(buf: PendingAttemptTelemetry): void {
    const cancel = buf.cancelTimer;
    buf.cancelTimer = undefined;
    cancel?.();
  }

  #flushBuffer(buf: PendingAttemptTelemetry): void {
    this.#cancelFlushTimer(buf);
    if (buf.dirtyRounds.size === 0 && buf.dirtyEntries.size === 0) return;
    const allRounds = [...buf.dirtyRounds.values()].sort((a, b) => a.ordinal - b.ordinal);
    const allEntries = [...buf.dirtyEntries.values()].sort(
      (a, b) => a.started - b.started || a.callId.localeCompare(b.callId),
    );
    buf.dirtyRounds.clear();
    buf.dirtyEntries.clear();
    buf.lastFlushAt = this.#deps.now();

    // Chunk strictly within MAX_TOOL_DELTA_ENTRIES and MAX_TOOL_DELTA_BYTES.
    let roundIdx = 0;
    let entryIdx = 0;
    while (roundIdx < allRounds.length || entryIdx < allEntries.length) {
      const roundsChunk = allRounds.slice(roundIdx, roundIdx + MAX_TOOL_DELTA_ENTRIES);
      const entriesChunk = allEntries.slice(entryIdx, entryIdx + MAX_TOOL_DELTA_ENTRIES);
      roundIdx += roundsChunk.length;
      entryIdx += entriesChunk.length;

      const rev = ++buf.rev;
      const at = this.#deps.now();
      const payload = SessionToolDelta.schema.parse({
        v: 1,
        id: deltaRecordId(buf.session, buf.op, buf.attempt, rev),
        at,
        rev,
        session: buf.session,
        op: buf.op,
        attempt: buf.attempt,
        ...(buf.turn === undefined ? {} : { turn: buf.turn }),
        coverage: buf.coverage,
        rounds: roundsChunk,
        entries: entriesChunk,
      });
      void this.#deps.emitDelta(payload);
    }
  }
}
