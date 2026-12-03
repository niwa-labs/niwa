/**
 * `workflow.stats`: how the workflows did, folded from the journal.
 *
 * Nothing is written: the fold lives in memory, reads the journal by `seq` and catches up before
 * each answer, so a restart folds it again.
 */

import { IdText, WAIT_ACTION, actionRef, seq } from "@niwa-labs/core";
import type { JournalReader, RecordTypeName, Seq, StoredRecord } from "@niwa-labs/core";
import { UsageAccumulator, UsageTotalsSchema } from "@niwa-labs/harness";
import type { UsageTotals } from "@niwa-labs/harness";
import { requestAsk } from "@niwa-labs/requests/records";
import { SessionModel, SessionReverseAnswered, SessionReverseAsked, SessionReverseCancelled, SessionStarted, SessionTransferred, SessionTurnEnded, sessionStart } from "@niwa-labs/sessions/records";
import { z } from "zod";

import { SLEEP_NAME } from "./bridge.ts";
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

export { UsageTotalsSchema };
export type { UsageTotals };

/** The share of runs that ended `done` with no human input, or null when no run ended. */
const Rate = z.number().min(0).max(1).nullable();

/** A spread of durations in milliseconds. */
export const Spread = z.object({ n: z.number().int(), p50: z.number(), p90: z.number(), max: z.number() });
export type Spread = z.infer<typeof Spread>;

/** What the runs of a workflow, or of one version of it, came to. */
export const Measures = z.object({
  runs: z.number().int(),
  outcomes: z.object({
    done: z.number().int(),
    failed: z.number().int(),
    cancelled: z.number().int(),
    paused: z.number().int(),
    running: z.number().int(),
  }),
  /** The runs that ended `done` with no question to a human, no answered pause and no permission asked of the starter. */
  clean: z.number().int(),
  /** `clean` over the runs that ended (done, failed, cancelled). */
  cleanRate: Rate,
  /** From the request of a run to its end, over the runs that ended. Absent when none ended. */
  duration: Spread.optional(),
  /** Where the time of the runs that ended went, summed. `other` is what the rest leaves of the wall time. */
  time: z.object({
    agentMs: z.number(),
    humanMs: z.number(),
    /** Of `humanMs`: the questions of the script (`ask`). */
    askMs: z.number(),
    /** Of `humanMs`: what the sessions asked their starter (permissions, questions). */
    reverseMs: z.number(),
    timerMs: z.number(),
    otherMs: z.number(),
  }),
  /** The steps that failed and paused a run, and the runs that ended `failed`, by the phase the run was in. */
  failures: z.array(z.object({ phase: z.string().nullable(), count: z.number().int() })),
  /** The `ask()` calls, by harness and the model the session ran (null until the harness named it). */
  agentCalls: z.array(
    z.object({
      harness: z.string(),
      model: z.string().nullable(),
      calls: z.number().int(),
      failed: z.number().int(),
      ms: z.number(),
      usage: UsageTotalsSchema.optional(),
    }),
  ),
  /** Token, cache, and USD spend totals across turns of these runs that reported usage. Absent when none did. */
  usage: UsageTotalsSchema.optional(),
  /** Token, cache, and USD spend totals per run, for runs whose turns reported usage. Absent when none did. */
  runUsage: z.array(z.object({ run: RunId, usage: UsageTotalsSchema })).optional(),
});
export type Measures = z.infer<typeof Measures>;

/** What a row of the general view is about: a registered workflow, or a script file run without registration. */
export const StatsSubject = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("workflow"), id: WorkflowId }),
  z.object({ kind: z.literal("script"), file: z.string() }),
]);
export type StatsSubject = z.infer<typeof StatsSubject>;

/** The measures of one version of a workflow, with when its runs were asked for. */
export const VersionStats = z.object({
  version: WorkflowVersion,
  /** Absent for a version `compare` named that has no runs. */
  firstRunAt: z.number().int().optional(),
  lastRunAt: z.number().int().optional(),
  measures: Measures,
});
export type VersionStats = z.infer<typeof VersionStats>;

export const StatsInput = z.object({
  /** One registered workflow, by its id or a text that names it. Absent: every workflow. */
  id: IdText.optional(),
  /** With `id`: only these two versions (a version or a unique start of one), in this order. */
  compare: z.tuple([z.string().min(1), z.string().min(1)]).optional(),
  /** Only the runs asked for at or after this moment, in milliseconds since the epoch. */
  since: z.number().int().nonnegative().optional(),
});
export type StatsInput = z.infer<typeof StatsInput>;

export const StatsOutput = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("all"),
    total: Measures,
    workflows: z.array(z.object({ subject: StatsSubject, measures: Measures })),
    caveats: z.array(z.string()),
  }),
  z.object({
    scope: z.literal("workflow"),
    id: WorkflowId,
    total: Measures,
    /** The versions that ran, the earliest first; with `compare`, the two it names. */
    versions: z.array(VersionStats),
    caveats: z.array(z.string()),
  }),
]);
export type StatsOutput = z.infer<typeof StatsOutput>;

export const workflowStats = actionRef("workflow.stats", {
  description:
    "How the workflows did, from the journal: runs, outcomes (done, failed, cancelled, paused, running), durations, the time split between agents, humans (questions, permissions), timers and the rest, failures by phase, agent calls by harness and model, and the clean rate (done with no human input). Without id every workflow; with id one workflow version by version (a version is the hash of its code), or the two versions `compare` names. `since` keeps the runs asked for from then on.",
  input: StatsInput,
  output: StatsOutput,
});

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

/** The fold over the journal: run facts by run, and what links steps and sessions to them. */
export class StatsFold {
  private next: Seq = seq(0);
  private readonly runs = new Map<string, RunFact>();
  private readonly stepStarts = new Map<string, { at: number; action: string; input: unknown }>();
  private readonly runOfSession = new Map<string, RunFact>();
  private readonly harnessOfSession = new Map<string, string>();
  private readonly sessionUsage = new Map<string, UsageAccumulator>();
  private readonly modelOf = new Map<string, string>();
  private readonly reverseAsked = new Map<string, { at: number; session: string }>();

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
          this.stepStarts.set(`${data.run}\0${data.key}\0${String(data.attempt)}`, { at, action: data.action, input: data.input });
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
            const harness =
              started.action.startsWith(`${sessionStart.name}.`)
                ? started.action.slice(sessionStart.name.length + 1)
                : typeof (started.input as { harness?: unknown } | null)?.harness === "string"
                  ? ((started.input as { harness: string }).harness)
                  : call.harness;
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
        return;
      }
      case SessionModel.name: {
        const data = SessionModel.schema.parse(row.data);
        this.modelOf.set(data.session, data.model);
        return;
      }
      case SessionTurnEnded.name: {
        const data = SessionTurnEnded.schema.parse(row.data);
        if (data.usage === undefined) return;
        const acc = this.sessionUsage.get(data.session) ?? new UsageAccumulator();
        this.sessionUsage.set(data.session, acc);
        const delta = acc.add(data.session, data.usage);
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

  answer(input: { id?: WorkflowId; compare?: readonly [WorkflowVersion, WorkflowVersion]; since?: number }): StatsOutput {
    const facts = this.factsSince(input.since);
    if (input.id === undefined) {
      const groups = new Map<string, { subject: StatsSubject; facts: RunFact[] }>();
      for (const fact of facts) {
        const subject: StatsSubject = fact.workflow === undefined ? { kind: "script", file: fact.file } : { kind: "workflow", id: fact.workflow };
        const key = subject.kind === "workflow" ? subject.id : `file ${subject.file}`;
        const group = groups.get(key) ?? { subject, facts: [] };
        group.facts.push(fact);
        groups.set(key, group);
      }
      return {
        scope: "all",
        total: this.measure(facts),
        workflows: [...groups.values()].map((group) => ({ subject: group.subject, measures: this.measure(group.facts) })),
        caveats: [...CAVEATS],
      };
    }
    const id = input.id;
    const mine = facts.filter((fact) => fact.workflow === id);
    const versions = input.compare ?? this.versionsOf(id).filter((version) => mine.some((fact) => fact.version === version));
    return {
      scope: "workflow",
      id,
      total: this.measure(mine),
      versions: versions.map((version) => {
        const of = mine.filter((fact) => fact.version === version);
        const first = of[0];
        const last = of.at(-1);
        return {
          version,
          ...(first === undefined ? {} : { firstRunAt: first.requestedAt }),
          ...(last === undefined ? {} : { lastRunAt: last.requestedAt }),
          measures: this.measure(of),
        };
      }),
      caveats: [...CAVEATS],
    };
  }

  private measure(facts: readonly RunFact[]): Measures {
    const outcomes = { done: 0, failed: 0, cancelled: 0, paused: 0, running: 0 };
    const time = { agentMs: 0, humanMs: 0, askMs: 0, reverseMs: 0, timerMs: 0, otherMs: 0 };
    const durations: number[] = [];
    const failures = new Map<string | null, number>();
    const calls = new Map<string, { harness: string; model: string | null; calls: number; failed: number; ms: number; usage?: UsageTotals }>();
    const usageByKey = new Map<string, { harness: string; model: string | null; usage: UsageAccumulator }>();
    const totalUsage = new UsageAccumulator();
    const runUsage: Array<{ run: RunId; usage: UsageTotals }> = [];
    let clean = 0;
    for (const fact of facts) {
      const bucketKey = fact.outcome === "superseded" ? "cancelled" : (fact.outcome ?? "running");
      outcomes[bucketKey] += 1;
      for (const phase of fact.failures) failures.set(phase ?? null, (failures.get(phase ?? null) ?? 0) + 1);
      const factUsage = fact.usage.snapshot();
      if (factUsage !== undefined) {
        totalUsage.addTotals(factUsage);
        runUsage.push({ run: fact.run, usage: factUsage });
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
    const agentCalls = [...calls.entries()].map(([key, row]) => {
      const grouped = usageByKey.get(key)?.usage.snapshot();
      if (grouped !== undefined) {
        consumedUsage.add(key);
        return { ...row, usage: grouped };
      }
      return row;
    });
    for (const [key, entry] of usageByKey) {
      if (consumedUsage.has(key)) continue;
      const grouped = entry.usage.snapshot();
      if (grouped !== undefined) {
        agentCalls.push({ harness: entry.harness, model: entry.model, calls: 0, failed: 0, ms: 0, usage: grouped });
      }
    }
    const ended = outcomes.done + outcomes.failed + outcomes.cancelled;
    const aggregatedUsage = totalUsage.snapshot();
    return {
      runs: facts.length,
      outcomes,
      clean,
      cleanRate: ended === 0 ? null : clean / ended,
      ...(durations.length === 0 ? {} : { duration: spreadOf(durations) }),
      time,
      failures: [...failures].map(([phase, count]) => ({ phase, count })),
      agentCalls,
      ...(aggregatedUsage === undefined ? {} : { usage: aggregatedUsage }),
      ...(runUsage.length === 0 ? {} : { runUsage }),
    };
  }
}

function spreadOf(values: number[]): Spread {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (share: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)] ?? 0;
  return { n: sorted.length, p50: at(0.5), p90: at(0.9), max: sorted.at(-1) ?? 0 };
}
