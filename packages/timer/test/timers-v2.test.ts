// Timers v2: explicit TimerStatus, persistent generation, DST-safe previewSchedule / timer.preview,
// idempotent manual timer.trigger, overlap: "skip" (timer.skipped), consecutive-failure autoPauseAfter
// -> error_paused -> timer.resume reset, real workflow E2E integration, and Cockpit module compilation.

import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import {
  OWNER,
  UnknownId,
  ValidationError,
  action,
  actionName,
  grant,
  principalOf,
  record,
} from "@niwa-labs/core";
import type { RuleSpec, StoredRecord } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import type { Plugin } from "@niwa-labs/plugin";
import {
  connect,
  createNiwa,
  eventually,
  gate,
  requests,
  stubAction,
  tempHome,
  testClock,
  workflow,
} from "@niwa-labs/testing";
import type { Host, NiwaApi } from "@niwa-labs/testing";

import {
  nextCronDue,
  nextTimeOfDayInZone,
  previewSchedule,
  timer,
  timerCreate,
  timerGet,
  timerId,
  timerList,
  timerPause,
  timerPreview,
  timerRemove,
  timerResume,
  timerTrigger,
  timerUpdate,
  timers,
} from "../src/index.ts";
import type {
  TimerEntity,
  TimerFiredData,
  TimerPausedData,
  TimerSkippedData,
  TimersOptions,
} from "../src/index.ts";
import { compileWeeklyCron, formatWeeklyDow, parseSimpleWeeklyCron } from "../src/cockpit/timer-form.tsx";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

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
  extraPlugins?: readonly Plugin[];
}) {
  let homePath = opts.homePath;
  if (homePath === undefined) {
    const home = await tempHome();
    homes.push(home);
    homePath = home.path;
  }
  const clock = testClock(opts.start);
  const host = createNiwa({ home: homePath, clock });
  host.use(timers(opts.staticDefs ?? [], opts.timerOpts), ...(opts.extraPlugins ?? []));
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

async function catchError(promise: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await promise;
    throw new Error("expected promise to reject");
  } catch (err) {
    return err as Error & { code?: string };
  }
}

async function recordsOfType<T>(host: Host, type: string): Promise<Array<{ id: string; data: T }>> {
  const rows = (await host.records.read()).filter((r: StoredRecord) => r.type === type);
  return rows.map((r) => ({ id: String(r.id), data: r.data as T }));
}

/** Lightweight mock workflow plugin for fast deterministic overlap & failure tests. */
function fakeWorkflowPlugin() {
  const RunRequested = record("workflow.run.requested", z.record(z.string(), z.unknown()));
  const RunStarted = record("workflow.run.started", z.record(z.string(), z.unknown()));
  const RunSuperseded = record("workflow.run.superseded", z.record(z.string(), z.unknown()));
  const RunFinished = record("workflow.run.finished", z.record(z.string(), z.unknown()));

  return plugin("fake-workflow", (api) => {
    api.declare(RunRequested, RunStarted, RunSuperseded, RunFinished);
    api.action(
      action("fakewf.request", {
        description: "Emit workflow.run.requested",
        input: z.record(z.string(), z.unknown()),
        output: z.object({ id: z.string() }),
        recovery: "repeat",
        effect: "record",
        run: async (input) => {
          const rec = await api.emit(RunRequested, input);
          return { id: String(rec.id) };
        },
      }),
    );
    api.action(
      action("fakewf.supersede", {
        description: "Emit workflow.run.superseded",
        input: z.object({ run: z.string(), by: z.string() }),
        output: z.object({ id: z.string() }),
        recovery: "repeat",
        effect: "record",
        run: async (input) => {
          const rec = await api.emit(RunSuperseded, input);
          return { id: String(rec.id) };
        },
      }),
    );
    api.action(
      action("fakewf.finish", {
        description: "Emit workflow.run.finished",
        input: z.object({ run: z.string(), outcome: z.record(z.string(), z.unknown()) }),
        output: z.object({ id: z.string() }),
        recovery: "repeat",
        effect: "record",
        run: async (input) => {
          const rec = await api.emit(RunFinished, input);
          return { id: String(rec.id) };
        },
      }),
    );
  });
}

test("TimerStatus accurately distinguishes active, paused, completed, and expired across static and dynamic timers", async () => {
  const start = 1_700_000_000_000;
  const { host, clock } = await makeHost({
    start,
    staticDefs: [
      { id: "static-active", every: 10_000 },
      { id: "static-once", at: start + 1_000 },
      { id: "static-missed", at: start - 5_000, missed: "skip" },
    ],
    timerOpts: { minIntervalMs: 1_000 },
  });

  await host.call(timerCreate, { name: timerId("dyn-active"), schedule: { kind: "every", ms: 5_000 } });
  await host.call(timerCreate, { name: timerId("dyn-paused"), schedule: { kind: "every", ms: 5_000 } });
  await host.call(timerPause, { name: "dyn-paused" });
  await host.call(timerCreate, { name: timerId("dyn-capped"), schedule: { kind: "every", ms: 1_000 }, maxFires: 2 });
  await host.call(timerCreate, {
    name: timerId("dyn-expiring"),
    schedule: { kind: "every", ms: 1_000 },
    expiresAt: start + 2_500,
  });
  await host.call(timerCreate, { name: timerId("dyn-at-fire"), schedule: { kind: "at", at: start + 1_000 } });
  await host.call(timerCreate, { name: timerId("dyn-at-expire"), schedule: { kind: "at", at: start + 1_500 } });
  await host.call(timerPause, { name: "dyn-at-expire" });

  expect((await host.call(timerGet, { name: "static-active" })).status).toBe("active");
  expect((await host.call(timerGet, { name: "static-missed" })).status).toBe("expired");
  expect((await host.call(timerGet, { name: "dyn-active" })).status).toBe("active");
  expect((await host.call(timerGet, { name: "dyn-paused" })).status).toBe("paused");

  await clock.advance(3_000);
  // Resume one-shot whose scheduled `at` passed while paused -> expired (never fired)
  const expiredAt = await host.call(timerResume, { name: "dyn-at-expire" });
  expect(expiredAt.status).toBe("expired");
  expect(expiredAt.nextDue).toBeNull();

  expect((await host.call(timerGet, { name: "static-once" })).status).toBe("completed");
  expect((await host.call(timerGet, { name: "dyn-capped" })).status).toBe("completed");
  expect((await host.call(timerGet, { name: "dyn-expiring" })).status).toBe("expired");
  expect((await host.call(timerGet, { name: "dyn-at-fire" })).status).toBe("completed");

  // timer.list status filter returns matching subset
  const pausedList = await host.call(timerList, { section: "timers", status: "paused" });
  expect(pausedList.timers?.map((t) => String(t.name))).toEqual(["dyn-paused"]);
  const completedList = await host.call(timerList, { section: "timers", status: "completed" });
  expect(completedList.timers?.map((t) => String(t.name)).sort()).toEqual([
    "dyn-at-fire",
    "dyn-capped",
    "static-once",
  ]);
  const expiredList = await host.call(timerList, { section: "timers", status: "expired" });
  expect(expiredList.timers?.map((t) => String(t.name)).sort()).toEqual([
    "dyn-at-expire",
    "dyn-expiring",
    "static-missed",
  ]);
});

test("generation starts at 1, increments on schedule changes and remove+recreate, and persists across restart", async () => {
  const start = 1_700_000_000_000;
  const first = await makeHost({ start, timerOpts: { minIntervalMs: 1_000 } });
  const homePath = first.homePath;

  const created = await first.host.call(timerCreate, {
    name: timerId("gen-timer"),
    schedule: { kind: "every", ms: 2_000 },
  });
  expect(created.generation).toBe(1);

  // Updating metadata only or passing identical schedule does NOT bump generation
  const metaUpdated = await first.host.call(timerUpdate, {
    name: "gen-timer",
    description: "updated description",
    overlap: "skip",
    schedule: { kind: "every", ms: 2_000 },
  });
  expect(metaUpdated.generation).toBe(1);
  expect(metaUpdated.overlap).toBe("skip");

  // Changing schedule increments generation to 2
  const schedUpdated = await first.host.call(timerUpdate, {
    name: "gen-timer",
    schedule: { kind: "every", ms: 5_000 },
  });
  expect(schedUpdated.generation).toBe(2);

  // Removing and recreating with the same name increments generation to 3
  await first.host.call(timerRemove, { name: "gen-timer" });
  const recreated = await first.host.call(timerCreate, {
    name: timerId("gen-timer"),
    schedule: { kind: "daily", time: "09:00", timeZone: "UTC" },
  });
  expect(recreated.generation).toBe(3);

  await first.host.close();
  hosts.pop();

  // Survives restart identically
  const second = await makeHost({ start: start + 1_000, homePath, timerOpts: { minIntervalMs: 1_000 } });
  const afterRestart = await second.host.call(timerGet, { name: "gen-timer" });
  expect(afterRestart.generation).toBe(3);
  const afterRestartUpdate = await second.host.call(timerUpdate, {
    name: "gen-timer",
    schedule: { kind: "cron", expr: "0 10 * * *", timeZone: "UTC" },
  });
  expect(afterRestartUpdate.generation).toBe(4);
});

test("previewSchedule and timer.preview match live DST-safe scheduling and handle maxFires, expiresAt, one-shot, and errors", async () => {
  // America/New_York spring-forward DST transition: 2024-03-10 02:00 EST -> 03:00 EDT
  const beforeSpring = Date.UTC(2024, 2, 9, 5, 0, 0); // 2024-03-09 00:00 EST
  const dailyPreview = previewSchedule(
    { kind: "daily", time: "02:30", timeZone: "America/New_York" },
    { from: beforeSpring, count: 3 },
  );
  // Compare step-by-step against live nextTimeOfDayInZone
  const d1 = nextTimeOfDayInZone("02:30", beforeSpring, "America/New_York");
  const d2 = nextTimeOfDayInZone("02:30", d1, "America/New_York");
  const d3 = nextTimeOfDayInZone("02:30", d2, "America/New_York");
  expect(dailyPreview).toEqual({ times: [d1, d2, d3], exhausted: false });

  // America/New_York fall-back DST transition for cron (01:30 occurs twice on 2024-11-03)
  const fallMidnight = Date.UTC(2024, 10, 3, 4, 0, 0);
  const cronPreview = previewSchedule(
    { kind: "cron", expr: "30 1 * * *", timeZone: "America/New_York" },
    { from: fallMidnight, count: 3 },
  );
  const c1 = nextCronDue("30 1 * * *", fallMidnight, "America/New_York")!;
  const c2 = nextCronDue("30 1 * * *", c1, "America/New_York")!;
  const c3 = nextCronDue("30 1 * * *", c2, "America/New_York")!;
  expect(cronPreview).toEqual({ times: [c1, c2, c3], exhausted: false });
  expect(c2 - c1).toBe(1 * HOUR_MS);

  // maxFires === count marks exhausted: true; maxFires > count marks exhausted: false
  expect(previewSchedule({ kind: "every", ms: 1_000 }, { from: 10_000, count: 3, maxFires: 3 })).toEqual({
    times: [11_000, 12_000, 13_000],
    exhausted: true,
  });
  expect(previewSchedule({ kind: "every", ms: 1_000 }, { from: 10_000, count: 3, maxFires: 4 })).toEqual({
    times: [11_000, 12_000, 13_000],
    exhausted: false,
  });

  // expiresAt landing between occurrence 3 and 4 marks exhausted: true
  expect(previewSchedule({ kind: "every", ms: 1_000 }, { from: 10_000, count: 3, expiresAt: 13_500 })).toEqual({
    times: [11_000, 12_000, 13_000],
    exhausted: true,
  });
  expect(previewSchedule({ kind: "every", ms: 1_000 }, { from: 10_000, count: 5, expiresAt: 12_500 })).toEqual({
    times: [11_000, 12_000],
    exhausted: true,
  });

  // One-shot `at` is always exhausted; past `at` returns empty
  expect(previewSchedule({ kind: "at", at: 15_000 }, { from: 10_000, count: 5 })).toEqual({
    times: [15_000],
    exhausted: true,
  });
  expect(previewSchedule({ kind: "at", at: 9_000 }, { from: 10_000, count: 5 })).toEqual({
    times: [],
    exhausted: true,
  });

  // Impossible cron returns empty & exhausted
  expect(previewSchedule({ kind: "cron", expr: "0 0 30 2 *", timeZone: "UTC" }, { from: fallMidnight, count: 5 })).toEqual({
    times: [],
    exhausted: true,
  });

  // Action `timer.preview` defaults `from` to host clock and surfaces ValidationError on invalid input
  const start = Date.UTC(2024, 5, 10, 0, 0, 0);
  const { host } = await makeHost({ start });
  const actionResult = await host.call(timerPreview, {
    schedule: { kind: "every", ms: 60_000 },
    count: 4,
  });
  expect(actionResult).toEqual({
    times: [start + 60_000, start + 120_000, start + 180_000, start + 240_000],
    exhausted: false,
  });

  const badCron = await catchError(
    host.call(timerPreview, { schedule: { kind: "cron", expr: "bad cron" } }),
  );
  expect(badCron).toBeInstanceOf(ValidationError);

  const badTz = await catchError(
    host.call(timerPreview, { schedule: { kind: "daily", time: "09:00", timeZone: "Mars/Phobos" } }),
  );
  expect(badTz).toBeInstanceOf(ValidationError);
});

test("timer.trigger emits manual timer.fired without shifting nextDue or fireCount, enforces access, and deduplicates requestKey across restarts", async () => {
  const start = 1_700_000_000_000;
  const first = await makeHost({
    start,
    staticDefs: [timer.every(10 * MINUTE_MS, { id: "host-static" })],
    timerOpts: { minIntervalMs: 1_000 },
  });
  const homePath = first.homePath;

  const created = await first.host.call(timerCreate, {
    name: timerId("manual-job"),
    schedule: { kind: "every", ms: 10_000 },
    maxFires: 2,
    payload: { env: "prod" },
  });
  expect(created.nextDue).toBe(start + 10_000);
  expect(created.fireCount).toBe(0);

  // Trigger manually at start + 3_000 with requestKey
  await first.clock.advance(3_000);
  const trig1 = await first.host.call(timerTrigger, { name: "manual-job", requestKey: "rk-1" });
  expect(trig1.firing).toMatch(/^fire-[0-9a-f]{6,8}$/);
  expect(trig1.due).toBe(start + 3_000);
  expect(trig1.at).toBe(start + 3_000);
  expect(trig1.duplicate).toBeUndefined();

  // nextDue and scheduled fireCount MUST NOT shift!
  const afterManual = await first.host.call(timerGet, { name: "manual-job" });
  expect(afterManual.nextDue).toBe(start + 10_000);
  expect(afterManual.fireCount).toBe(0);
  expect(afterManual.lastFiring).toBe(trig1.firing);

  const firedRecords = await recordsOfType<TimerFiredData>(first.host, "timer.fired");
  expect(firedRecords).toHaveLength(1);
  expect(firedRecords[0]?.data).toEqual({
    timer: "manual-job",
    due: start + 3_000,
    at: start + 3_000,
    payload: { env: "prod" },
    owner: OWNER,
    triggerSource: "manual",
    requestKey: "rk-1",
  });

  // Repeating the same requestKey before restart returns duplicate: true without a new record
  await first.clock.advance(1_000);
  const dupBefore = await first.host.call(timerTrigger, { name: "manual-job", requestKey: "rk-1" });
  expect(dupBefore).toEqual({
    firing: trig1.firing,
    due: start + 3_000,
    at: start + 3_000,
    duplicate: true,
  });
  expect(await recordsOfType<TimerFiredData>(first.host, "timer.fired")).toHaveLength(1);

  // Triggering a paused timer works by default, and fails when allowPaused: false
  await first.host.call(timerCreate, { name: timerId("paused-job"), schedule: { kind: "every", ms: 10_000 } });
  await first.host.call(timerPause, { name: "paused-job" });
  const refusedPaused = await catchError(
    first.host.call(timerTrigger, { name: "paused-job", allowPaused: false }),
  );
  expect(refusedPaused).toBeInstanceOf(ValidationError);
  const allowedPaused = await first.host.call(timerTrigger, { name: "paused-job" });
  expect(allowedPaused.firing).toMatch(/^fire-[0-9a-f]{6,8}$/);
  expect((await first.host.call(timerGet, { name: "paused-job" })).status).toBe("paused");

  // Access control: owner cannot trigger static timer; non-owner cannot trigger foreign or static timers
  const staticErr = await catchError(first.host.call(timerTrigger, { name: "host-static" }));
  expect(staticErr).toBeInstanceOf(ValidationError);
  const missingErr = await catchError(first.host.call(timerTrigger, { name: "missing" }));
  expect(missingErr).toBeInstanceOf(UnknownId);

  const alice = await clientFor(first.host, homePath, "alice", ["timer.*"]);
  const foreignErr = await catchError(alice.call(timerTrigger, { name: "manual-job" }));
  expect(foreignErr.code).toBe("Denied");
  const staticClientErr = await catchError(alice.call(timerTrigger, { name: "host-static" }));
  expect(staticClientErr.code).toBe("Denied");

  await first.host.close();
  hosts.pop();

  // Reopen host and repeat the SAME requestKey -> STILL idempotent from journal!
  const second = await makeHost({
    start: start + 5_000,
    homePath,
    staticDefs: [timer.every(10 * MINUTE_MS, { id: "host-static" })],
    timerOpts: { minIntervalMs: 1_000 },
  });

  const dupAfterRestart = await second.host.call(timerTrigger, { name: "manual-job", requestKey: "rk-1" });
  expect(dupAfterRestart).toEqual({
    firing: trig1.firing,
    due: start + 3_000,
    at: start + 3_000,
    duplicate: true,
  });

  // Scheduled due still fires at exact original start + 10_000 with fireCount: 1 (unaffected by manual trigger)
  await second.clock.advance(5_000);
  const allManualJobFirings = (await recordsOfType<TimerFiredData>(second.host, "timer.fired")).filter(
    (r) => r.data.timer === "manual-job",
  );
  expect(allManualJobFirings).toHaveLength(2);
  expect(allManualJobFirings[1]?.data).toMatchObject({
    timer: "manual-job",
    due: start + 10_000,
    fireCount: 1,
  });
  expect(allManualJobFirings[1]?.data.triggerSource).toBeUndefined();
  expect((await second.host.call(timerGet, { name: "manual-job" })).fireCount).toBe(1);
});

test("overlap: skip emits timer.skipped while a triggered run is unfinished, advances nextDue, and resumes firing once finished", async () => {
  const start = 1_700_000_000_000;
  const first = await makeHost({
    start,
    timerOpts: { minIntervalMs: 1_000 },
    extraPlugins: [fakeWorkflowPlugin()],
  });
  const homePath = first.homePath;

  await first.host.call(timerCreate, {
    name: timerId("no-overlap"),
    schedule: { kind: "every", ms: 2_000 },
    overlap: "skip",
  });
  await first.host.call(timerCreate, {
    name: timerId("allow-parallel"),
    schedule: { kind: "every", ms: 2_000 },
    overlap: "parallel",
  });

  // Tick 1 at +2_000: both fire
  await first.clock.advance(2_000);
  const firings1 = await recordsOfType<TimerFiredData>(first.host, "timer.fired");
  const skipFiring1 = firings1.find((r) => r.data.timer === "no-overlap")!;
  const parFiring1 = firings1.find((r) => r.data.timer === "allow-parallel")!;
  expect(skipFiring1).toBeDefined();
  expect(parFiring1).toBeDefined();

  // Simulate workflow runs started for both timers (unfinished!)
  await first.host.call(actionName("fakewf.request"), {
    run: "run-aaaaaa",
    args: { id: skipFiring1.id, type: "timer.fired", data: skipFiring1.data },
  });
  await first.host.call(actionName("fakewf.request"), {
    run: "run-bbbbbb",
    args: { id: parFiring1.id, type: "timer.fired", data: parFiring1.data },
  });

  // Tick 2 at +4_000: no-overlap emits timer.skipped with activeRun="run-aaaaaa", allow-parallel fires normally
  await first.clock.advance(2_000);
  const skipped = await recordsOfType<TimerSkippedData>(first.host, "timer.skipped");
  expect(skipped).toHaveLength(1);
  expect(skipped[0]?.data).toEqual({
    timer: "no-overlap",
    due: start + 4_000,
    at: start + 4_000,
    reason: "overlap",
    activeRun: "run-aaaaaa",
  });

  const noOverlapState = await first.host.call(timerGet, { name: "no-overlap" });
  expect(noOverlapState.nextDue).toBe(start + 6_000);
  expect(noOverlapState.fireCount).toBe(1); // skipped tick did NOT increment fireCount!

  const parFirings = (await recordsOfType<TimerFiredData>(first.host, "timer.fired")).filter(
    (r) => r.data.timer === "allow-parallel",
  );
  expect(parFirings).toHaveLength(2);

  // Supersede run-aaaaaa -> run-cccccc and restart host: overlap protection MUST follow lineage across restart!
  await first.host.call(actionName("fakewf.supersede"), { run: "run-aaaaaa", by: "run-cccccc" });
  await first.host.call(actionName("fakewf.request"), { run: "run-cccccc", resumedFrom: "run-aaaaaa" });
  await first.host.close();
  hosts.pop();

  const second = await makeHost({
    start: start + 5_000,
    homePath,
    timerOpts: { minIntervalMs: 1_000 },
    extraPlugins: [fakeWorkflowPlugin()],
  });

  // Tick 3 at +6_000: still blocked by successor run-cccccc!
  await second.clock.advance(1_000);
  const skippedAfterRestart = await recordsOfType<TimerSkippedData>(second.host, "timer.skipped");
  expect(skippedAfterRestart).toHaveLength(2);
  expect(skippedAfterRestart[1]?.data).toMatchObject({
    timer: "no-overlap",
    due: start + 6_000,
    reason: "overlap",
    activeRun: "run-cccccc",
  });

  // Finish run-cccccc -> Tick 4 at +8_000 fires normally!
  await second.host.call(actionName("fakewf.finish"), { run: "run-cccccc", outcome: { status: "done", result: "ok" } });
  await second.clock.advance(2_000);
  const finalFirings = (await recordsOfType<TimerFiredData>(second.host, "timer.fired")).filter(
    (r) => r.data.timer === "no-overlap",
  );
  expect(finalFirings).toHaveLength(2);
  expect(finalFirings[1]?.data.due).toBe(start + 8_000);
  expect(finalFirings[1]?.data.fireCount).toBe(2);
});

test("consecutive-failure autoPauseAfter resets on success, transitions to error_paused on threshold, persists across restart, and resets on timer.resume", async () => {
  const start = 1_700_000_000_000;
  const first = await makeHost({
    start,
    timerOpts: { minIntervalMs: 1_000 },
    extraPlugins: [fakeWorkflowPlugin()],
  });
  const homePath = first.homePath;

  const created = await first.host.call(timerCreate, {
    name: timerId("fragile"),
    schedule: { kind: "every", ms: 2_000 },
    autoPauseAfter: 2,
  });
  expect(created.autoPauseAfter).toBe(2);
  expect(created.consecutiveFailures).toBe(0);
  expect(created.status).toBe("active");

  const startAndFinish = async (host: Host, runId: string, firingId: string, outcome: Record<string, unknown>) => {
    await host.call(actionName("fakewf.request"), { run: runId, trigger: firingId });
    await host.call(actionName("fakewf.finish"), { run: runId, outcome });
  };

  // Tick 1 -> fail (consecutiveFailures = 1)
  await first.clock.advance(2_000);
  let firings = await recordsOfType<TimerFiredData>(first.host, "timer.fired");
  await startAndFinish(first.host, "run-111111", firings[0]!.id, {
    status: "failed",
    error: { code: "output-invalid", message: "first boom", issues: [] },
  });
  let state = await first.host.call(timerGet, { name: "fragile" });
  expect(state.status).toBe("active");
  expect(state.consecutiveFailures).toBe(1);
  expect(state.lastError).toBe("first boom");

  // Tick 2 -> done (resets consecutiveFailures to 0 and clears lastError!)
  await first.clock.advance(2_000);
  firings = await recordsOfType<TimerFiredData>(first.host, "timer.fired");
  await startAndFinish(first.host, "run-222222", firings[1]!.id, { status: "done", result: true });
  state = await first.host.call(timerGet, { name: "fragile" });
  expect(state.status).toBe("active");
  expect(state.consecutiveFailures).toBe(0);
  expect(state.lastError).toBeUndefined();

  // Tick 3 -> fail #1
  await first.clock.advance(2_000);
  firings = await recordsOfType<TimerFiredData>(first.host, "timer.fired");
  await startAndFinish(first.host, "run-333333", firings[2]!.id, {
    status: "failed",
    error: { code: "output-invalid", message: "err-a", issues: [] },
  });
  expect((await first.host.call(timerGet, { name: "fragile" })).status).toBe("active");

  // Tick 4 -> fail #2 -> hits autoPauseAfter=2 -> emits timer.paused(reason: "error_paused")!
  await first.clock.advance(2_000);
  firings = await recordsOfType<TimerFiredData>(first.host, "timer.fired");
  await startAndFinish(first.host, "run-444444", firings[3]!.id, {
    status: "failed",
    error: { code: "output-invalid", message: "err-b", issues: [] },
  });

  await eventually(async () => {
    const pauses = await recordsOfType<TimerPausedData>(first.host, "timer.paused");
    return pauses.some((p) => p.data.name === "fragile" && p.data.paused && p.data.reason === "error_paused");
  }, 5_000, "timer.paused with reason error_paused should be emitted");

  state = await first.host.call(timerGet, { name: "fragile" });
  expect(state.status).toBe("error_paused");
  expect(state.paused).toBe(true);
  expect(state.nextDue).toBeNull();
  expect(state.consecutiveFailures).toBe(2);
  expect(state.lastError).toBe("err-b");

  // Advancing clock while error_paused fires nothing
  await first.clock.advance(10_000);
  expect(await recordsOfType<TimerFiredData>(first.host, "timer.fired")).toHaveLength(4);

  // Restart preserves error_paused + consecutiveFailures + lastError without emitting duplicate pause
  await first.host.close();
  hosts.pop();

  const second = await makeHost({
    start: start + 20_000,
    homePath,
    timerOpts: { minIntervalMs: 1_000 },
    extraPlugins: [fakeWorkflowPlugin()],
  });
  const afterRestart = await second.host.call(timerGet, { name: "fragile" });
  expect(afterRestart.status).toBe("error_paused");
  expect(afterRestart.consecutiveFailures).toBe(2);
  expect(afterRestart.lastError).toBe("err-b");
  expect(await recordsOfType<TimerPausedData>(second.host, "timer.paused")).toHaveLength(1);

  // timer.resume clears error_paused, resets consecutiveFailures to 0, clears lastError, and resumes without burst
  const resumed = await second.host.call(timerResume, { name: "fragile" });
  expect(resumed.status).toBe("active");
  expect(resumed.paused).toBeUndefined();
  expect(resumed.consecutiveFailures).toBe(0);
  expect(resumed.lastError).toBeUndefined();
  expect(resumed.nextDue).toBe(start + 22_000);

  await second.clock.advance(1_999);
  expect(await recordsOfType<TimerFiredData>(second.host, "timer.fired")).toHaveLength(4);
  await second.clock.advance(1);
  expect(await recordsOfType<TimerFiredData>(second.host, "timer.fired")).toHaveLength(5);
});

test("real workflow E2E: overlap: skip skips while real workflow is gated, and autoPauseAfter pauses on real output-invalid failures", async () => {
  const start = 1_700_000_000_000;
  const home = await tempHome();
  homes.push(home);
  const clock = testClock(start);
  const gateAction = stubAction("demo.wait", {
    home: home.path,
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
    recovery: "repeat",
    gate: "release-wf",
    result: () => ({ ok: true }),
  });
  const demoPlugin = plugin("demo", (api) => {
    api.action(gateAction);
  });

  const host = createNiwa({ home: home.path, clock });
  host.use(requests(), timers([], { minIntervalMs: 1 }), demoPlugin, workflow());
  await host.serve();
  hosts.push(host);

  await mkdir(home.path, { recursive: true });
  const slowScript = join(home.path, "slow.ts");
  await writeFile(
    slowScript,
    [
      'export default workflow({',
      '  description: "Gated workflow triggered by timer",',
      '  on: [{ type: "timer.fired", filter: { timer: "e2e-skip" } }],',
      '  uses: ["demo.wait"],',
      '  output: z.object({ ok: z.boolean() }),',
      '}, async () => {',
      '  return await niwa.demo.wait({}, { label: "wait-gate" });',
      '});',
    ].join("\n"),
  );
  const badOutputScript = join(home.path, "bad-output.ts");
  await writeFile(
    badOutputScript,
    [
      'export default workflow({',
      '  description: "Fails output validation on timer",',
      '  on: [{ type: "timer.fired", filter: { timer: "e2e-fail" } }],',
      '  output: z.object({ count: z.number() }),',
      '}, async () => {',
      '  return { count: "not-a-number" as unknown as number };',
      '});',
    ].join("\n"),
  );

  await host.call(timerCreate, {
    name: timerId("e2e-skip"),
    schedule: { kind: "every", ms: 2_000 },
    overlap: "skip",
  });
  await host.call(timerCreate, {
    name: timerId("e2e-fail"),
    schedule: { kind: "every", ms: 2_000 },
    autoPauseAfter: 2,
  });

  const slowReg = (await host.call(actionName("workflow.register"), { file: slowScript })) as { id: string };
  await host.call(actionName("workflow.install"), { id: slowReg.id, description: "Watch e2e-skip" });
  const badReg = (await host.call(actionName("workflow.register"), { file: badOutputScript })) as { id: string };
  await host.call(actionName("workflow.install"), { id: badReg.id, description: "Watch e2e-fail" });

  // Tick 1: starts slow run (blocked on gate) AND fails bad-output run #1
  await clock.advance(2_000);
  await eventually(
    async () => (await recordsOfType(host, "workflow.run.requested")).length >= 2,
    20_000,
    "both workflows should start",
  );
  await eventually(
    async () => (await recordsOfType(host, "workflow.run.finished")).length >= 1,
    20_000,
    "bad-output run #1 should finish with failed outcome",
  );

  // Verify e2e-fail counted failure #1
  await eventually(
    async () => (await host.call(timerGet, { name: "e2e-fail" })).consecutiveFailures === 1,
    5_000,
    "e2e-fail should record 1 consecutive failure",
  );

  // Tick 2 while slow run is still blocked on gate:
  // - e2e-skip emits timer.skipped(reason: "overlap", activeRun: run-...)
  // - e2e-fail fires #2 -> run #2 fails -> auto-pauses e2e-fail as error_paused!
  await clock.advance(2_000);
  const skips = await recordsOfType<TimerSkippedData>(host, "timer.skipped");
  expect(skips).toHaveLength(1);
  expect(skips[0]?.data.timer).toBe("e2e-skip");
  expect(skips[0]?.data.reason).toBe("overlap");
  expect(skips[0]?.data.activeRun).toMatch(/^run-/);

  await eventually(
    async () => (await host.call(timerGet, { name: "e2e-fail" })).status === "error_paused",
    20_000,
    "e2e-fail should auto-pause into error_paused after 2 real workflow failures",
  );
  const failedState = await host.call(timerGet, { name: "e2e-fail" });
  expect(failedState.consecutiveFailures).toBe(2);
  expect(failedState.lastError).toBeTruthy();

  // Open gate so slow run finishes -> next tick fires e2e-skip again
  gate(home.path, "release-wf").open();
  await eventually(
    async () => (await recordsOfType(host, "workflow.run.finished")).length >= 3,
    20_000,
    "gated slow run should finish once gate opens",
  );
  await clock.advance(2_000);
  const skipFirings = (await recordsOfType<TimerFiredData>(host, "timer.fired")).filter(
    (r) => r.data.timer === "e2e-skip",
  );
  expect(skipFirings).toHaveLength(2);
}, 60_000);

test("Cockpit weekly cron helpers and browser bundle compilation succeed cleanly", async () => {
  expect(formatWeeklyDow([1, 2, 3, 4, 5])).toBe("1-5");
  expect(formatWeeklyDow([1, 3, 5])).toBe("1,3,5");
  expect(formatWeeklyDow([0, 1, 2, 3, 4, 5, 6])).toBe("*");
  expect(formatWeeklyDow([])).toBeUndefined();
  expect(compileWeeklyCron("09:30", [1, 2, 3, 4, 5])).toBe("30 9 * * 1-5");
  expect(parseSimpleWeeklyCron("30 9 * * 1-5")).toEqual({ time: "09:30", days: [1, 2, 3, 4, 5] });
  expect(parseSimpleWeeklyCron("*/15 * * * *")).toBeUndefined();

  const entry = fileURLToPath(new URL("../src/cockpit/index.tsx", import.meta.url));
  const shared = [
    "react",
    "react/jsx-runtime",
    "react/compiler-runtime",
    "react-dom",
    "react-dom/client",
    "@tanstack/react-query",
    "@niwa-labs/cockpit-sdk",
    "@niwa-labs/ui-kit",
    "zod",
    "zod/v4",
  ];
  const sharedSet = new Set(shared);
  const result = await Bun.build({
    throw: false,
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    minify: true,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    jsx: { runtime: "automatic", importSource: "react", development: false },
    plugins: [
      {
        name: "shared-externals",
        setup(build) {
          build.onResolve({ filter: /^[^./]/ }, (args) => {
            if (sharedSet.has(args.path)) return { path: args.path, external: true };
            return undefined;
          });
        },
      },
    ],
  });
  expect(result.success, result.logs.map((l) => l.message).join("\n")).toBe(true);
  expect(result.outputs.length).toBeGreaterThan(0);
});
