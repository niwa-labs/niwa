// Dynamic timers + workflow `timer.fired` triggers: guide discovery, static filter checking,
// and full E2E execution on a minimal host (no `git` plugin) under a narrowed client grant,
// including pause/resume, cleanup, and narrowing/revoking installer rights.

import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { actionName, grant, principalOf } from "@niwa-labs/core";
import type { RuleSpec, StoredRecord } from "@niwa-labs/core";
import { kvGet } from "@niwa-labs/kv/records";
import {
  connect,
  connectAsOwner,
  createNiwa,
  eventually,
  kv,
  requests,
  tempHome,
  testClock,
  timers,
} from "@niwa-labs/testing";
import type { Host, NiwaApi, TestClock } from "@niwa-labs/testing";
import { timerCreate, timerId, timerPause, timerRemove, timerResume } from "@niwa-labs/timer/records";

import {
  workflow,
  workflowCheck,
  workflowGuide,
  workflowInstall,
  workflowRegister,
  workflowUninstall,
} from "../src/index.ts";

const START = 1_700_000_000_000;

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];
const clients: NiwaApi[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
});

/** Minimal host with requests, timers(minIntervalMs=1), kv, and workflow — explicitly NO git plugin. */
async function minimalHost(): Promise<{ host: Host; clock: TestClock; home: string }> {
  const home = await tempHome();
  homes.push(home);
  const clock = testClock(START);
  const host = createNiwa({ home: home.path, clock });
  host.use(requests(), timers([], { minIntervalMs: 1 }), kv(), workflow());
  await host.serve();
  hosts.push(host);
  return { host, clock, home: home.path };
}

async function clientWith(host: Host, home: string, name: string, rules: readonly RuleSpec[]): Promise<NiwaApi> {
  const token = host.issueToken(principalOf("session", name), { grant: grant(rules) });
  const client = await connect({ home, id: `session:${name}`, token });
  clients.push(client);
  return client;
}

async function scriptIn(home: string, name: string, lines: readonly string[]): Promise<string> {
  await mkdir(home, { recursive: true });
  const file = join(home, name);
  await writeFile(file, lines.join("\n"));
  return file;
}

const ofType = (records: readonly StoredRecord[], type: string): StoredRecord[] =>
  records.filter((row) => row.type === type);

async function finishedRuns(host: Host): Promise<StoredRecord[]> {
  return ofType(await host.records.read(), "workflow.run.finished");
}

async function pausedRuns(host: Host): Promise<StoredRecord[]> {
  return ofType(await host.records.read(), "workflow.run.paused");
}

async function requestedRuns(host: Host): Promise<StoredRecord[]> {
  return ofType(await host.records.read(), "workflow.run.requested");
}

test("workflow.guide exposes timer.fired in triggers and documents timer.create + timer.fired in the triggers chapter", async () => {
  const { host } = await minimalHost();

  // Verify the host genuinely has no git plugin loaded
  const status = (await host.call(actionName("niwa.host.status"), {})) as { plugins: Array<{ name: string }> };
  expect(status.plugins.map((p) => p.name)).not.toContain("git");

  const overview = await host.call(workflowGuide, {});
  expect(overview.section).toBe("overview");
  expect(overview.triggers).toContain("timer.fired");

  const triggersChapter = await host.call(workflowGuide, { section: "guide", names: ["triggers"] });
  const content = (triggersChapter.chapters ?? []).map((c) => c.content).join("\n");
  expect(content).toContain("timer.create");
  expect(content).toContain("timer.fired");
}, 30_000);

test("workflow.check accepts valid timer.fired filters (timer and payload.*) and rejects invalid filter fields or types", async () => {
  const { host, home } = await minimalHost();

  const byTimer = await scriptIn(home, "by-timer.ts", [
    'export default workflow({',
    '  description: "React to one named dynamic timer",',
    '  on: [{ type: "timer.fired", filter: { timer: "dyn-1" } }],',
    '  output: z.object({ timer: z.string(), due: z.number(), at: z.number(), fireCount: z.number().optional() }),',
    '}, async (trigger) => {',
    '  return { timer: trigger.data.timer, due: trigger.data.due, at: trigger.data.at, fireCount: trigger.data.fireCount };',
    '});',
  ]);
  const byTimerReport = await host.call(workflowCheck, { file: byTimer });
  expect(byTimerReport.ok).toBe(true);
  expect(byTimerReport.errors ?? []).toEqual([]);

  const byPayload = await scriptIn(home, "by-payload.ts", [
    'export default workflow({',
    '  description: "React to dynamic timer payload kind",',
    '  on: [{ type: "timer.fired", filter: { "payload.kind": "check" } }],',
    '  output: z.object({ timer: z.string(), kind: z.string() }),',
    '}, async (trigger) => {',
    '  return { timer: trigger.data.timer, kind: String(trigger.data.payload?.kind ?? "") };',
    '});',
  ]);
  const byPayloadReport = await host.call(workflowCheck, { file: byPayload });
  expect(byPayloadReport.ok).toBe(true);
  expect(byPayloadReport.errors ?? []).toEqual([]);

  const bogusField = await scriptIn(home, "bogus-field.ts", [
    'export default workflow({',
    '  description: "Invalid filter field",',
    '  on: [{ type: "timer.fired", filter: { bogus: 1 } }],',
    '}, async () => {});',
  ]);
  const bogusReport = await host.call(workflowCheck, { file: bogusField });
  expect(bogusReport.ok).toBe(false);
  expect(bogusReport.errors.some((e) => e.code === "on" && e.message.includes('"bogus"'))).toBe(true);

  const wrongType = await scriptIn(home, "wrong-type.ts", [
    'export default workflow({',
    '  description: "Invalid filter value type",',
    '  on: [{ type: "timer.fired", filter: { timer: 123 } }],',
    '}, async () => {});',
  ]);
  const wrongTypeReport = await host.call(workflowCheck, { file: wrongType });
  expect(wrongTypeReport.ok).toBe(false);
  expect(wrongTypeReport.errors.some((e) => e.code === "on" && e.message.includes('"timer"'))).toBe(true);
}, 30_000);

test("narrowed client E2E: timer.create -> register + install on timer.fired -> ticks -> pause/resume -> remove + uninstall", async () => {
  const { host, clock, home } = await minimalHost();
  const owner = await connectAsOwner(home);
  clients.push(owner);

  // Narrowed client: timer.*, workflow.*, kv.set — explicitly NO kv.delete
  const worker = await clientWith(host, home, "worker", ["timer.*", "workflow.*", "kv.set"]);

  // Confirm a script requesting kv.delete is refused under the narrowed client
  const forbiddenFile = await scriptIn(home, "forbidden.ts", [
    'export default workflow({',
    '  description: "Tries to use kv.delete",',
    '  on: [{ type: "timer.fired", filter: { timer: "dyn-1" } }],',
    '  uses: ["kv.delete"],',
    '}, async () => {',
    '  await niwa.kv.delete({ namespace: "ticks", key: "x" });',
    '});',
  ]);
  const forbiddenCheck = await worker.call(workflowCheck, { file: forbiddenFile });
  expect(forbiddenCheck.ok).toBe(false);

  // Create recurring dynamic timer with structured payload, plus an unrelated timer to verify filter isolation
  const created = await worker.call(timerCreate, {
    name: timerId("dyn-1"),
    description: "periodic health check",
    schedule: { kind: "every", ms: 1_000 },
    payload: { kind: "check", tag: "v1" },
  });
  expect(created.nextDue).toBe(START + 1_000);
  await worker.call(timerCreate, {
    name: timerId("dyn-ignored"),
    schedule: { kind: "every", ms: 1_000 },
    payload: { kind: "other", tag: "v1" },
  });

  // Register and install a workflow subscribed by payload.kind (and verify trigger.data fields)
  const watcherFile = await scriptIn(home, "timer-watcher.ts", [
    'export default workflow({',
    '  description: "Record dynamic timer firings into kv",',
    '  on: [{ type: "timer.fired", filter: { "payload.kind": "check" } }],',
    '  uses: ["kv.set"],',
    '  output: z.object({',
    '    timer: z.string(),',
    '    due: z.number(),',
    '    at: z.number(),',
    '    fireCount: z.number(),',
    '    kind: z.string(),',
    '    tag: z.string(),',
    '  }),',
    '}, async (trigger) => {',
    '  const payload = (trigger.data.payload ?? {}) as { kind?: string; tag?: string };',
    '  const fireCount = trigger.data.fireCount ?? 0;',
    '  const record = {',
    '    timer: trigger.data.timer,',
    '    due: trigger.data.due,',
    '    at: trigger.data.at,',
    '    fireCount,',
    '    kind: String(payload.kind ?? ""),',
    '    tag: String(payload.tag ?? ""),',
    '  };',
    '  await niwa.kv.set({ namespace: "ticks", key: `tick-${String(fireCount)}`, value: record }, { label: "save-tick" });',
    '  return record;',
    '});',
  ]);

  const registered = await worker.call(workflowRegister, { file: watcherFile });
  expect(registered.id).toMatch(/^wf-/);

  const installed = await worker.call(workflowInstall, {
    id: registered.id,
    description: "Watch dyn-1 check ticks",
  });
  expect(installed.id).toMatch(/^sub-/);
  expect(installed.profile).toBe(`wf:${installed.id}`);

  // Verify the installed profile wf:<sub-...> is strictly narrowed to kv.set (plus emit) and NOT kv.delete or timer.*
  const profile = (await owner.call(actionName("access.profile.get"), { name: installed.profile })) as {
    name: string;
    rules: string[];
  };
  expect(profile.rules).toContain("call:kv.set");
  expect(profile.rules.some((r) => r.includes("kv.delete"))).toBe(false);
  expect(profile.rules.some((r) => r.includes("timer."))).toBe(false);

  // Tick 1: advance clock 1s -> both timers fire, but ONLY dyn-1 (payload.kind="check") wakes the workflow
  await clock.advance(1_000);
  await eventually(async () => (await finishedRuns(host)).length === 1, 20_000, "first timer tick should finish a run");
  await Bun.sleep(150);
  expect(await requestedRuns(host)).toHaveLength(1);
  expect(ofType(await host.records.read(), "timer.fired")).toHaveLength(2);

  const tick1 = await host.call(kvGet, { namespace: "ticks", key: "tick-1" });
  expect(tick1.entry?.value).toEqual({
    timer: "dyn-1",
    due: START + 1_000,
    at: START + 1_000,
    fireCount: 1,
    kind: "check",
    tag: "v1",
  });
  expect(((await finishedRuns(host))[0]?.data as { outcome?: { result?: unknown } }).outcome?.result).toEqual(
    tick1.entry?.value,
  );

  // Tick 2: second firing wakes a second run
  await clock.advance(1_000);
  await eventually(async () => (await finishedRuns(host)).length === 2, 20_000, "second timer tick should finish a run");
  const tick2 = await host.call(kvGet, { namespace: "ticks", key: "tick-2" });
  expect(tick2.entry?.value).toMatchObject({ timer: "dyn-1", due: START + 2_000, fireCount: 2, tag: "v1" });

  // Pause timer: advancing 5s across missed intervals produces zero firings and zero new runs
  await worker.call(timerPause, { name: "dyn-1" });
  await clock.advance(5_000);
  await Bun.sleep(250);
  expect(await finishedRuns(host)).toHaveLength(2);
  expect(await requestedRuns(host)).toHaveLength(2);

  // Resume timer: recomputes nextDue from now (START + 7_000 + 1_000 = START + 8_000), no burst
  const resumed = await worker.call(timerResume, { name: "dyn-1" });
  expect(resumed.nextDue).toBe(START + 8_000);
  await clock.advance(999);
  await Bun.sleep(200);
  expect(await requestedRuns(host)).toHaveLength(2);

  // Reach recomputed due -> tick 3 wakes run 3
  await clock.advance(1);
  await eventually(async () => (await finishedRuns(host)).length === 3, 20_000, "resumed timer tick should finish a run");
  const tick3 = await host.call(kvGet, { namespace: "ticks", key: "tick-3" });
  expect(tick3.entry?.value).toMatchObject({ timer: "dyn-1", due: START + 8_000, fireCount: 3, tag: "v1" });

  // Cleanup: timer.remove + workflow.uninstall stops all future firings and runs cleanly
  await worker.call(timerRemove, { name: "dyn-1" });
  await worker.call(timerRemove, { name: "dyn-ignored" });
  await worker.call(workflowUninstall, { id: installed.id });
  await clock.advance(10_000);
  await Bun.sleep(250);
  expect(await requestedRuns(host)).toHaveLength(3);
  expect(await finishedRuns(host)).toHaveLength(3);
}, 60_000);

test("narrowing or revoking the installer's rights blocks subsequent timer firings from unauthorized actions", async () => {
  const { host, clock, home } = await minimalHost();
  const owner = await connectAsOwner(home);
  clients.push(owner);

  const workerPrincipal = principalOf("session", "limited-worker");
  const worker = await clientWith(host, home, "limited-worker", ["timer.*", "workflow.*", "kv.set"]);

  await worker.call(timerCreate, {
    name: timerId("guarded-timer"),
    schedule: { kind: "every", ms: 1_000 },
    payload: { kind: "audit" },
  });

  const file = await scriptIn(home, "guarded.ts", [
    'export default workflow({',
    '  description: "Writes tick to kv on guarded-timer",',
    '  on: [{ type: "timer.fired", filter: { timer: "guarded-timer" } }],',
    '  uses: ["kv.set"],',
    '  output: z.number(),',
    '}, async (trigger) => {',
    '  const n = trigger.data.fireCount ?? 0;',
    '  await niwa.kv.set({ namespace: "guarded", key: `n-${String(n)}`, value: n }, { label: "write-kv" });',
    '  return n;',
    '});',
  ]);
  const reg = await worker.call(workflowRegister, { file });
  await worker.call(workflowInstall, { id: reg.id, description: "Guarded timer watcher" });

  // 1. Before narrowing: tick 1 succeeds and writes kv
  await clock.advance(1_000);
  await eventually(async () => (await finishedRuns(host)).length === 1, 20_000, "tick 1 should succeed");
  expect((await host.call(kvGet, { namespace: "guarded", key: "n-1" })).entry?.value).toBe(1);

  // 2. Narrow installer's grant by removing `kv.set`: tick 2 spawns a run without kv.set,
  //    so kv.set is denied (run pauses and never writes n-2 to kv)
  await owner.call(actionName("access.grant.change"), {
    principal: workerPrincipal,
    rules: ["timer.*", "workflow.*"],
  });
  await clock.advance(1_000);
  await eventually(async () => (await pausedRuns(host)).length === 1, 20_000, "tick 2 should pause on denied kv.set");
  expect((await host.call(kvGet, { namespace: "guarded", key: "n-2" })).entry).toBeNull();
  expect(await finishedRuns(host)).toHaveLength(1);

  // 3. Revoke installer's grant completely: tick 3 does not even start a run
  await owner.call(actionName("access.grant.close"), {
    principal: workerPrincipal,
    reason: "revoked by test",
  });
  const runsBeforeRevokedTick = (await requestedRuns(host)).length;
  expect(runsBeforeRevokedTick).toBe(2);

  await clock.advance(1_000);
  await eventually(
    async () => ofType(await host.records.read(), "timer.fired").length === 3,
    10_000,
    "timer itself still fires",
  );
  await Bun.sleep(300);
  expect(await requestedRuns(host)).toHaveLength(runsBeforeRevokedTick);
  expect((await host.call(kvGet, { namespace: "guarded", key: "n-3" })).entry).toBeNull();
}, 60_000);
