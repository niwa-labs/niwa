import { describe, expect, test } from "bun:test";

import { harnessId, sessionId } from "@niwa-labs/harness";
import type { ProcessModel, SessionControl, SessionId } from "@niwa-labs/harness";
import { eventually } from "@niwa-labs/testing";

import { SessionProcessPool } from "../src/pool.ts";
import type { SessionRef } from "../src/identity.ts";

/** A session reference of the shape the pool keeps its entries by. */
function ref(name: string): SessionRef {
  return `${name} native-${name}` as SessionRef;
}

/** A control side that only closes: enough to see what the pool does to a warm process. */
function closingControl(closed: string[]): SessionControl {
  return {
    close: async (id: SessionId) => {
      closed.push(`${id.harness}/${id.native}`);
    },
  } as unknown as SessionControl;
}

interface PoolCase {
  readonly pool: SessionProcessPool;
  /** Processes the pool closed, by harness and native id. */
  readonly closed: string[];
  /** Evictions the pool reported, in order. */
  readonly evicted: SessionRef[];
  /** Sessions with work queued or in flight. */
  readonly pending: Set<SessionRef>;
  /** Sessions that have ended. */
  readonly ended: Set<SessionRef>;
  register(name: string, processModel?: ProcessModel): SessionRef;
}

function poolCase(idleTimeoutMs: number, maxWarm?: number): PoolCase {
  const closed: string[] = [];
  const evicted: SessionRef[] = [];
  const pending = new Set<SessionRef>();
  const ended = new Set<SessionRef>();
  const pool = new SessionProcessPool(
    { idleTimeoutMs, ...(maxWarm === undefined ? {} : { maxWarm }) },
    {
      withSessionLock: async (_ref, fn) => await fn(),
      hasPendingWork: (session) => pending.has(session),
      isEnded: (session) => ended.has(session),
      onEvicted: (session) => {
        evicted.push(session);
      },
    },
  );
  const registered: SessionRef[] = [];
  return {
    pool,
    closed,
    evicted,
    pending,
    ended,
    register(name, processModel = "per-session") {
      registered.push(ref(name));
      pool.register({
        ref: ref(name),
        id: sessionId(harnessId("fake"), name),
        harness: "fake",
        processModel,
        cwd: `/tmp/${name}`,
        control: closingControl(closed),
      });
      return ref(name);
    },
  };
}

describe("SessionProcessPool holds a warm process while work is queued for it", () => {
  test("idle timeout never evicts a session with pending work, and evicts it once that work settles", async () => {
    const one = poolCase(30);
    try {
      const first = one.register("s-1");
      one.pending.add(first);

      // Queued work holds the process past the idle timeout: the session never ran a turn, so a
      // process closed here could not be attached again when the work is admitted.
      await Bun.sleep(120);
      expect(one.closed).toEqual([]);
      expect(one.pool.has(first)).toBe(true);
      expect(one.pool.isIdle(first)).toBe(true);

      // The work settles: the countdown starts over and the process goes when the session is idle.
      one.pending.delete(first);
      one.pool.touch(first);
      await eventually(() => one.evicted.length === 1, 2_000, "idle eviction after the queued work settled");
      expect(one.evicted).toEqual([first]);
      expect(one.closed).toEqual(["fake/s-1"]);
      expect(one.pool.has(first)).toBe(false);
    } finally {
      one.pool.dispose();
    }
  });

  test("shared harness daemon stays warm while any peer has pending work and evicts after drain", async () => {
    const one = poolCase(30);
    try {
      const idle = one.register("s-1", "shared");
      const queued = one.register("s-2", "shared");
      one.pending.add(queued);

      await Bun.sleep(120);
      expect(one.closed).toEqual([]);
      expect(one.pool.warmCount()).toBe(2);

      one.pending.delete(queued);
      one.pool.touch(queued);
      await eventually(() => one.evicted.length === 2, 2_000, "shared sessions evict when their work is done");
      expect(one.pool.warmCount()).toBe(0);
      expect(one.pool.has(idle)).toBe(false);
      expect(one.closed.sort()).toEqual(["fake/s-1", "fake/s-2"]);
    } finally {
      one.pool.dispose();
    }
  });

  test("maxWarm LRU makeRoom skips a session with pending work and evicts it after drain", async () => {
    const one = poolCase(0, 1);
    try {
      const held = one.register("s-1");
      one.pending.add(held);

      // The only candidate is the session queued work waits on: nothing is made room for.
      expect(await one.pool.makeRoom("fake")).toBe(0);
      expect(one.evicted).toEqual([]);
      expect(one.pool.has(held)).toBe(true);

      one.pending.delete(held);
      expect(await one.pool.makeRoom("fake")).toBe(1);
      expect(one.evicted).toEqual([held]);
      expect(one.closed).toEqual(["fake/s-1"]);
      expect(one.pool.has(held)).toBe(false);
    } finally {
      one.pool.dispose();
    }
  });

  test("an explicit eviction closes the process even while work is queued for it", async () => {
    const one = poolCase(0);
    try {
      const sleeping = one.register("s-1");
      one.pending.add(sleeping);

      // `session.sleep` asks for the process to go: the pool does not second-guess the owner.
      expect(await one.pool.evict(sleeping, "session.sleep", { ignorePendingWork: true })).toBe(true);
      expect(one.evicted).toEqual([sleeping]);
      expect(one.pool.has(sleeping)).toBe(false);

      // Automatic eviction of a session with queued work is still refused.
      const queued = one.register("s-2");
      one.pending.add(queued);
      expect(await one.pool.evict(queued)).toBe(false);
      expect(one.pool.has(queued)).toBe(true);
    } finally {
      one.pool.dispose();
    }
  });

  test("a removed worktree evicts its session even while work is queued for it", async () => {
    const one = poolCase(60_000);
    try {
      const queued = one.register("s-1");
      const other = one.register("s-2");
      one.pending.add(queued);

      // Automatic eviction of a session with queued work is refused...
      expect(await one.pool.evict(queued)).toBe(false);
      expect(one.pool.has(queued)).toBe(true);

      // ...but a worktree that no longer exists cannot run that work: the process goes, and the
      // work is left to start a fresh process where the session is resumed.
      expect(await one.pool.evictIdleForCwd("/tmp/s-1", "worktree removed")).toEqual([queued]);
      expect(one.pool.has(queued)).toBe(false);
      expect(one.pool.has(other)).toBe(true);
      expect(one.closed).toEqual(["fake/s-1"]);
    } finally {
      one.pool.dispose();
    }
  });

  test("a session that ended is not held warm and never closed twice", async () => {
    const one = poolCase(30);
    try {
      const gone = ref("s-ended");
      one.ended.add(gone);
      one.pool.register({
        ref: gone,
        id: sessionId(harnessId("fake"), "s-ended"),
        harness: "fake",
        control: closingControl(one.closed),
      });
      // Nothing is held warm for a session the harness has already closed.
      expect(one.pool.has(gone)).toBe(false);
      expect(one.closed).toEqual([]);

      const live = one.register("s-live");
      one.ended.add(live);
      // An entry that outlived the end of its session goes without closing the harness a second time.
      expect(await one.pool.evict(live)).toBe(true);
      expect(one.pool.has(live)).toBe(false);
      expect(one.closed).toEqual([]);
    } finally {
      one.pool.dispose();
    }
  });

  test("work queued after the countdown started suspends it until the work settles", async () => {
    const one = poolCase(40);
    try {
      const session = one.register("s-1");
      // An operation is prepared for the warm session: touching it suspends the countdown.
      one.pending.add(session);
      one.pool.touch(session);

      await Bun.sleep(160);
      expect(one.closed).toEqual([]);

      one.pending.delete(session);
      one.pool.touch(session);
      await eventually(() => one.evicted.length === 1, 2_000, "eviction after the operation settled");
      expect(one.evicted).toEqual([session]);
    } finally {
      one.pool.dispose();
    }
  });
});
