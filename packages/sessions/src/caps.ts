/**
 * The ceiling of a harness: how many of its sessions may run a turn at once on this host.
 *
 * A session holds a slot while it runs a turn: from the moment a start, a send or an ask into it is
 * let through until its turn ends or the session detaches/ends. A session that sleeps between turns
 * holds nothing, and neither does one this host does not follow or a turn from an earlier host process.
 * A session counts once however many calls go into it, and a call into a session that holds a slot
 * already is let through: it joins that session's queue, not the harness's. Running state is read
 * from the indexed Drizzle `sessions` table (`isRunning`) with zero journal scans; only calls on
 * their way to the harness are tracked in memory until the turn transition commits.
 *
 * A call over the ceiling waits until a slot is free, in the order nothing promises.
 */

import type { DeliveryReceipt } from "@niwa-labs/harness";

import type { SessionRef } from "./identity.ts";

/** How long a waiting call sleeps before it looks again when nothing notifies it. */
const LOOK_AGAIN_MS = 1000;

/** A slot that was let through: told the session its call reached, and let go when the call is over. */
export interface Slot {
  /** The call reached a session: a turn that the receipt says began or waits holds the slot until it ends. */
  reached(ref: SessionRef, receipt: DeliveryReceipt | undefined): void;
  /** The call is over, or began no turn: the slot is free. */
  release(): void;
}

export interface CapsDeps {
  readonly untilCommit: (ms: number) => Promise<void>;
  /** The sessions this host follows now. */
  readonly followed: () => Iterable<SessionRef>;
  /** The harness a session is of. */
  readonly harnessOf: (ref: SessionRef) => string;
  /** Indexed check (Drizzle `sessions` table): is `ref` currently running a turn in this host process? */
  readonly isRunning: (ref: SessionRef) => boolean;
  /** Monotonic per-session life generation incremented whenever a turn starts/ends or the session detaches/ends. */
  readonly turnVersion: (ref: SessionRef) => number;
}

const FREE: Slot = { reached() {}, release() {} };

/** The ceilings of the harnesses that have one, and the slots their sessions hold. */
export class HarnessCaps {
  /** The starts let through that have not named a session yet, by harness. */
  readonly #going = new Map<string, number>();
  /** The calls into a session that are going now, by session. */
  readonly #into = new Map<SessionRef, number>();
  /** The sessions a call reached whose turn transition has not committed yet, with the life version at admit time. */
  readonly #reached = new Map<SessionRef, number>();
  /** Wakes the calls that wait when a slot is let go or a turn settles. */
  #wake: () => void = () => {};
  #woken = new Promise<void>((resolve) => {
    this.#wake = resolve;
  });

  constructor(
    private readonly caps: Readonly<Record<string, number>>,
    private readonly deps: CapsDeps,
  ) {
    for (const [harness, cap] of Object.entries(caps)) {
      if (!Number.isInteger(cap) || cap < 1) {
        throw new TypeError(`the ceiling of harness "${harness}" must be a whole number of at least 1, got ${String(cap)}`);
      }
    }
  }

  /** Configured ceiling for a harness, if any. */
  capOf(harness: string): number | undefined {
    return this.caps[harness];
  }

  /** Wake any callers waiting for a slot (e.g. when a turn ends or a session detaches/ends). */
  notify(): void {
    const wake = this.#wake;
    this.#woken = new Promise<void>((resolve) => {
      this.#wake = resolve;
    });
    wake();
  }

  /**
   * Non-blocking slot admission: returns a Slot immediately if a slot is available (or no ceiling
   * is configured), or `undefined` without waiting if the harness is currently at capacity.
   */
  tryAdmit(harness: string, into?: SessionRef): Slot | undefined {
    const cap = this.caps[harness];
    if (cap === undefined) return FREE;
    const busy = this.#busy(harness);
    if (!((into !== undefined && busy.sessions.has(into)) || busy.count < cap)) return undefined;
    return this.#takeSlot(harness, into);
  }

  /**
   * Waits for a slot of the harness and takes it: for a new session, or for the session `into`. A harness with no
   * ceiling, and a session that holds a slot already, are let through at once.
   */
  async admit(harness: string, into?: SessionRef): Promise<Slot> {
    const cap = this.caps[harness];
    if (cap === undefined) return FREE;
    for (;;) {
      const busy = this.#busy(harness);
      if ((into !== undefined && busy.sessions.has(into)) || busy.count < cap) break;
      const woken = this.#woken;
      await Promise.race([this.deps.untilCommit(LOOK_AGAIN_MS), woken]);
    }
    return this.#takeSlot(harness, into);
  }

  #takeSlot(harness: string, into?: SessionRef): Slot {
    // Any turn transition after this version belongs to the turn this call may begin.
    const admittedVersion = into === undefined ? 0 : this.deps.turnVersion(into);
    if (into === undefined) this.#going.set(harness, (this.#going.get(harness) ?? 0) + 1);
    else this.#into.set(into, (this.#into.get(into) ?? 0) + 1);
    let held = true;
    const leave = (): void => {
      if (!held) return;
      held = false;
      if (into === undefined) this.#going.set(harness, (this.#going.get(harness) ?? 1) - 1);
      else {
        const left = (this.#into.get(into) ?? 1) - 1;
        if (left > 0) this.#into.set(into, left);
        else this.#into.delete(into);
      }
    };
    return {
      reached: (ref, receipt) => {
        // A message that joined a running turn began none of its own.
        if (receipt !== undefined && receipt.status !== "delivered") {
          if (this.deps.turnVersion(ref) <= admittedVersion) {
            this.#reached.set(ref, admittedVersion);
          }
        }
        leave();
        this.notify();
      },
      release: () => {
        leave();
        this.notify();
      },
    };
  }

  /** The slots of a harness that are held now, and the sessions that hold them. */
  #busy(harness: string): { count: number; sessions: Set<SessionRef> } {
    const sessions = new Set<SessionRef>();
    for (const ref of new Set([...this.deps.followed(), ...this.#reached.keys(), ...this.#into.keys()])) {
      if (this.deps.harnessOf(ref) !== harness) continue;
      if (this.#into.has(ref) || this.#running(ref)) sessions.add(ref);
    }
    return { count: sessions.size + (this.#going.get(harness) ?? 0), sessions };
  }

  /** Does the session run a turn: its indexed DB row is running, or a call reached it and its transition has not committed yet. */
  #running(ref: SessionRef): boolean {
    const reached = this.#reached.get(ref);
    if (reached !== undefined) {
      if (this.deps.turnVersion(ref) > reached) this.#reached.delete(ref);
      else return true;
    }
    return this.deps.isRunning(ref);
  }
}
