// Dynamic timers: runtime CRUD, all 4 schedule kinds, payloads, limits (maxFires / expiresAt),
// pause/resume without missed-slot bursts, removal + SQLite cleanup, restart durability,
// guardrails, and per-principal ownership & access control.

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";

import {
  OWNER,
  UnknownId,
  ValidationError,
  actionName,
  grant,
  principalOf,
} from "@niwa-labs/core";
import type { RuleSpec, StoredRecord } from "@niwa-labs/core";
import { connect, connectAsOwner, createNiwa, tempHome, testClock } from "@niwa-labs/testing";
import type { Host, NiwaApi } from "@niwa-labs/testing";

import {
  timer,
  timerCreate,
  timerGet,
  timerId,
  timerList,
  timerPause,
  timerRemove,
  timerResume,
  timerSleepRequest,
  timerUpdate,
  timers,
} from "../src/index.ts";
import type { TimerEntity, TimerFiredData, TimersOptions } from "../src/index.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];
const clients: NiwaApi[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
});

async function makeHost(opts: {
  start: number;
  homePath?: string;
  staticDefs?: Parameters<typeof timers>[0];
  timerOpts?: TimersOptions;
}) {
  let homePath = opts.homePath;
  if (homePath === undefined) {
    const home = await tempHome();
    homes.push(home);
    homePath = home.path;
  }
  const clock = testClock(opts.start);
  const host = createNiwa({ home: homePath, clock });
  host.use(timers(opts.staticDefs ?? [], opts.timerOpts));
  await host.serve();
  hosts.push(host);
  return { host, clock, homePath };
}

async function clientFor(host: Host, home: string, id: string, rules: readonly RuleSpec[]): Promise<NiwaApi> {
  const token = host.issueToken(principalOf("session", id), { grant: grant(rules) });
  const client = await connect({ home, id: `session:${id}`, token });
  clients.push(client);
  return client;
}

async function firingsOf(host: Host, timerName?: string): Promise<TimerFiredData[]> {
  const rows = (await host.records.read()).filter((r: StoredRecord) => r.type === "timer.fired");
  const all = rows.map((r) => r.data as TimerFiredData);
  return timerName === undefined ? all : all.filter((f) => f.timer === timerName);
}

function scheduleRow(homePath: string, id: string): { id: string; due: number; done: number; schedule: string } | null {
  const db = new Database(join(homePath, "journal.db"), { readonly: true });
  try {
    return (
      db
        .query<{ id: string; due: number; done: number; schedule: string }, [string]>(
          "SELECT id, due, done, schedule FROM timer_schedules WHERE id = ?",
        )
        .get(id) ?? null
    );
  } finally {
    db.close();
  }
}

async function catchError(promise: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await promise;
    throw new Error("expected promise to reject");
  } catch (err) {
    return err as Error & { code?: string };
  }
}

test("timer.create supports at, every, daily with timeZone, cron with timeZone, auto tmr-* ids, and rejects duplicates", async () => {
  // 2024-01-12 is Friday 00:00:00 UTC (03:00 MSK, 2024-01-11 19:00 America/New_York)
  const start = Date.UTC(2024, 0, 12, 0, 0, 0);
  const { host, clock } = await makeHost({
    start,
    staticDefs: [timer.every(10 * DAY_MS, { id: "static-one" })],
    timerOpts: { minIntervalMs: 1_000 },
  });

  // 1. Auto-generated tmr-* names when `name` is omitted (two calls produce distinct ids)
  const oneShot = await host.call(timerCreate, {
    schedule: { kind: "at", at: start + 5_000 },
    description: "one-shot check",
  });
  const secondAuto = await host.call(timerCreate, {
    schedule: { kind: "at", at: start + 20 * DAY_MS },
  });
  expect(String(oneShot.name)).toMatch(/^tmr-[0-9a-f]{6,8}$/);
  expect(String(secondAuto.name)).toMatch(/^tmr-[0-9a-f]{6,8}$/);
  expect(secondAuto.name).not.toBe(oneShot.name);
  expect(oneShot.source).toBe("dynamic");
  expect(oneShot.nextDue).toBe(start + 5_000);
  expect(oneShot.fireCount).toBe(0);

  // 2. Named `every`
  const periodic = await host.call(timerCreate, {
    name: timerId("dyn-every"),
    schedule: { kind: "every", ms: 2_000 },
  });
  expect(periodic.name).toBe(timerId("dyn-every"));
  expect(periodic.nextDue).toBe(start + 2_000);

  // 3. `daily` with explicit IANA timeZone (09:00 Europe/Moscow = 06:00 UTC)
  const dailyMsk = await host.call(timerCreate, {
    name: timerId("dyn-daily"),
    schedule: { kind: "daily", time: "09:00", timeZone: "Europe/Moscow" },
  });
  expect(dailyMsk.schedule).toEqual({ kind: "daily", time: "09:00", timeZone: "Europe/Moscow" });
  expect(dailyMsk.nextDue).toBe(Date.UTC(2024, 0, 12, 6, 0, 0));

  // 4. `cron` with explicit IANA timeZone (09:30 MON-FRI America/New_York = 14:30 UTC in Jan EST)
  const cronNy = await host.call(timerCreate, {
    name: timerId("dyn-cron"),
    schedule: { kind: "cron", expr: "30 9 * * MON-FRI", timeZone: "America/New_York" },
  });
  expect(cronNy.schedule).toEqual({ kind: "cron", expr: "30 9 * * MON-FRI", timeZone: "America/New_York" });
  expect(cronNy.nextDue).toBe(Date.UTC(2024, 0, 12, 14, 30, 0)); // Friday 09:30 EST

  // Duplicate name against static timer and against dynamic timer are rejected
  const dupStatic = await catchError(
    host.call(timerCreate, { name: timerId("static-one"), schedule: { kind: "every", ms: 5_000 } }),
  );
  expect(dupStatic).toBeInstanceOf(ValidationError);
  expect(dupStatic.message).toContain("already exists");

  const dupDynamic = await catchError(
    host.call(timerCreate, { name: timerId("dyn-every"), schedule: { kind: "every", ms: 5_000 } }),
  );
  expect(dupDynamic).toBeInstanceOf(ValidationError);
  expect(dupDynamic.message).toContain("already exists");

  // Impossible calendar date cron is rejected
  const impossible = await catchError(
    host.call(timerCreate, {
      name: timerId("never"),
      schedule: { kind: "cron", expr: "0 0 30 2 *", timeZone: "UTC" },
    }),
  );
  expect(impossible).toBeInstanceOf(ValidationError);
  expect(impossible.message).toContain("no upcoming firing");

  // Advance 5s: `at` fires once and completes, `every` fires twice (2s, 4s)
  await clock.advance(5_000);
  const atFirings = await firingsOf(host, String(oneShot.name));
  expect(atFirings).toHaveLength(1);
  expect(atFirings[0]?.due).toBe(start + 5_000);
  const oneShotAfter = await host.call(timerGet, { name: String(oneShot.name) });
  expect(oneShotAfter.nextDue).toBeNull();
  expect(oneShotAfter.fireCount).toBe(1);

  expect(await firingsOf(host, "dyn-every")).toHaveLength(2);
  // Pause dyn-every so advancing days stays fast
  await host.call(timerPause, { name: "dyn-every" });

  // Advance to 2024-01-12 15:00 UTC: both dailyMsk (06:00Z) and cronNy (14:30Z) have fired once
  await clock.advance(15 * HOUR_MS - 5_000);
  const dailyFirings = await firingsOf(host, "dyn-daily");
  expect(dailyFirings).toHaveLength(1);
  expect(dailyFirings[0]?.due).toBe(Date.UTC(2024, 0, 12, 6, 0, 0));

  const cronFirings = await firingsOf(host, "dyn-cron");
  expect(cronFirings).toHaveLength(1);
  expect(cronFirings[0]?.due).toBe(Date.UTC(2024, 0, 12, 14, 30, 0));
  // Next weekday cron skips Sat Jan 13 & Sun Jan 14 -> Mon Jan 15 09:30 EST (14:30 UTC)
  const cronState = await host.call(timerGet, { name: "dyn-cron" });
  expect(cronState.nextDue).toBe(Date.UTC(2024, 0, 15, 14, 30, 0));
});

test("payload is delivered in TimerFired with fireCount and owner, and surfaced by timer.get and timer.list detail=full", async () => {
  const start = 1_700_000_000_000;
  const { host, clock } = await makeHost({ start, timerOpts: { minIntervalMs: 1_000 } });

  const payload = { kind: "health-check", nested: { retries: 2 }, tags: ["prod"] };
  const created = await host.call(timerCreate, {
    name: timerId("with-payload"),
    schedule: { kind: "every", ms: 1_000 },
    payload,
  });
  expect(created.payload).toEqual(payload);
  expect(created.owner).toEqual(OWNER);

  // Summary list omits payload, full detail list includes payload and metadata
  const summaryList = await host.call(timerList, { section: "timers" });
  expect(summaryList.timers?.[0]?.payload).toBeUndefined();
  const fullList = await host.call(timerList, { section: "timers", detail: "full" });
  expect(fullList.timers?.[0]).toMatchObject({
    name: timerId("with-payload"),
    source: "dynamic",
    missed: "once",
    lastFiring: null,
    payload,
    owner: OWNER,
    fireCount: 0,
  });

  // timer.get always includes payload
  const got = await host.call(timerGet, { name: "with-payload" });
  expect(got.payload).toEqual(payload);

  await clock.advance(2_000);
  const firings = await firingsOf(host, "with-payload");
  expect(firings).toHaveLength(2);
  expect(firings[0]).toEqual({
    timer: "with-payload",
    due: start + 1_000,
    at: start + 1_000,
    payload,
    fireCount: 1,
    owner: OWNER,
  });
  expect(firings[1]).toEqual({
    timer: "with-payload",
    due: start + 2_000,
    at: start + 2_000,
    payload,
    fireCount: 2,
    owner: OWNER,
  });

  const gotAfter = await host.call(timerGet, { name: "with-payload", detail: "full" });
  expect(gotAfter.fireCount).toBe(2);
  expect(gotAfter.lastFiring).toMatch(/^fire-[0-9a-f]{6,8}$/);
  expect(gotAfter.payload).toEqual(payload);
});

test("maxFires auto-completes after exact count and expiresAt stops scheduling past deadline", async () => {
  const start = 1_700_000_000_000;
  const { host, clock } = await makeHost({ start, timerOpts: { minIntervalMs: 1_000 } });

  await host.call(timerCreate, {
    name: timerId("capped"),
    schedule: { kind: "every", ms: 1_000 },
    maxFires: 3,
  });
  await host.call(timerCreate, {
    name: timerId("expiring"),
    schedule: { kind: "every", ms: 1_000 },
    expiresAt: start + 2_500,
  });

  // Validation rejects past expiresAt and first firing exceeding expiresAt
  const pastExpiry = await catchError(
    host.call(timerCreate, {
      name: timerId("past-exp"),
      schedule: { kind: "every", ms: 1_000 },
      expiresAt: start - 1,
    }),
  );
  expect(pastExpiry).toBeInstanceOf(ValidationError);

  const tooSoonExpiry = await catchError(
    host.call(timerCreate, {
      name: timerId("soon-exp"),
      schedule: { kind: "every", ms: 5_000 },
      expiresAt: start + 2_000,
    }),
  );
  expect(tooSoonExpiry).toBeInstanceOf(ValidationError);

  await clock.advance(10_000);

  const cappedFirings = await firingsOf(host, "capped");
  expect(cappedFirings).toHaveLength(3);
  expect(cappedFirings.map((f) => f.fireCount)).toEqual([1, 2, 3]);
  const cappedState = await host.call(timerGet, { name: "capped" });
  expect(cappedState.nextDue).toBeNull();
  expect(cappedState.fireCount).toBe(3);
  expect(cappedState.maxFires).toBe(3);

  const expiringFirings = await firingsOf(host, "expiring");
  expect(expiringFirings).toHaveLength(2);
  expect(expiringFirings.map((f) => f.due)).toEqual([start + 1_000, start + 2_000]);
  const expiringState = await host.call(timerGet, { name: "expiring" });
  expect(expiringState.nextDue).toBeNull();
  expect(expiringState.fireCount).toBe(2);
  expect(expiringState.expiresAt).toBe(start + 2_500);
});

test("timer.update modifies schedule, description, payload, maxFires, expiresAt and immediately re-arms live scheduler", async () => {
  const start = 1_700_000_000_000;
  const { host, clock } = await makeHost({ start, timerOpts: { minIntervalMs: 1_000 } });

  const initial = await host.call(timerCreate, {
    name: timerId("mutable"),
    description: "slow initial schedule",
    schedule: { kind: "every", ms: 20_000 },
    payload: { version: 1 },
  });
  expect(initial.nextDue).toBe(start + 20_000);

  // Move forward 1s (still 19s before old due), then speed up schedule + mutate all metadata
  await clock.advance(1_000);
  const updated = await host.call(timerUpdate, {
    name: "mutable",
    description: "fast updated schedule",
    schedule: { kind: "every", ms: 2_000 },
    payload: { version: 2, active: true },
    maxFires: 2,
    expiresAt: start + 15_000,
  });
  expect(updated.description).toBe("fast updated schedule");
  expect(updated.schedule).toEqual({ kind: "every", ms: 2_000 });
  expect(updated.payload).toEqual({ version: 2, active: true });
  expect(updated.maxFires).toBe(2);
  expect(updated.expiresAt).toBe(start + 15_000);
  // Immediately re-armed from now (start + 1_000) + 2_000 = start + 3_000 without restart
  expect(updated.nextDue).toBe(start + 3_000);

  await clock.advance(2_000); // now = start + 3_000
  let firings = await firingsOf(host, "mutable");
  expect(firings).toHaveLength(1);
  expect(firings[0]?.payload).toEqual({ version: 2, active: true });
  expect(firings[0]?.fireCount).toBe(1);

  await clock.advance(2_000); // now = start + 5_000 -> hits maxFires=2
  firings = await firingsOf(host, "mutable");
  expect(firings).toHaveLength(2);
  expect((await host.call(timerGet, { name: "mutable" })).nextDue).toBeNull();

  // Raising maxFires & clearing nullable fields revives the completed timer live
  const revived = await host.call(timerUpdate, {
    name: "mutable",
    description: null,
    payload: null,
    maxFires: 3,
    expiresAt: null,
  });
  expect(revived.description).toBeUndefined();
  expect(revived.payload).toBeUndefined();
  expect(revived.expiresAt).toBeUndefined();
  expect(revived.maxFires).toBe(3);
  expect(revived.nextDue).toBe(start + 7_000);

  await clock.advance(5_000); // fires once more at start + 7_000, then stops at 3
  firings = await firingsOf(host, "mutable");
  expect(firings).toHaveLength(3);
  expect(firings[2]?.payload).toBeUndefined();
  expect(firings[2]?.fireCount).toBe(3);

  // Updating schedule kind (every -> cron) while paused keeps it paused until resumed
  await host.call(timerCreate, {
    name: timerId("paused-switch"),
    schedule: { kind: "every", ms: 2_000 },
  });
  await host.call(timerPause, { name: "paused-switch" });
  const switched = await host.call(timerUpdate, {
    name: "paused-switch",
    schedule: { kind: "cron", expr: "*/5 * * * *", timeZone: "UTC" },
  });
  expect(switched.paused).toBe(true);
  expect(switched.nextDue).toBeNull();
  expect(switched.schedule).toEqual({ kind: "cron", expr: "*/5 * * * *", timeZone: "UTC" });
  await clock.advance(10 * MINUTE_MS);
  expect(await firingsOf(host, "paused-switch")).toHaveLength(0);
});

test("timer.pause stops firing and timer.resume recomputes nextDue from now with zero missed-slot burst", async () => {
  const start = 1_700_000_000_000;
  const { host, clock } = await makeHost({ start, timerOpts: { minIntervalMs: 1_000 } });

  await host.call(timerCreate, {
    name: timerId("pausable"),
    schedule: { kind: "every", ms: 1_000 },
  });
  await host.call(timerCreate, {
    name: timerId("pausable-at"),
    schedule: { kind: "at", at: start + 3_000 },
  });

  // Fire recurring timer once
  await clock.advance(1_000);
  expect(await firingsOf(host, "pausable")).toHaveLength(1);

  // Pause both timers
  const paused = await host.call(timerPause, { name: "pausable" });
  expect(paused.paused).toBe(true);
  expect(paused.nextDue).toBeNull();
  await host.call(timerPause, { name: "pausable-at" });

  // Advance 5.5s across 5+ missed slots (and past the one-shot's `at` timestamp)
  await clock.advance(5_500); // now = start + 6_500
  expect(await firingsOf(host, "pausable")).toHaveLength(1);
  expect(await firingsOf(host, "pausable-at")).toHaveLength(0);

  // Resume recurring timer: nextDue must be recomputed from now (start + 6_500 + 1_000 = start + 7_500)
  const resumed = await host.call(timerResume, { name: "pausable" });
  expect(resumed.paused).toBeUndefined();
  expect(resumed.nextDue).toBe(start + 7_500);

  // Resume one-shot whose `at` passed while paused: becomes done without bursting
  const resumedAt = await host.call(timerResume, { name: "pausable-at" });
  expect(resumedAt.paused).toBeUndefined();
  expect(resumedAt.nextDue).toBeNull();
  expect(await firingsOf(host, "pausable-at")).toHaveLength(0);

  // 1ms before recomputed nextDue -> still zero new firings (proves no burst)
  await clock.advance(999);
  expect(await firingsOf(host, "pausable")).toHaveLength(1);

  // At exact recomputed nextDue -> fires exactly once
  await clock.advance(1);
  const firings = await firingsOf(host, "pausable");
  expect(firings).toHaveLength(2);
  expect(firings[1]?.due).toBe(start + 7_500);
  expect(firings[1]?.fireCount).toBe(2);
});

test("timer.remove permanently deletes dynamic timer, prevents future firings, and deletes SQLite schedule row", async () => {
  const start = 1_700_000_000_000;
  const { host, clock, homePath } = await makeHost({ start, timerOpts: { minIntervalMs: 1_000 } });

  await host.call(timerCreate, {
    name: timerId("doomed"),
    schedule: { kind: "every", ms: 2_000 },
  });
  expect(scheduleRow(homePath, "doomed")).not.toBeNull();

  const removed = await host.call(timerRemove, { name: "doomed" });
  expect(removed).toEqual({ name: timerId("doomed"), removed: true });
  expect(scheduleRow(homePath, "doomed")).toBeNull();

  // Gone from timer.get and timer.list
  const missing = await catchError(host.call(timerGet, { name: "doomed" }));
  expect(missing).toBeInstanceOf(UnknownId);
  expect((await host.call(timerList, { section: "timers" })).timers).toEqual([]);

  // Removing again fails with UnknownId
  const removeAgain = await catchError(host.call(timerRemove, { name: "doomed" }));
  expect(removeAgain).toBeInstanceOf(UnknownId);

  // Advancing clock past old due fires nothing
  await clock.advance(10_000);
  expect(await firingsOf(host, "doomed")).toHaveLength(0);

  // Name can be reused after removal with fresh fireCount
  const recreated = await host.call(timerCreate, {
    name: timerId("doomed"),
    schedule: { kind: "every", ms: 1_000 },
  });
  expect(recreated.fireCount).toBe(0);
  await clock.advance(1_000);
  const afterReuse = await firingsOf(host, "doomed");
  expect(afterReuse).toHaveLength(1);
  expect(afterReuse[0]?.fireCount).toBe(1);
});

test("dynamic timers survive host restart with fireCount, paused state, payload, and schedule intact", async () => {
  const start = Date.UTC(2024, 5, 10, 5, 50, 0); // 08:50 MSK
  const first = await makeHost({ start, timerOpts: { minIntervalMs: 1_000 } });
  const homePath = first.homePath;

  await first.host.call(timerCreate, {
    name: timerId("survivor"),
    description: "survives restart",
    schedule: { kind: "every", ms: 10_000 },
    maxFires: 3,
    payload: { job: "sync" },
  });
  await first.host.call(timerCreate, {
    name: timerId("stay-paused"),
    schedule: { kind: "every", ms: 5_000 },
  });
  await first.host.call(timerPause, { name: "stay-paused" });
  await first.host.call(timerCreate, {
    name: timerId("cron-survivor"),
    schedule: { kind: "cron", expr: "0 9 * * *", timeZone: "Europe/Moscow" },
  });

  // Fire `survivor` once before shutdown (at start + 10_000; next due = start + 20_000)
  await first.clock.advance(10_000);
  expect(await firingsOf(first.host, "survivor")).toHaveLength(1);

  await first.host.close();
  hosts.pop();

  // Reopen host 5s later (start + 15_000) on the same homePath (journal + SQLite db)
  const second = await makeHost({
    start: start + 15_000,
    homePath,
    timerOpts: { minIntervalMs: 1_000 },
  });

  const survivor = await second.host.call(timerGet, { name: "survivor" });
  expect(survivor).toMatchObject({
    name: timerId("survivor"),
    description: "survives restart",
    schedule: { kind: "every", ms: 10_000 },
    source: "dynamic",
    fireCount: 1,
    maxFires: 3,
    payload: { job: "sync" },
    nextDue: start + 20_000,
  });

  const paused = await second.host.call(timerGet, { name: "stay-paused" });
  expect(paused.paused).toBe(true);
  expect(paused.nextDue).toBeNull();

  const cronTimer = await second.host.call(timerGet, { name: "cron-survivor" });
  expect(cronTimer.nextDue).toBe(Date.UTC(2024, 5, 10, 6, 0, 0)); // 09:00 MSK = 06:00 UTC

  // Advance 5s to start + 20_000 -> `survivor` fires its 2nd time, `stay-paused` still does not fire
  await second.clock.advance(5_000);
  const survivorFirings = await firingsOf(second.host, "survivor");
  expect(survivorFirings).toHaveLength(2);
  expect(survivorFirings[1]).toMatchObject({
    due: start + 20_000,
    fireCount: 2,
    payload: { job: "sync" },
  });
  expect(await firingsOf(second.host, "stay-paused")).toHaveLength(0);

  // Advance to 06:00 UTC -> `survivor` hits maxFires=3 and stops, `cron-survivor` fires at 09:00 MSK
  await second.clock.advance(Date.UTC(2024, 5, 10, 6, 0, 0) - (start + 20_000));
  expect(await firingsOf(second.host, "survivor")).toHaveLength(3);
  expect((await second.host.call(timerGet, { name: "survivor" })).nextDue).toBeNull();
  const cronFirings = await firingsOf(second.host, "cron-survivor");
  expect(cronFirings).toHaveLength(1);
  expect(cronFirings[0]?.due).toBe(Date.UTC(2024, 5, 10, 6, 0, 0));
  expect(await firingsOf(second.host, "stay-paused")).toHaveLength(0);

  // Resuming `stay-paused` after restart schedules from current clock with no missed burst
  const nowAfter = second.clock.now();
  const resumed = await second.host.call(timerResume, { name: "stay-paused" });
  expect(resumed.nextDue).toBe(nowAfter + 5_000);
  await second.clock.advance(4_999);
  expect(await firingsOf(second.host, "stay-paused")).toHaveLength(0);
  await second.clock.advance(1);
  expect(await firingsOf(second.host, "stay-paused")).toHaveLength(1);
});

test("dynamic timers respect missed policy (once vs skip) across downtime restart", async () => {
  const start = 1_700_000_000_000;
  const first = await makeHost({ start, timerOpts: { minIntervalMs: 1_000 } });
  const homePath = first.homePath;

  await first.host.call(timerCreate, {
    name: timerId("miss-once"),
    schedule: { kind: "every", ms: 5_000 },
    missed: "once",
  });
  await first.host.call(timerCreate, {
    name: timerId("miss-skip"),
    schedule: { kind: "every", ms: 5_000 },
    missed: "skip",
  });

  await first.host.close();
  hosts.pop();

  // Reopen 22s later (4 missed slots: +5s, +10s, +15s, +20s)
  const downUntil = start + 22_000;
  const second = await makeHost({
    start: downUntil,
    homePath,
    timerOpts: { minIntervalMs: 1_000 },
  });

  // Give boot tick a turn to settle its async emit
  await second.clock.advance(0);
  await Bun.sleep(20);

  const onceFirings = await firingsOf(second.host, "miss-once");
  expect(onceFirings).toHaveLength(1);
  expect(onceFirings[0]).toMatchObject({ due: start + 5_000, at: downUntil, fireCount: 1 });
  expect((await second.host.call(timerGet, { name: "miss-once" })).nextDue).toBe(downUntil + 5_000);

  const skipFirings = await firingsOf(second.host, "miss-skip");
  expect(skipFirings).toHaveLength(0);
  expect((await second.host.call(timerGet, { name: "miss-skip" })).nextDue).toBe(downUntil + 5_000);

  // Next scheduled slot fires both normally
  await second.clock.advance(5_000);
  expect(await firingsOf(second.host, "miss-once")).toHaveLength(2);
  expect(await firingsOf(second.host, "miss-skip")).toHaveLength(1);
});

test("guardrails enforce default/custom minIntervalMs, maxTimersPerOwner, maxDynamicTimers, and maxPayloadBytes", async () => {
  const start = 1_700_000_000_000;

  // 1. Default minIntervalMs (60_000) blocks fast dynamic `every`, leaves static timers unaffected
  const defaultHost = await makeHost({
    start,
    staticDefs: [timer.every(100, { id: "fast-static" })],
  });
  const tooFastDefault = await catchError(
    defaultHost.host.call(timerCreate, {
      name: timerId("too-fast"),
      schedule: { kind: "every", ms: 59_999 },
    }),
  );
  expect(tooFastDefault).toBeInstanceOf(ValidationError);
  expect(tooFastDefault.message).toContain("below minimum 60000ms");

  const exactDefault = await defaultHost.host.call(timerCreate, {
    name: timerId("ok-60s"),
    schedule: { kind: "every", ms: MINUTE_MS },
  });
  expect(exactDefault.nextDue).toBe(start + MINUTE_MS);

  // 2. Custom minIntervalMs, maxTimersPerOwner, maxDynamicTimers, maxPayloadBytes
  const guarded = await makeHost({
    start,
    timerOpts: {
      minIntervalMs: 500,
      maxTimersPerOwner: 2,
      maxDynamicTimers: 3,
      maxPayloadBytes: 40,
    },
  });

  // Custom minIntervalMs
  const tooFastCustom = await catchError(
    guarded.host.call(timerCreate, {
      name: timerId("sub-500"),
      schedule: { kind: "every", ms: 499 },
    }),
  );
  expect(tooFastCustom).toBeInstanceOf(ValidationError);
  expect(tooFastCustom.message).toContain("below minimum 500ms");

  // maxPayloadBytes (checks UTF-8 byte length, not UTF-16 char count, on create and update)
  const oversizedCreate = await catchError(
    guarded.host.call(timerCreate, {
      name: timerId("big-payload"),
      schedule: { kind: "every", ms: 500 },
      payload: { text: "привет мир привет мир" }, // > 40 UTF-8 bytes
    }),
  );
  expect(oversizedCreate).toBeInstanceOf(ValidationError);
  expect(oversizedCreate.message).toContain("exceeds maximum of 40 bytes");

  const alice = await clientFor(guarded.host, guarded.homePath, "alice", ["timer.*"]);
  const bob = await clientFor(guarded.host, guarded.homePath, "bob", ["timer.*"]);

  // maxTimersPerOwner = 2: Alice creates 2, 3rd rejected
  await alice.call(timerCreate, { name: timerId("a1"), schedule: { kind: "every", ms: 500 }, payload: { k: "ok" } });
  await alice.call(timerCreate, { name: timerId("a2"), schedule: { kind: "every", ms: 500 } });

  const aliceThird = await catchError(
    alice.call(timerCreate, { name: timerId("a3"), schedule: { kind: "every", ms: 500 } }),
  );
  expect(aliceThird.code).toBe("ValidationError");
  expect(aliceThird.message).toContain("per owner (2)");

  // Oversized payload also rejected on timer.update
  const oversizedUpdate = await catchError(
    alice.call(timerUpdate, { name: "a1", payload: { data: "x".repeat(50) } }),
  );
  expect(oversizedUpdate.code).toBe("ValidationError");
  expect(oversizedUpdate.message).toContain("exceeds maximum of 40 bytes");

  // maxDynamicTimers = 3 across all owners: Bob gets 1 (total 3), Bob's 2nd hits host cap
  await bob.call(timerCreate, { name: timerId("b1"), schedule: { kind: "every", ms: 500 } });
  const hostCap = await catchError(
    bob.call(timerCreate, { name: timerId("b2"), schedule: { kind: "every", ms: 500 } }),
  );
  expect(hostCap.code).toBe("ValidationError");
  expect(hostCap.message).toContain("maximum number of dynamic timers (3)");

  // Removing one timer frees capacity for both per-owner and host caps
  await alice.call(timerRemove, { name: "a2" });
  const b2 = await bob.call(timerCreate, { name: timerId("b2"), schedule: { kind: "every", ms: 500 } });
  expect(b2.name).toBe(timerId("b2"));
});

test("ownership & access control isolate dynamic timers per principal and keep static timers immutable", async () => {
  const start = 1_700_000_000_000;
  const { host, homePath } = await makeHost({
    start,
    staticDefs: [timer.every(10 * MINUTE_MS, { id: "host-static" })],
    timerOpts: { minIntervalMs: 1_000 },
  });

  // Add a pending durable sleep and an owner dynamic timer
  await host.call(timerSleepRequest, { key: "owner-sleep-1", at: start + HOUR_MS });
  await host.call(timerCreate, { name: timerId("owner-dyn"), schedule: { kind: "every", ms: 5_000 } });

  const owner = await connectAsOwner(homePath);
  clients.push(owner);
  const alice = await clientFor(host, homePath, "alice", ["timer.*"]);
  const bob = await clientFor(host, homePath, "bob", ["timer.*"]);

  const aliceCreated = await alice.call(timerCreate, {
    name: timerId("alice-job"),
    schedule: { kind: "every", ms: 2_000 },
    payload: { who: "alice" },
  });
  expect(aliceCreated.owner).toEqual(principalOf("session", "alice"));

  const bobCreated = await bob.call(timerCreate, {
    name: timerId("bob-job"),
    schedule: { kind: "every", ms: 3_000 },
  });
  expect(bobCreated.owner).toEqual(principalOf("session", "bob"));

  // Alice sees ONLY her own dynamic timer (no static timer, no sleeps, no owner/bob timers)
  const aliceOverview = await alice.call(timerList, {});
  expect(aliceOverview.sleeps).toEqual([]);
  expect(aliceOverview.timers?.map((t: TimerEntity) => String(t.name))).toEqual(["alice-job"]);

  const aliceTimersOnly = await alice.call(timerList, { section: "timers" });
  expect(aliceTimersOnly.timers?.map((t: TimerEntity) => String(t.name))).toEqual(["alice-job"]);

  const aliceSleeps = await catchError(alice.call(timerList, { section: "sleeps" }));
  expect(aliceSleeps.code).toBe("Denied");
  expect(aliceSleeps.message).toContain("only the owner");

  expect((await alice.call(timerGet, { name: "alice-job" })).payload).toEqual({ who: "alice" });
  for (const hidden of ["host-static", "owner-dyn", "bob-job"]) {
    const err = await catchError(alice.call(timerGet, { name: hidden }));
    expect(err.code).toBe("UnknownId");
    expect(err.message).toContain(`no timer "${hidden}"`);
  }

  // Non-owner mutations on another principal's dynamic timer or static timer throw DeniedError
  for (const foreign of ["bob-job", "owner-dyn", "host-static"]) {
    for (const op of [
      alice.call(timerUpdate, { name: foreign, description: "hijack attempt" }),
      alice.call(timerPause, { name: foreign }),
      alice.call(timerResume, { name: foreign }),
      alice.call(timerRemove, { name: foreign }),
    ]) {
      const err = await catchError(op);
      expect(err.code).toBe("Denied");
      expect(err.message).toContain("only the owner or creator");
    }
  }

  // Owner sees all timers (static + all dynamic) and all pending sleeps
  const ownerOverview = await owner.call(timerList, {});
  expect(ownerOverview.sleeps?.map((s) => s.key)).toEqual(["owner-sleep-1"]);
  expect(ownerOverview.timers?.map((t: TimerEntity) => String(t.name)).sort()).toEqual([
    "alice-job",
    "bob-job",
    "host-static",
    "owner-dyn",
  ]);

  // Static timers are immutable even for the owner (ValidationError on update/pause/resume/remove)
  for (const op of [
    host.call(timerUpdate, { name: "host-static", description: "cannot change" }),
    host.call(timerPause, { name: "host-static" }),
    host.call(timerResume, { name: "host-static" }),
    host.call(timerRemove, { name: "host-static" }),
  ]) {
    const err = await catchError(op);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain("static timers cannot be modified");
  }

  // Owner CAN also call over RPC and gets ValidationError code on static timers
  const ownerStaticErr = await catchError(owner.call(actionName("timer.remove"), { name: "host-static" }));
  expect(ownerStaticErr.code).toBe("ValidationError");

  // Owner CAN pause and remove another principal's dynamic timer
  const ownerPausedAlice = await owner.call(timerPause, { name: "alice-job" });
  expect(ownerPausedAlice.paused).toBe(true);
  const ownerRemovedAlice = await owner.call(timerRemove, { name: "alice-job" });
  expect(ownerRemovedAlice).toEqual({ name: timerId("alice-job"), removed: true });

  // Alice can pause/resume/remove her own remaining timer cleanly? Wait: bob can manage bob-job
  await bob.call(timerPause, { name: "bob-job" });
  await bob.call(timerResume, { name: "bob-job" });
  expect(await bob.call(timerRemove, { name: "bob-job" })).toEqual({ name: timerId("bob-job"), removed: true });
});
