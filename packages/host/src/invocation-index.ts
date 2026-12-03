// Pure journal-driven invocation reducer (`InvocationIndex`) and in-memory execution queue
// (`RunQueue`).
//
// `InvocationIndex` folds committed core records synchronously inside `publish()` and rebuilds
// from the journal on startup without re-executing waiting invocations. It owns:
// - unfinished invocations, their latest state, version (including moves), and open wait intents;
// - subscription capacity slots (held from admission until `done`);
// - wait lookup index (`waitIndex` and `waitFields`) for currently parked `waiting` invocations.
//
// `RunQueue` tracks only invocations currently executing in this process (`again`, `woken`,
// `stepsCancelled`, `cancelling`). It never schedules an invocation whose latest state is `done`
// and guarantees `cancelling` is cleared across every exit path.

import { z } from "zod";

import {
  CORE_TYPES,
  WAIT_ACTION,
  attemptRecordId,
  recordId,
  recordTypeName,
} from "@niwa-labs/core";
import type {
  HandlerId,
  InvocationId,
  InvocationState,
  Journal,
  PluginVersion,
  RecordId,
  RecordTypeName,
  Seq,
  StepKey,
  StoredRecord,
  WaitKey,
} from "@niwa-labs/core";
import { invocationId, stepKey } from "@niwa-labs/core/journal";
import { pluginVersion } from "@niwa-labs/plugin";
import type { SubscriptionKey } from "@niwa-labs/plugin";

function handlerIdOf(value: string): HandlerId {
  return value as HandlerId;
}

/** What the core wrote into an admitted record that the host reads back. */
export const AdmittedData = z.object({
  handler: z.string().includes("/"),
  record: z.string(),
  pluginVersion: z.string().min(1),
  keyed: z.object({ key: z.union([z.string(), z.number()]), cursor: z.number().int().nonnegative() }).optional(),
});

export const StateData = z.object({
  invocation: z.string(),
  state: z.string(),
  reason: z.string().optional(),
  key: z.string().optional(),
  choices: z.array(z.string()).optional(),
});

export const MovedData = z.object({
  invocation: z.string().optional(),
  to: z.string().min(1),
});

export const IntentData = z.object({
  invocation: z.string().optional(),
  key: z.string().optional(),
  action: z.string(),
  input: z
    .object({
      type: z.string().optional(),
      types: z.array(z.string()).optional(),
      // A key that does not parse is no key: the wait is indexed by its type alone, which wakes
      // it for more records than it needs but never for fewer. Failing the whole intent instead
      // would drop the wait from the index and lose its wake.
      key: z.object({ field: z.string(), equals: z.string() }).optional().catch(undefined),
    })
    .optional(),
});

const OutcomeRefData = z.object({
  invocation: z.string(),
  key: z.string(),
});

/** One invocation the host has to run, as its admitted record (and any moves) says. */
export interface RunSpec {
  readonly invocation: InvocationId;
  readonly handlerId: HandlerId;
  readonly record: StoredRecord;
  readonly version: PluginVersion;
  /** The key selected at admission, kept through waits, pauses and replay. */
  readonly key: SubscriptionKey | undefined;
}

/** The occupied places of a subscription, including numeric admissions with no key. */
export interface ActiveSubscription {
  size: number;
  readonly keys: Map<SubscriptionKey | undefined, number>;
}

/** One thing a waiting invocation waits for: a record type, and the key a record of it must carry. */
export interface WaitSlot {
  readonly type: RecordTypeName;
  readonly key: WaitKey | undefined;
}

/** The index slot a wait sits in: its type alone, or the type with the field and value of its key. */
function indexSlot(type: RecordTypeName, key: WaitKey | undefined): string {
  return key === undefined ? type : JSON.stringify([type, key.field, key.equals]);
}

/** What a step intent waits for: nothing when it is not a wait, else each type under its key. */
export function slotsOf(intent: z.infer<typeof IntentData>): WaitSlot[] {
  if (intent.action !== WAIT_ACTION || intent.input === undefined) return [];
  const { type, types, key } = intent.input;
  return (types ?? (type === undefined ? [] : [type])).map((name) => ({ type: recordTypeName(name), key }));
}

/** The live state of one unfinished invocation tracked by `InvocationIndex`. */
export interface InvocationEntry {
  spec: RunSpec;
  state: InvocationState;
  reason?: string;
  /** Sequence number of the latest `niwa.invocation.state` record for this invocation. */
  stateSeq?: Seq;
  /** Open `niwa.wait` step intents (no outcome yet), keyed by step key. */
  readonly openWaits: Map<StepKey, readonly WaitSlot[]>;
  /** Wait slots currently indexed in `waitIndex` and `waitFields` for this invocation. */
  parkedSlots: readonly WaitSlot[];
  /** Whether this invocation currently holds a capacity slot in its subscription. */
  held: boolean;
}

/**
 * Deterministic reducer of committed invocation records.
 *
 * Keeps subscription capacity slots, open waits, and the wait lookup index in one place so they
 * can never drift out of sync with the journal.
 */
export class InvocationIndex {
  private readonly entries = new Map<InvocationId, InvocationEntry>();
  private readonly done = new Set<InvocationId>();
  private readonly active = new Map<HandlerId, ActiveSubscription>();
  private readonly waitIndex = new Map<string, Set<InvocationId>>();
  private readonly waitFields = new Map<RecordTypeName, Map<string, number>>();

  clear(): void {
    this.entries.clear();
    this.done.clear();
    this.active.clear();
    this.waitIndex.clear();
    this.waitFields.clear();
  }

  get(invocation: InvocationId): InvocationEntry | undefined {
    return this.entries.get(invocation);
  }

  isDone(invocation: InvocationId): boolean {
    return this.done.has(invocation);
  }

  activeOf(handlerId: HandlerId): ActiveSubscription | undefined {
    return this.active.get(handlerId);
  }

  /** All unfinished entries currently tracked. */
  unfinished(): IterableIterator<InvocationEntry> {
    return this.entries.values();
  }

  /** Deduplicated wait slots from all currently open `niwa.wait` intents of an invocation. */
  openSlotsOf(invocation: InvocationId): readonly WaitSlot[] {
    const entry = this.entries.get(invocation);
    if (entry === undefined) return [];
    const unique = new Map<string, WaitSlot>();
    for (const slots of entry.openWaits.values()) {
      for (const slot of slots) unique.set(indexSlot(slot.type, slot.key), slot);
    }
    return [...unique.values()];
  }

  /** Step keys of all currently open `niwa.wait` intents of an invocation. */
  openWaitKeysOf(invocation: InvocationId): readonly StepKey[] {
    const entry = this.entries.get(invocation);
    return entry === undefined ? [] : [...entry.openWaits.keys()];
  }

  /**
   * Rebuild the index from the journal at startup without scheduling or re-executing handlers.
   * Returns all unfinished entries so the host can park waiting ones and schedule the rest.
   */
  rebuild(journal: Journal): InvocationEntry[] {
    this.clear();
    const states = new Map<string, { state: string; reason?: string; seq: Seq }>();
    for (const row of journal.find({ type: CORE_TYPES.invocationState })) {
      const parsed = StateData.safeParse(row.data);
      if (parsed.success) {
        states.set(parsed.data.invocation, {
          state: parsed.data.state,
          ...(parsed.data.reason === undefined ? {} : { reason: parsed.data.reason }),
          seq: row.seq,
        });
      }
    }
    const moved = new Map<string, PluginVersion>();
    for (const row of journal.find({ type: CORE_TYPES.invocationMoved })) {
      const parsed = MovedData.safeParse(row.data);
      if (parsed.success && parsed.data.invocation !== undefined) {
        moved.set(parsed.data.invocation, pluginVersion(parsed.data.to));
      }
    }
    const unfinished: InvocationEntry[] = [];
    for (const row of journal.find({ type: CORE_TYPES.invocationAdmitted })) {
      const last = states.get(row.id);
      if (last?.state === "done") {
        this.done.add(String(row.id) as InvocationId);
        continue;
      }
      const admitted = AdmittedData.safeParse(row.data);
      if (!admitted.success) continue;
      const woken = journal.get(recordId(admitted.data.record));
      if (woken === undefined) continue;
      const handler = handlerIdOf(admitted.data.handler);
      const id = invocationId(handler, woken.id);
      const version = moved.get(id) ?? pluginVersion(admitted.data.pluginVersion);
      const spec: RunSpec = {
        invocation: id,
        handlerId: handler,
        record: woken,
        version,
        key: admitted.data.keyed?.key,
      };
      const entry: InvocationEntry = {
        spec,
        state: (last?.state as InvocationState | undefined) ?? "admitted",
        ...(last?.reason === undefined ? {} : { reason: last.reason }),
        ...(last?.seq === undefined ? {} : { stateSeq: last.seq }),
        openWaits: new Map(),
        parkedSlots: [],
        held: false,
      };
      // Collect open `niwa.wait` intents directly from the journal.
      for (const intent of journal.find({ type: CORE_TYPES.stepIntent, field: "invocation", equals: id })) {
        const parsed = IntentData.safeParse(intent.data);
        if (!parsed.success || parsed.data.key === undefined) continue;
        const slots = slotsOf(parsed.data);
        if (slots.length === 0) continue;
        const key = stepKey(parsed.data.key);
        if (journal.get(attemptRecordId(id, key, 0, "outcome")) !== undefined) continue;
        entry.openWaits.set(key, slots);
      }
      this.entries.set(id, entry);
      this.hold(entry);
      unfinished.push(entry);
    }
    return unfinished;
  }

  /**
   * Fold one committed record synchronously inside `publish()`.
   * Returns `{ releasedSlot: true }` when a subscription capacity slot was freed.
   */
  fold(record: StoredRecord, resolveRecord: (id: RecordId) => StoredRecord | undefined): { releasedSlot: boolean } {
    switch (record.type) {
      case CORE_TYPES.invocationAdmitted: {
        const id = String(record.id) as InvocationId;
        if (this.done.has(id) || this.entries.has(id)) return { releasedSlot: false };
        const parsed = AdmittedData.safeParse(record.data);
        if (!parsed.success) return { releasedSlot: false };
        const woken = resolveRecord(recordId(parsed.data.record));
        if (woken === undefined) return { releasedSlot: false };
        const handler = handlerIdOf(parsed.data.handler);
        const entry: InvocationEntry = {
          spec: {
            invocation: invocationId(handler, woken.id),
            handlerId: handler,
            record: woken,
            version: pluginVersion(parsed.data.pluginVersion),
            key: parsed.data.keyed?.key,
          },
          state: "admitted",
          openWaits: new Map(),
          parkedSlots: [],
          held: false,
        };
        this.entries.set(entry.spec.invocation, entry);
        this.hold(entry);
        return { releasedSlot: false };
      }

      case CORE_TYPES.invocationMoved: {
        const parsed = MovedData.safeParse(record.data);
        if (!parsed.success || parsed.data.invocation === undefined) return { releasedSlot: false };
        const entry = this.entries.get(parsed.data.invocation as InvocationId);
        if (entry === undefined) return { releasedSlot: false };
        entry.spec = { ...entry.spec, version: pluginVersion(parsed.data.to) };
        this.unpark(entry);
        return { releasedSlot: false };
      }

      case CORE_TYPES.stepIntent: {
        const parsed = IntentData.safeParse(record.data);
        if (!parsed.success || parsed.data.invocation === undefined || parsed.data.key === undefined) {
          return { releasedSlot: false };
        }
        const slots = slotsOf(parsed.data);
        if (slots.length === 0) return { releasedSlot: false };
        const entry = this.entries.get(parsed.data.invocation as InvocationId);
        if (entry === undefined) return { releasedSlot: false };
        entry.openWaits.set(stepKey(parsed.data.key), slots);
        // Late parallel wait intent written after the invocation already entered "waiting" (`parkLate`).
        if (entry.state === "waiting") this.indexSlots(entry, slots);
        return { releasedSlot: false };
      }

      case CORE_TYPES.stepOutcome: {
        const parsed = OutcomeRefData.safeParse(record.data);
        if (!parsed.success) return { releasedSlot: false };
        const entry = this.entries.get(parsed.data.invocation as InvocationId);
        if (entry === undefined) return { releasedSlot: false };
        if (entry.openWaits.delete(stepKey(parsed.data.key)) && entry.parkedSlots.length > 0) {
          this.unpark(entry);
          if (entry.state === "waiting") this.parkEntry(entry);
        }
        return { releasedSlot: false };
      }

      case CORE_TYPES.invocationState: {
        const parsed = StateData.safeParse(record.data);
        if (!parsed.success) return { releasedSlot: false };
        const id = parsed.data.invocation as InvocationId;
        const state = parsed.data.state as InvocationState;
        const entry = this.entries.get(id);
        if (state === "done") {
          this.done.add(id);
          if (entry === undefined) return { releasedSlot: false };
          entry.state = "done";
          entry.reason = parsed.data.reason;
          entry.stateSeq = record.seq;
          this.unpark(entry);
          const releasedSlot = this.release(entry);
          this.entries.delete(id);
          return { releasedSlot };
        }
        if (entry === undefined) return { releasedSlot: false };
        entry.state = state;
        entry.reason = parsed.data.reason;
        entry.stateSeq = record.seq;
        if (state === "waiting") this.parkEntry(entry);
        else this.unpark(entry);
        return { releasedSlot: false };
      }

      default:
        return { releasedSlot: false };
    }
  }

  /**
   * Ensure a `waiting` invocation's open wait slots are indexed (used on startup restore and after
   * a quiet wake where no `niwa.invocation.state` record was written).
   */
  park(invocation: InvocationId): readonly WaitSlot[] {
    const entry = this.entries.get(invocation);
    if (entry === undefined || entry.state !== "waiting") return [];
    this.parkEntry(entry);
    return entry.parkedSlots;
  }

  /** Remove an invocation's wait slots from the lookup index (it is running, moved, or woken). */
  unparkById(invocation: InvocationId): void {
    const entry = this.entries.get(invocation);
    if (entry !== undefined) this.unpark(entry);
  }

  /** Clear wait lookup structures on host close. */
  clearWaits(): void {
    for (const entry of this.entries.values()) entry.parkedSlots = [];
    this.waitIndex.clear();
    this.waitFields.clear();
  }

  /** The parked waiting invocations a record can wake: unkeyed waiters on its type, plus matching keyed waiters. */
  waitersOf(record: StoredRecord): RunSpec[] {
    const ids = new Set<InvocationId>(this.waitIndex.get(indexSlot(record.type, undefined)));
    const data = record.data as Record<string, unknown> | null;
    for (const field of this.waitFields.get(record.type)?.keys() ?? []) {
      const value = data?.[field];
      if (typeof value !== "string") continue;
      for (const id of this.waitIndex.get(indexSlot(record.type, { field, equals: value })) ?? []) ids.add(id);
    }
    const specs: RunSpec[] = [];
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry !== undefined && entry.state === "waiting") specs.push(entry.spec);
    }
    return specs;
  }

  private hold(entry: InvocationEntry): void {
    if (entry.held) return;
    entry.held = true;
    const { handlerId: id, key } = entry.spec;
    const sub: ActiveSubscription = this.active.get(id) ?? { size: 0, keys: new Map() };
    sub.size++;
    sub.keys.set(key, (sub.keys.get(key) ?? 0) + 1);
    this.active.set(id, sub);
  }

  private release(entry: InvocationEntry): boolean {
    if (!entry.held) return false;
    entry.held = false;
    const { handlerId: id, key } = entry.spec;
    const sub = this.active.get(id);
    if (sub === undefined) return false;
    const count = sub.keys.get(key);
    if (count === undefined || count <= 1) sub.keys.delete(key);
    else sub.keys.set(key, count - 1);
    if (--sub.size <= 0) this.active.delete(id);
    return true;
  }

  private parkEntry(entry: InvocationEntry): void {
    const slots = this.openSlotsOf(entry.spec.invocation);
    if (slots.length === 0) return;
    this.indexSlots(entry, slots);
  }

  private indexSlots(entry: InvocationEntry, added: readonly WaitSlot[]): void {
    const known = new Set(entry.parkedSlots.map((slot) => indexSlot(slot.type, slot.key)));
    const fresh = added.filter((slot) => {
      const name = indexSlot(slot.type, slot.key);
      if (known.has(name)) return false;
      known.add(name);
      return true;
    });
    if (fresh.length === 0) return;
    entry.parkedSlots = [...entry.parkedSlots, ...fresh];
    for (const { type, key } of fresh) {
      const slot = indexSlot(type, key);
      const set = this.waitIndex.get(slot) ?? new Set<InvocationId>();
      set.add(entry.spec.invocation);
      this.waitIndex.set(slot, set);
      if (key === undefined) continue;
      const fields = this.waitFields.get(type) ?? new Map<string, number>();
      fields.set(key.field, (fields.get(key.field) ?? 0) + 1);
      this.waitFields.set(type, fields);
    }
  }

  private unpark(entry: InvocationEntry): void {
    if (entry.parkedSlots.length === 0) return;
    const slots = entry.parkedSlots;
    entry.parkedSlots = [];
    for (const { type, key } of slots) {
      const slot = indexSlot(type, key);
      const set = this.waitIndex.get(slot);
      set?.delete(entry.spec.invocation);
      if (set?.size === 0) this.waitIndex.delete(slot);
      if (key === undefined) continue;
      const fields = this.waitFields.get(type);
      const left = (fields?.get(key.field) ?? 1) - 1;
      if (left > 0) fields?.set(key.field, left);
      else fields?.delete(key.field);
      if (fields?.size === 0) this.waitFields.delete(type);
    }
  }
}

/** Per-invocation in-flight execution state tracked by `RunQueue`. */
interface RunTask {
  spec: RunSpec;
  again: boolean;
  woken: boolean;
  stepsCancelled: boolean;
  cancelling: boolean;
}

/**
 * Small in-memory execution queue for currently running invocations.
 *
 * Ensures one invocation never runs concurrently with itself, never schedules an invocation that
 * is already `done` or cancelling, and always clears `cancelling` across every exit path.
 */
export class RunQueue {
  private readonly tasks = new Map<InvocationId, RunTask>();

  isRunning(invocation: InvocationId): boolean {
    return this.tasks.has(invocation);
  }

  isCancelling(invocation: InvocationId): boolean {
    return this.tasks.get(invocation)?.cancelling === true;
  }

  willRunAgain(invocation: InvocationId): boolean {
    return this.tasks.get(invocation)?.again === true;
  }

  /** Record that `niwa.invocation.cancel-steps` ran while this invocation was executing. */
  markStepsCancelled(invocation: InvocationId): boolean {
    const task = this.tasks.get(invocation);
    if (task === undefined) return false;
    task.stepsCancelled = true;
    return true;
  }

  /** Consume and clear the `stepsCancelled` flag. */
  consumeStepsCancelled(invocation: InvocationId): boolean {
    const task = this.tasks.get(invocation);
    if (task === undefined || !task.stepsCancelled) return false;
    task.stepsCancelled = false;
    return true;
  }

  /** Record that `niwa.invocation.cancel` ran while this invocation was executing. */
  markCancelling(invocation: InvocationId): boolean {
    const task = this.tasks.get(invocation);
    if (task === undefined) return false;
    task.cancelling = true;
    task.again = false;
    return true;
  }

  /**
   * Schedule an invocation to run, or run once more after its current run finishes.
   * Refuses to schedule an invocation whose latest state is `done` or that is cancelling.
   */
  schedule(
    spec: RunSpec,
    woken: boolean,
    opts: {
      readonly isDone: (id: InvocationId) => boolean;
      readonly isOpen: () => boolean;
      readonly run: (spec: RunSpec, woken: boolean) => Promise<void>;
    },
  ): void {
    if (opts.isDone(spec.invocation)) return;
    const existing = this.tasks.get(spec.invocation);
    if (existing !== undefined) {
      if (existing.cancelling) return;
      existing.spec = spec;
      // The run that follows is a wake only when everything that asked for it was one.
      existing.woken = existing.again ? existing.woken && woken : woken;
      existing.again = true;
      return;
    }
    const task: RunTask = { spec, again: false, woken, stepsCancelled: false, cancelling: false };
    this.tasks.set(spec.invocation, task);
    void (async () => {
      // Not inside the call that scheduled it: that call may be in the middle of a commit.
      await Promise.resolve();
      try {
        do {
          task.again = false;
          const runWoken = task.woken;
          task.woken = false;
          if (opts.isDone(task.spec.invocation)) break;
          await opts.run(task.spec, runWoken);
        } while (task.again && !task.cancelling && opts.isOpen() && !opts.isDone(task.spec.invocation));
      } finally {
        task.cancelling = false;
        task.stepsCancelled = false;
        this.tasks.delete(spec.invocation);
      }
    })();
  }
}
