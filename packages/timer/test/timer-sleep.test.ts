// Durable timer sleeps via `timer.sleep.request` + reactive `TimerSlept` handlers.

import { expect, test } from "bun:test";

import { record } from "@niwa-labs/core";
import type { StoredRecord } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import type { Plugin } from "@niwa-labs/plugin";
import { createNiwa, eventually, tempHome, testClock } from "@niwa-labs/testing";
import { z } from "zod";

import { SleepRequested, TimerSlept, sleepKey, timerSleepRequest, timers } from "../src/index.ts";

type Host = ReturnType<typeof createNiwa>;

const Start = record("test.sleep.start", z.object({}));
const Woke = record("test.sleep.woke", z.object({ at: z.number(), key: z.string() }));

const SLEEP_MS = 200;
const START = 1_700_000_000_000;

function sleeper(ms = SLEEP_MS): Plugin {
  return plugin("sleeper", (api) => {
    api.declare(Start, Woke);
    api.on(Start, async (_data, ctx, row) => {
      await ctx.call(timerSleepRequest, { at: ctx.now() + ms, key: sleepKey(`sleep:${row.id}`) });
    });
    api.on(TimerSlept, async (data, ctx) => {
      await ctx.emit(Woke, { at: ctx.now(), key: data.key });
    });
  });
}

const recordsOf = async (niwa: Host): Promise<StoredRecord[]> => niwa.records.read();
const ofType = (records: readonly StoredRecord[], type: string): StoredRecord[] =>
  records.filter((row) => row.type === type);

test("a handler that sleeps wakes when the time has come", async () => {
  const home = await tempHome();
  const clock = testClock(START);
  const niwa = createNiwa({ home: home.path, clock });
  try {
    niwa.use(timers([]));
    niwa.use(sleeper());
    await niwa.serve();

    await niwa.emit(Start, {});
    await eventually(
      async () => ofType(await recordsOf(niwa), SleepRequested.name).length === 1,
      10_000,
      "the sleep was not requested",
    );
    expect(ofType(await recordsOf(niwa), Woke.name)).toHaveLength(0);

    await clock.advance(SLEEP_MS - 1);
    expect(ofType(await recordsOf(niwa), Woke.name)).toHaveLength(0);

    await clock.advance(1);
    await eventually(
      async () => ofType(await recordsOf(niwa), Woke.name).length === 1,
      10_000,
      "the handler did not wake",
    );

    const woke = ofType(await recordsOf(niwa), Woke.name)[0];
    expect((woke?.data as { at: number }).at).toBeGreaterThanOrEqual(START + SLEEP_MS);
    expect(ofType(await recordsOf(niwa), TimerSlept.name)).toHaveLength(1);
    expect(clock.failures()).toEqual([]);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

test("a host that restarts in the middle of a sleep still wakes the handler once", async () => {
  const home = await tempHome();
  const first = createNiwa({ home: home.path, clock: testClock(START) });
  try {
    first.use(timers([]));
    first.use(sleeper());
    await first.serve();

    await first.emit(Start, {});
    await eventually(
      async () => ofType(await recordsOf(first), SleepRequested.name).length === 1,
      10_000,
      "the sleep was not requested",
    );
    await Bun.sleep(20);
    await first.close();

    const clock = testClock(START);
    const second = createNiwa({ home: home.path, clock });
    second.use(timers([]));
    second.use(sleeper());
    await second.serve();
    try {
      expect(ofType(await recordsOf(second), Woke.name)).toHaveLength(0);

      await clock.advance(SLEEP_MS);
      await eventually(
        async () => ofType(await recordsOf(second), Woke.name).length === 1,
        10_000,
        "the handler did not wake",
      );

      expect(ofType(await recordsOf(second), TimerSlept.name)).toHaveLength(1);
      expect(ofType(await recordsOf(second), SleepRequested.name)).toHaveLength(1);
      expect(ofType(await recordsOf(second), Woke.name)).toHaveLength(1);
      expect(clock.failures()).toEqual([]);
    } finally {
      await second.close();
    }
  } finally {
    await home.cleanup();
  }
});

test("a sleep whose moment passed while the host was down wakes at once", async () => {
  const home = await tempHome();
  const first = createNiwa({ home: home.path, clock: testClock(START) });
  try {
    first.use(timers([]));
    first.use(sleeper());
    await first.serve();

    await first.emit(Start, {});
    await eventually(
      async () => ofType(await recordsOf(first), SleepRequested.name).length === 1,
      10_000,
      "the sleep was not requested",
    );
    await Bun.sleep(20);
    await first.close();

    const clock = testClock(START + SLEEP_MS + 1_000);
    const second = createNiwa({ home: home.path, clock });
    second.use(timers([]));
    second.use(sleeper());
    await second.serve();
    try {
      await eventually(
        async () => ofType(await recordsOf(second), Woke.name).length === 1,
        10_000,
        "the handler did not wake",
      );
      expect(ofType(await recordsOf(second), TimerSlept.name)).toHaveLength(1);
    } finally {
      await second.close();
    }
  } finally {
    await home.cleanup();
  }
});

test("a sleep of no time at all is over at once, and the handler goes on", async () => {
  const home = await tempHome();
  const clock = testClock(START);
  const niwa = createNiwa({ home: home.path, clock });
  try {
    niwa.use(timers([]));
    niwa.use(sleeper(0));
    await niwa.serve();

    await niwa.emit(Start, {});
    await eventually(
      async () => ofType(await recordsOf(niwa), Woke.name).length === 1,
      10_000,
      "the handler did not wake",
    );
    expect(ofType(await recordsOf(niwa), TimerSlept.name)).toHaveLength(1);
    expect(clock.failures()).toEqual([]);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

test("a host that restarts after the wake was written, before the handler ran, catches up and wakes it once", async () => {
  const home = await tempHome();
  const first = createNiwa({ home: home.path, clock: testClock(START) });
  try {
    first.use(timers([]));
    first.use(sleeper());
    await first.serve();
    await first.emit(Start, {});
    await eventually(
      async () => ofType(await recordsOf(first), SleepRequested.name).length === 1,
      10_000,
      "the sleep was not requested",
    );
    await Bun.sleep(20);
    await first.close();

    // A host whose sleeper TimerSlept handler is stuck lets timer.slept be written without handling it.
    const clock = testClock(START);
    const middle = createNiwa({ home: home.path, clock });
    middle.use(timers([]));
    middle.use(
      plugin("sleeper", (api) => {
        api.declare(Start, Woke);
        api.on(TimerSlept, async () => {
          await new Promise<never>(() => {});
        });
      }),
    );
    await middle.serve();
    await clock.advance(SLEEP_MS);
    await eventually(
      async () => ofType(await recordsOf(middle), TimerSlept.name).length === 1,
      10_000,
      "the wake was not written",
    );
    expect(ofType(await recordsOf(middle), Woke.name)).toHaveLength(0);
    await middle.close();

    // The next host catches up the unhandled TimerSlept from the durable cursor.
    const last = createNiwa({ home: home.path, clock: testClock(START + SLEEP_MS) });
    last.use(timers([]));
    last.use(sleeper());
    await last.serve();
    try {
      await eventually(
        async () => ofType(await recordsOf(last), Woke.name).length === 1,
        10_000,
        "the handler did not catch up",
      );
      const records = await recordsOf(last);
      expect(ofType(records, TimerSlept.name)).toHaveLength(1);
      expect(ofType(records, SleepRequested.name)).toHaveLength(1);
    } finally {
      await last.close();
    }
  } finally {
    await home.cleanup();
  }
});
