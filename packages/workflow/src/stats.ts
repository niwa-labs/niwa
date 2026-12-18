/**
 * `workflow.stats`: how the workflows did, folded from the journal.
 *
 * Nothing is written: the fold lives in memory, reads the journal by `seq` and catches up before
 * each answer, so a restart folds it again.
 */

import {
  ValidationError,
  WAIT_ACTION,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  seq,
  storedJson,
} from "@niwa-labs/core";
import type { ArtifactRef, ArtifactStore, JournalReader, RecordTypeName, Seq, StoredRecord } from "@niwa-labs/core";
import { UsageAccumulator, UsageTotalsSchema } from "@niwa-labs/harness";
import type { UsageTotals } from "@niwa-labs/harness";
import { requestAsk } from "@niwa-labs/requests/records";
import { SessionMeter } from "./turn-usage.ts";
import { SessionModel, SessionReverseAnswered, SessionReverseAsked, SessionReverseCancelled, SessionStarted, SessionTransferred, SessionTurnEnded, sessionStart } from "@niwa-labs/sessions/records";
import { z } from "zod";

import { workflowStats } from "./actions.ts";
import { SLEEP_NAME } from "./bridge.ts";
import {
  AgentCallStat,
  CompactOutcomes,
  CompactTime,
  FailureStat,
  Measures,
  RunUsageStat,
  Spread,
  StatsInput,
  StatsOutput,
  StatsSection,
  StatsSubject,
  VersionStats,
} from "./contracts.ts";
import {
  PhaseEntered,
  RunFinished,
  RunId,
  RunOutcome,
  RunPaused,
  RunRequested,
  RunSuperseded,
  StepResolved,
  StepSettled,
  StepStarted,
  WorkflowId,
  WorkflowVersion,
} from "./records.ts";

export { Measures, StatsInput, StatsOutput, StatsSubject, UsageTotalsSchema, VersionStats, workflowStats };
export type { UsageTotals };

/** What the numbers cannot say exactly. */
const CAVEATS: readonly string[] = [
  "A run revised or resumed under another version creates a new run counted under the version it ran.",
  "Time is the difference of the moments records were written; a pause waiting for a decision counts as other time.",
  "Human time of a session counts inside the agent call that asked it and is taken out of agent time.",
  "Scripts run by file, not registered, have no version: they show in the general view by file only.",
  "Token and cost totals count only turns whose harness reported usage.",
];

/** The records the fold reads. */
const FOLDED: readonly RecordTypeName[] = [
  RunRequested.name,
  PhaseEntered.name,
  RunPaused.name,
  RunFinished.name,
  RunSuperseded.name,
  StepStarted.name,
  StepSettled.name,
  StepResolved.name,
  SessionStarted.name,
  SessionTransferred.name,
  SessionModel.name,
  SessionTurnEnded.name,
  SessionReverseAsked.name,
  SessionReverseAnswered.name,
  SessionReverseCancelled.name,
];

const CHUNK = 5000;
const DEFAULT_STATS_LIMIT = 10;
const IndexCursorKey = z.number().int().nonnegative();

const StartedSession = z.object({ ref: z.string() });
const SessionStartedFold = z.object({ session: z.string(), run: z.string().optional() });

type StepKind = "agent" | "ask" | "timer" | "other";

function kindOf(action: string): StepKind {
  if (action === sessionStart.name || action.startsWith(`${sessionStart.name}.`)) return "agent";
  if (action === requestAsk.name) return "ask";
  if (action === SLEEP_NAME || action === WAIT_ACTION) return "timer";
  return "other";
}

interface AgentCall {
  harness?: string;
  session?: string;
  ms: number;
  failed: boolean;
}

interface RunFact {
  run: RunId;
  workflow?: WorkflowId;
  version?: WorkflowVersion;
  file: string;
  requestedAt: number;
  phase?: string;
  outcome?: RunOutcome["status"] | "paused";
  endedAt?: number;
  time: { agent: number; ask: number; reverse: number; timer: number };
  human: boolean;
  failures: Array<string | undefined>;
  calls: Map<string, AgentCall>;
  usage: UsageAccumulator;
  turnsBySession: Map<string, { harness: string; turns: Array<{ model?: string; delta: UsageTotals }> }>;
}

interface MeasuredBundle {
  readonly measures: Measures;
  readonly runUsage: RunUsageStat[];
  readonly agentCalls: AgentCallStat[];
  readonly failures: FailureStat[];
}

function paginateSlice<T>(
  items: readonly T[],
  opts: {
    readonly action: string;
    readonly filterHash: string;
    readonly limit: number;
    readonly cursor?: string;
  },
): { readonly page: T[]; readonly total: number; readonly nextCursor?: string; readonly hasMore?: true } {
  const start =
    opts.cursor === undefined
      ? 0
      : decodeCursor(opts.cursor, {
          action: opts.action,
          filterHash: opts.filterHash,
          keySchema: IndexCursorKey,
        }).key + 1;
  const remaining = items.slice(start);
  const hasMore = remaining.length > opts.limit;
  const page = hasMore ? remaining.slice(0, opts.limit) : remaining;
  const nextCursor =
    hasMore && page.length > 0
      ? encodeCursor({ a: opts.action, f: opts.filterHash, k: start + page.length - 1 })
      : undefined;
  return {
    page,
    total: items.length,
    ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
  };
}

/** The fold over the journal: run facts by run, and what links steps and sessions to them. */
export class StatsFold {
  private next: Seq = seq(0);
  private readonly runs = new Map<string, RunFact>();
  private readonly stepStarts = new Map<
    string,
    { at: number; action: string; input: unknown; inputArtifact?: ArtifactRef }
  >();
  private readonly runOfSession = new Map<string, RunFact>();
  private readonly harnessOfSession = new Map<string, string>();
  private readonly sessionUsage = new Map<string, SessionMeter>();
  private readonly modelOf = new Map<string, string>();
  private readonly reverseAsked = new Map<string, { at: number; session: string }>();

  constructor(private readonly artifacts?: ArtifactStore) {}

  catchUp(journal: JournalReader): void {
    for (;;) {
      const rows = journal.since(this.next, [...FOLDED], CHUNK);
      for (const row of rows) this.absorb(row);
      if (rows.length < CHUNK) return;
    }
  }

  absorb(row: StoredRecord): void {
    this.next = row.seq;
    const at = Number(row.at);
    switch (row.type) {
      case RunRequested.name: {
        const data = RunRequested.schema.parse(row.data);
        const known = this.runs.get(data.run);
        if (known === undefined) {
          this.runs.set(data.run, {
            run: data.run,
            ...(data.workflow === undefined ? {} : { workflow: data.workflow }),
            ...(data.version === undefined ? {} : { version: data.version }),
            file: data.file,
            requestedAt: at,
            time: { agent: 0, ask: 0, reverse: 0, timer: 0 },
            human: false,
            failures: [],
            calls: new Map(),
            usage: new UsageAccumulator(),
            turnsBySession: new Map(),
          });
          return;
        }
        if (data.version !== undefined) known.version = data.version;
        known.file = data.file;
        if (known.outcome === "paused") known.human = true;
        delete known.outcome;
        delete known.endedAt;
        return;
      }
      case PhaseEntered.name: {
        const data = PhaseEntered.schema.parse(row.data);
        const fact = this.runs.get(data.run);
        if (fact !== undefined) fact.phase = data.phase;
        return;
      }
      case RunPaused.name: {
        const fact = this.runs.get(RunPaused.schema.parse(row.data).run);
        if (fact !== undefined && fact.outcome === undefined) {
          fact.outcome = "paused";
          fact.failures.push(fact.phase);
        }
        return;
      }
      case StepResolved.name: {
        const data = StepResolved.schema.parse(row.data);
        const fact = this.runs.get(data.run);
        if (fact !== undefined && data.choice !== "cancel") {
          fact.human = true;
          if (fact.outcome === "paused") delete fact.outcome;
        }
        return;
      }
      case RunSuperseded.name: {
        const data = RunSuperseded.schema.parse(row.data);
        const fact = this.runs.get(data.run);
        if (fact === undefined) return;
        fact.outcome = "superseded";
        fact.endedAt = at;
        return;
      }
      case RunFinished.name: {
        const data = RunFinished.schema.parse(row.data);
        const fact = this.runs.get(data.run);
        if (fact === undefined) return;
        fact.outcome = data.outcome.status;
        fact.endedAt = at;
        if (data.outcome.status === "failed") fact.failures.push(fact.phase);
        return;
      }
      case StepStarted.name: {
        const data = StepStarted.schema.parse(row.data);
        if (this.runs.has(data.run)) {
          this.stepStarts.set(`${data.run}\0${data.key}\0${String(data.attempt)}`, {
            at,
            action: data.action,
            input: data.input,
            ...(data.inputArtifact === undefined ? {} : { inputArtifact: data.inputArtifact }),
          });
        }
        return;
      }
      case StepSettled.name: {
        const data = StepSettled.schema.parse(row.data);
        const id = `${data.run}\0${data.key}\0${String(data.attempt)}`;
        const started = this.stepStarts.get(id);
        const fact = this.runs.get(data.run);
        if (started === undefined || fact === undefined) return;
        this.stepStarts.delete(id);
        const ms = Math.max(0, at - started.at);
        const kind = kindOf(started.action);
        switch (kind) {
          case "agent": {
            const call = fact.calls.get(data.key) ?? { ms: 0, failed: false };
            let harness: string | undefined;
            if (started.action.startsWith(`${sessionStart.name}.`)) {
              harness = started.action.slice(sessionStart.name.length + 1);
            } else if (started.action === sessionStart.name) {
              const input =
                started.inputArtifact === undefined
                  ? started.input
                  : storedJson<unknown>(started.input, started.inputArtifact, this.artifacts);
              harness =
                typeof (input as { harness?: unknown } | null)?.harness === "string"
                  ? (input as { harness: string }).harness
                  : call.harness;
            } else {
              harness = call.harness;
            }
            if (harness !== undefined) call.harness = harness;
            if (data.resource?.kind === "session") {
              call.session = data.resource.ref;
              this.runOfSession.set(data.resource.ref, fact);
              if (call.harness !== undefined) this.harnessOfSession.set(data.resource.ref, call.harness);
            } else if (data.outcome.status === "completed") {
              const parsed = StartedSession.safeParse(data.outcome.value);
              if (parsed.success) {
                call.session = parsed.data.ref;
                this.runOfSession.set(parsed.data.ref, fact);
                if (call.harness !== undefined) this.harnessOfSession.set(parsed.data.ref, call.harness);
              }
            }
            call.ms = ms;
            call.failed = data.outcome.status !== "completed";
            fact.calls.set(data.key, call);
            fact.time.agent += ms;
            return;
          }
          case "ask":
            fact.time.ask += ms;
            if (data.outcome.status === "completed") fact.human = true;
            return;
          case "timer":
            fact.time.timer += ms;
            return;
          case "other":
            return;
        }
      }
      case SessionStarted.name: {
        const parsed = SessionStartedFold.safeParse(row.data);
        if (!parsed.success) return;
        const data = parsed.data;
        const harness = data.session.split(" ", 1)[0];
        if (harness) this.harnessOfSession.set(data.session, harness);
        if (data.run !== undefined) {
          const fact = this.runs.get(data.run);
          if (fact !== undefined) this.runOfSession.set(data.session, fact);
        }
        return;
      }
      case SessionTransferred.name: {
        const parsed = SessionTransferred.schema.safeParse(row.data);
        if (!parsed.success) return;
        const fact = this.runs.get(parsed.data.toRun);
        if (fact !== undefined) this.runOfSession.set(parsed.data.session, fact);
        else this.runOfSession.delete(parsed.data.session);
        return;
      }
      case SessionModel.name: {
        const data = SessionModel.schema.parse(row.data);
        this.modelOf.set(data.session, data.model);
        return;
      }
      case SessionTurnEnded.name: {
        const data = SessionTurnEnded.schema.parse(row.data);
        const meter = this.sessionUsage.get(data.session) ?? new SessionMeter();
        this.sessionUsage.set(data.session, meter);
        const delta = meter.record(data.session, data.turn, data.usage)?.delta;
        if (!delta || !data.usage) return;
        const fact = this.runOfSession.get(data.session);
        if (fact === undefined) return;
        fact.usage.addTotals(delta);
        const harness = this.harnessOfSession.get(data.session) ?? data.session.split(" ", 1)[0] ?? "unknown";
        const bucket = fact.turnsBySession.get(data.session) ?? { harness, turns: [] };
        bucket.turns.push({ ...(data.usage.model === undefined ? {} : { model: data.usage.model }), delta });
        fact.turnsBySession.set(data.session, bucket);
        return;
      }
      case SessionReverseAsked.name: {
        const data = SessionReverseAsked.schema.parse(row.data);
        if (data.route === "starter") this.reverseAsked.set(data.id, { at, session: data.session });
        return;
      }
      case SessionReverseAnswered.name:
      case SessionReverseCancelled.name: {
        const id = row.type === SessionReverseAnswered.name ? SessionReverseAnswered.schema.parse(row.data).id : SessionReverseCancelled.schema.parse(row.data).id;
        const asked = this.reverseAsked.get(id);
        if (asked === undefined) return;
        this.reverseAsked.delete(id);
        const fact = this.runOfSession.get(asked.session);
        if (fact === undefined) return;
        fact.time.reverse += at - asked.at;
        if (row.type === SessionReverseAnswered.name && SessionReverseAnswered.schema.parse(row.data).by === "starter") fact.human = true;
        return;
      }
    }
  }

  private factsSince(since: number | undefined): RunFact[] {
    return [...this.runs.values()].filter((fact) => since === undefined || fact.requestedAt >= since);
  }

  versionsOf(id: WorkflowId): WorkflowVersion[] {
    return [...new Set([...this.runs.values()].flatMap((fact) => (fact.workflow === id && fact.version !== undefined ? [fact.version] : [])))];
  }

  answer(input: {
    id?: WorkflowId;
    compare?: readonly [WorkflowVersion, WorkflowVersion];
    since?: number;
    subjectKind?: "all" | "workflow" | "script";
    section?: StatsSection;
    includeCaveats?: boolean;
    limit?: number;
    cursor?: string;
  }): StatsOutput {
    const limit = input.limit ?? DEFAULT_STATS_LIMIT;
    const caveats = input.includeCaveats === true ? { caveats: [...CAVEATS] } : {};
    const facts = this.factsSince(input.since);

    if (input.id === undefined) {
      const section: StatsSection = input.section ?? "workflows";
      if (section === "versions") {
        throw new ValidationError('section="versions" requires a registered workflow id');
      }
      const subjectKind = input.subjectKind ?? "all";
      const filteredFacts = facts.filter((fact) =>
        subjectKind === "all"
          ? true
          : subjectKind === "workflow"
            ? fact.workflow !== undefined
            : fact.workflow === undefined,
      );
      const totalBundle = this.measure(filteredFacts);
      const filterHash = hashCursorFilter({
        scope: "all",
        section,
        subjectKind,
        since: input.since ?? null,
      });

      if (section === "runUsage") {
        const paged = paginateSlice(totalBundle.runUsage, {
          action: "workflow.stats",
          filterHash,
          limit,
          cursor: input.cursor,
        });
        return {
          scope: "all",
          section,
          total: totalBundle.measures,
          runUsage: paged.page,
          totalItems: paged.total,
          ...(paged.nextCursor === undefined ? {} : { nextCursor: paged.nextCursor, hasMore: true as const }),
          ...caveats,
        };
      }
      if (section === "agentCalls") {
        const paged = paginateSlice(totalBundle.agentCalls, {
          action: "workflow.stats",
          filterHash,
          limit,
          cursor: input.cursor,
        });
        return {
          scope: "all",
          section,
          total: totalBundle.measures,
          agentCalls: paged.page,
          totalItems: paged.total,
          ...(paged.nextCursor === undefined ? {} : { nextCursor: paged.nextCursor, hasMore: true as const }),
          ...caveats,
        };
      }
      if (section === "failures") {
        const paged = paginateSlice(totalBundle.failures, {
          action: "workflow.stats",
          filterHash,
          limit,
          cursor: input.cursor,
        });
        return {
          scope: "all",
          section,
          total: totalBundle.measures,
          failures: paged.page,
          totalItems: paged.total,
          ...(paged.nextCursor === undefined ? {} : { nextCursor: paged.nextCursor, hasMore: true as const }),
          ...caveats,
        };
      }

      const groups = new Map<string, { key: string; subject: StatsSubject; facts: RunFact[] }>();
      for (const fact of filteredFacts) {
        const subject: StatsSubject =
          fact.workflow === undefined ? { kind: "script", file: fact.file } : { kind: "workflow", id: fact.workflow };
        const key = subject.kind === "workflow" ? `w:${subject.id}` : `s:${subject.file}`;
        const group = groups.get(key) ?? { key, subject, facts: [] };
        group.facts.push(fact);
        groups.set(key, group);
      }
      const rows = [...groups.values()]
        .map((group) => ({ key: group.key, subject: group.subject, measures: this.measure(group.facts).measures }))
        .sort((a, b) => b.measures.runs - a.measures.runs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .map(({ subject, measures }) => ({ subject, measures }));

      const paged = paginateSlice(rows, {
        action: "workflow.stats",
        filterHash,
        limit,
        cursor: input.cursor,
      });

      return {
        scope: "all",
        section: "workflows",
        total: totalBundle.measures,
        workflows: paged.page,
        totalItems: paged.total,
        ...(paged.nextCursor === undefined ? {} : { nextCursor: paged.nextCursor, hasMore: true as const }),
        ...caveats,
      };
    }

    const id = input.id;
    const section: StatsSection = input.section ?? "versions";
    if (section === "workflows") {
      throw new ValidationError('section="workflows" cannot be combined with a single workflow id');
    }
    const mine = facts.filter((fact) => fact.workflow === id);
    const totalBundle = this.measure(mine);
    const filterHash = hashCursorFilter({
      scope: "workflow",
      id,
      section,
      compare: input.compare ?? null,
      since: input.since ?? null,
    });

    if (section === "runUsage") {
      const paged = paginateSlice(totalBundle.runUsage, {
        action: "workflow.stats",
        filterHash,
        limit,
        cursor: input.cursor,
      });
      return {
        scope: "workflow",
        id,
        section,
        total: totalBundle.measures,
        runUsage: paged.page,
        totalItems: paged.total,
        ...(paged.nextCursor === undefined ? {} : { nextCursor: paged.nextCursor, hasMore: true as const }),
        ...caveats,
      };
    }
    if (section === "agentCalls") {
      const paged = paginateSlice(totalBundle.agentCalls, {
        action: "workflow.stats",
        filterHash,
        limit,
        cursor: input.cursor,
      });
      return {
        scope: "workflow",
        id,
        section,
        total: totalBundle.measures,
        agentCalls: paged.page,
        totalItems: paged.total,
        ...(paged.nextCursor === undefined ? {} : { nextCursor: paged.nextCursor, hasMore: true as const }),
        ...caveats,
      };
    }
    if (section === "failures") {
      const paged = paginateSlice(totalBundle.failures, {
        action: "workflow.stats",
        filterHash,
        limit,
        cursor: input.cursor,
      });
      return {
        scope: "workflow",
        id,
        section,
        total: totalBundle.measures,
        failures: paged.page,
        totalItems: paged.total,
        ...(paged.nextCursor === undefined ? {} : { nextCursor: paged.nextCursor, hasMore: true as const }),
        ...caveats,
      };
    }

    const versionIds = input.compare ?? this.versionsOf(id).filter((version) => mine.some((fact) => fact.version === version));
    // Omit a redundant single-element `versions` array on default overview when it would duplicate `total`.
    if (input.compare === undefined && input.section === undefined && versionIds.length === 1) {
      return {
        scope: "workflow",
        id,
        section: "versions",
        total: totalBundle.measures,
        version: versionIds[0]!,
        totalVersions: 1,
        ...caveats,
      };
    }

    const allVersions: VersionStats[] = versionIds.map((version) => {
      const of = mine.filter((fact) => fact.version === version);
      const first = of[0];
      const last = of.at(-1);
      return {
        version,
        ...(first === undefined ? {} : { firstRunAt: first.requestedAt }),
        ...(last === undefined ? {} : { lastRunAt: last.requestedAt }),
        measures: this.measure(of).measures,
      };
    });

    const paged = paginateSlice(allVersions, {
      action: "workflow.stats",
      filterHash,
      limit,
      cursor: input.cursor,
    });

    return {
      scope: "workflow",
      id,
      section: "versions",
      total: totalBundle.measures,
      totalVersions: allVersions.length,
      versions: paged.page,
      totalItems: paged.total,
      ...(paged.nextCursor === undefined ? {} : { nextCursor: paged.nextCursor, hasMore: true as const }),
      ...caveats,
    };
  }

  private measure(facts: readonly RunFact[]): MeasuredBundle {
    const outcomes = { done: 0, failed: 0, cancelled: 0, paused: 0, running: 0 };
    const time = { agentMs: 0, humanMs: 0, askMs: 0, reverseMs: 0, timerMs: 0, otherMs: 0 };
    const durations: number[] = [];
    const failures = new Map<string | null, number>();
    const calls = new Map<string, { harness: string; model: string | null; calls: number; failed: number; ms: number; usage?: UsageTotals }>();
    const usageByKey = new Map<string, { harness: string; model: string | null; usage: UsageAccumulator }>();
    const totalUsage = new UsageAccumulator();
    const runUsageRaw: Array<{ run: RunId; requestedAt: number; usage: UsageTotals }> = [];
    let clean = 0;

    for (const fact of facts) {
      const bucketKey = fact.outcome === "superseded" ? "cancelled" : (fact.outcome ?? "running");
      outcomes[bucketKey] += 1;
      for (const phase of fact.failures) failures.set(phase ?? null, (failures.get(phase ?? null) ?? 0) + 1);
      const factUsage = fact.usage.snapshot();
      if (factUsage !== undefined) {
        totalUsage.addTotals(factUsage);
        runUsageRaw.push({ run: fact.run, requestedAt: fact.requestedAt, usage: factUsage });
      }
      for (const [session, bucket] of fact.turnsBySession) {
        for (const turn of bucket.turns) {
          const model = turn.model ?? this.modelOf.get(session) ?? null;
          const key = `${bucket.harness} ${model ?? ""}`;
          const entry = usageByKey.get(key) ?? { harness: bucket.harness, model, usage: new UsageAccumulator() };
          entry.usage.addTotals(turn.delta);
          usageByKey.set(key, entry);
        }
      }
      for (const call of fact.calls.values()) {
        const harness = call.harness ?? "unknown";
        const model = call.session === undefined ? null : (this.modelOf.get(call.session) ?? null);
        const key = `${harness} ${model ?? ""}`;
        const row = calls.get(key) ?? { harness, model, calls: 0, failed: 0, ms: 0 };
        row.calls += 1;
        row.failed += call.failed ? 1 : 0;
        row.ms += call.ms;
        calls.set(key, row);
      }
      if (fact.endedAt === undefined) continue;
      if (fact.outcome === "done" && !fact.human) clean += 1;
      const wall = fact.endedAt - fact.requestedAt;
      durations.push(wall);
      const agent = Math.max(0, fact.time.agent - fact.time.reverse);
      const human = fact.time.ask + fact.time.reverse;
      time.agentMs += agent;
      time.askMs += fact.time.ask;
      time.reverseMs += fact.time.reverse;
      time.humanMs += human;
      time.timerMs += fact.time.timer;
      time.otherMs += Math.max(0, wall - agent - human - fact.time.timer);
    }

    const consumedUsage = new Set<string>();
    const agentCalls: AgentCallStat[] = [...calls.entries()].map(([key, row]) => {
      const grouped = usageByKey.get(key)?.usage.snapshot();
      if (grouped !== undefined) consumedUsage.add(key);
      return {
        harness: row.harness,
        model: row.model,
        calls: row.calls,
        ...(row.failed > 0 ? { failed: row.failed } : {}),
        ...(row.ms > 0 ? { ms: row.ms } : {}),
        ...(grouped === undefined ? {} : { usage: grouped }),
      };
    });
    for (const [key, entry] of usageByKey) {
      if (consumedUsage.has(key)) continue;
      const grouped = entry.usage.snapshot();
      if (grouped !== undefined) {
        agentCalls.push({ harness: entry.harness, model: entry.model, calls: 0, usage: grouped });
      }
    }
    agentCalls.sort(
      (a, b) =>
        b.calls - a.calls ||
        (b.ms ?? 0) - (a.ms ?? 0) ||
        a.harness.localeCompare(b.harness) ||
        (a.model ?? "").localeCompare(b.model ?? ""),
    );

    const failureList: FailureStat[] = [...failures]
      .map(([phase, count]) => ({ phase, count }))
      .sort((a, b) => b.count - a.count || (a.phase ?? "").localeCompare(b.phase ?? ""));

    const runUsage: RunUsageStat[] = runUsageRaw
      .sort((a, b) => b.requestedAt - a.requestedAt || (b.run < a.run ? -1 : b.run > a.run ? 1 : 0))
      .map(({ run, usage }) => ({ run, usage }));

    const compactOutcomes: CompactOutcomes = {
      ...(outcomes.done > 0 ? { done: outcomes.done } : {}),
      ...(outcomes.failed > 0 ? { failed: outcomes.failed } : {}),
      ...(outcomes.cancelled > 0 ? { cancelled: outcomes.cancelled } : {}),
      ...(outcomes.paused > 0 ? { paused: outcomes.paused } : {}),
      ...(outcomes.running > 0 ? { running: outcomes.running } : {}),
    };

    const compactTime: CompactTime = {
      ...(time.agentMs > 0 ? { agentMs: time.agentMs } : {}),
      ...(time.humanMs > 0 ? { humanMs: time.humanMs } : {}),
      ...(time.askMs > 0 ? { askMs: time.askMs } : {}),
      ...(time.reverseMs > 0 ? { reverseMs: time.reverseMs } : {}),
      ...(time.timerMs > 0 ? { timerMs: time.timerMs } : {}),
      ...(time.otherMs > 0 ? { otherMs: time.otherMs } : {}),
    };

    const ended = outcomes.done + outcomes.failed + outcomes.cancelled;
    const aggregatedUsage = totalUsage.snapshot();

    const measures: Measures = {
      runs: facts.length,
      outcomes: compactOutcomes,
      clean,
      cleanRate: ended === 0 ? null : clean / ended,
      ...(durations.length === 0 ? {} : { duration: spreadOf(durations) }),
      ...(Object.keys(compactTime).length === 0 ? {} : { time: compactTime }),
      ...(failureList.length === 0 ? {} : { failures: failureList }),
      ...(agentCalls.length === 0 ? {} : { agentCalls }),
      ...(aggregatedUsage === undefined ? {} : { usage: aggregatedUsage }),
    };

    return { measures, runUsage, agentCalls, failures: failureList };
  }
}

function spreadOf(values: number[]): Spread {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (share: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)] ?? 0;
  return { n: sorted.length, p50: at(0.5), p90: at(0.9), max: sorted.at(-1) ?? 0 };
}
