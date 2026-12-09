// The calls an agent uses to drive a run: `workflow.start` with `wait`, `workflow.wait` and
// `workflow.runs`. No model is involved: the scripts finish, fail or ask.

import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { actionName, grant, principalOf } from "@niwa-labs/core";
import { connect, createNiwa, eventually, requests, timers, tempHome } from "@niwa-labs/testing";
import type { Host, NiwaApi } from "@niwa-labs/testing";
import { workflow } from "../src/index.ts";
import type { RunStatus } from "../src/status.ts";

const START = actionName("workflow.start");
const WAIT = actionName("workflow.wait");
const RUNS = actionName("workflow.runs");

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
});

async function served(): Promise<{ host: Host; home: string }> {
  const home = await tempHome();
  homes.push(home);
  const host = createNiwa({ home: home.path });
  host.use(requests(), timers([]), workflow());
  await host.serve();
  hosts.push(host);
  return { host, home: home.path };
}

async function scriptIn(home: string, name: string, lines: readonly string[]): Promise<string> {
  await mkdir(home, { recursive: true });
  const file = join(home, name);
  await writeFile(file, lines.join("\n"));
  return file;
}

const statusOf = async (host: Host, run: string, timeoutMs?: number): Promise<RunStatus> =>
  (await host.call(WAIT, { run, ...(timeoutMs === undefined ? {} : { timeoutMs }) })) as RunStatus;

test("start with wait answers with the result when the run finishes", async () => {
  const { host, home } = await served();
  const file = await scriptIn(home, "done.js", ["export default workflow({ output: z.json() }, async () => { return { answer: 42 }; });"]);
  const started = (await host.call(START, { file, wait: true, timeoutMs: 20_000 })) as RunStatus & { finished: boolean };
  expect(started.run).toMatch(/^run-[0-9a-f]{6,8}$/);
  expect(started).toMatchObject({ state: "finished", finished: true, outcome: { status: "done", result: { answer: 42 } } });
  expect(started.requests).toBeUndefined();
  // Waiting for a run that has ended answers at once.
  expect(await statusOf(host, started.run)).toMatchObject({ state: "finished", outcome: { status: "done", result: { answer: 42 } } });
}, 30_000);

test("wait returns a paused run with its reason and choices", async () => {
  const { host, home } = await served();
  const file = await scriptIn(home, "boom.js", ['export default workflow({}, async () => { throw new Error("boom"); });']);
  const runBoom = ((await host.call(START, { file })) as { run: string }).run;
  const paused = await statusOf(host, runBoom, 20_000);
  expect(paused.state).toBe("paused");
  expect(paused.reason).toContain("boom");
  // An error of the script outside any step has no step to skip.
  expect(paused.choices).toEqual(["retry", "cancel"]);

  const listed = (await host.call(RUNS, {})) as { entries: Array<{ run: string; name: string; state: string; about?: string }>; total: number };
  expect(listed.total).toBe(1);
  expect(listed.entries).toHaveLength(1);
  expect(listed.entries[0]).toMatchObject({ run: runBoom, name: "boom", state: "paused" });
  expect(listed.entries[0]?.about).toContain("boom");
}, 30_000);

test("the end of the timeout is not an error: the run is running, and says what it asked", async () => {
  const { host, home } = await served();
  const file = await scriptIn(home, "asks.js", ['export default workflow({ output: z.json() }, async () => { return await ask.confirm("go on?"); });']);
  const runAsks = ((await host.call(START, { file })) as { run: string }).run;
  const started = Date.now();
  let status = await statusOf(host, runAsks, 300);
  // The question may not be written yet at the first look: the run asks once it has started.
  while ((status.requests?.length ?? 0) === 0 && Date.now() - started < 20_000) status = await statusOf(host, runAsks, 300);
  expect(status.state).toBe("running");
  expect(status.requests).toHaveLength(1);
  const { entries } = (await host.call(RUNS, {})) as { entries: Array<{ run: string; state: string; waiting?: string; requests?: number }> };
  expect(entries[0]).toMatchObject({ run: runAsks, state: "running", requests: 1 });
  expect(entries[0]?.waiting).toMatch(/^ask req-[0-9a-f]{6,8}$/);
  expect(status.waiting).toBe(`ask ${status.requests?.[0]}`);
}, 30_000);

test("runs lists by state and keeps the latest ones; an unknown run is refused", async () => {
  const { host, home } = await served();
  const done = await scriptIn(home, "ok.js", ["export default workflow({ output: z.number() }, async () => { return 1; });"]);
  const boom = await scriptIn(home, "bad.js", ['export default workflow({}, async () => { throw new Error("no"); });']);
  const finished: string[] = [];
  for (let n = 0; n < 2; n += 1) finished.push(((await host.call(START, { file: done, wait: true })) as { run: string }).run);
  const run3 = ((await host.call(START, { file: boom, wait: true, timeoutMs: 20_000 })) as { run: string }).run;

  const entryIds = async (input: Record<string, unknown>): Promise<string[]> =>
    ((await host.call(RUNS, input)) as { entries: Array<{ run: string }> }).entries.map((entry) => entry.run);
  expect(await entryIds({})).toHaveLength(3);
  expect(await entryIds({ state: "finished" })).toEqual([...finished].reverse());
  expect(await entryIds({ state: "paused" })).toEqual([run3]);
  expect(await entryIds({ limit: 1 })).toEqual([run3]);
  await expect(statusOf(host, "run-ffffff")).rejects.toThrow('no run "run-ffffff"');
}, 30_000);

test("a read filtered by run gives everything about that run: its records, its steps and its questions, and nothing of another run", async () => {
  const { host, home } = await served();
  const asks = await scriptIn(home, "asker.js", ['export default workflow({ output: z.json() }, async () => { return await ask.confirm("one?"); });']);
  const other = await scriptIn(home, "other.js", ["export default workflow({ output: z.number() }, async () => { return 2; });"]);
  const runMine = ((await host.call(START, { file: asks })) as { run: string }).run;
  const runOther = ((await host.call(START, { file: other, wait: true })) as { run: string }).run;
  const started = Date.now();
  while (((await statusOf(host, runMine, 300)).requests?.length ?? 0) === 0 && Date.now() - started < 20_000) continue;

  const read = (await host.call(actionName("niwa.records.search"), { filter: { run: runMine }, detail: "record" })) as { records: Array<{ type: string; data: { run?: string } }> };
  const types = read.records.map((row) => String(row.type));
  expect(types).toContain("workflow.run.requested");
  expect(types).toContain("request.created");
  expect(types.some((type) => type.startsWith("workflow.step."))).toBe(true);
  expect(read.records.some((row) => row.data.run === runOther)).toBe(false);
  expect(types).not.toContain("workflow.run.finished");
}, 30_000);

test("a run paused for a revision, that only cancel answers, is paused and not finished", async () => {
  const { host, home } = await served();
  const body = (limit: number): string =>
    `export default workflow({ uses: ["niwa.records.read"] }, async () => { await call("niwa.records.read", { limit: ${limit} }); throw new Error("x"); });`;
  const file = await scriptIn(home, "edit.js", [body(1)]);
  const runEdit = ((await host.call(START, { file })) as { run: string }).run;
  expect((await statusOf(host, runEdit, 20_000)).state).toBe("paused");
  await writeFile(file, body(2));
  // A retry of the pause meets the edited script: the run waits for a revision or a cancel.
  await host.call(actionName("workflow.resume"), { run: runEdit, choice: "retry" });
  await eventually(async () => (await statusOf(host, runEdit, 300)).choices?.length === 1, 10_000, "the run should wait for a revision");
  const shown = await statusOf(host, runEdit, 300);
  expect(shown).toMatchObject({ state: "paused", choices: ["cancel"] });
  const { entries } = (await host.call(RUNS, {})) as { entries: Array<{ run: string; state: string }> };
  expect(entries[0]).toMatchObject({ run: runEdit, state: "paused" });
  await host.call(actionName("workflow.cancel"), { run: runEdit });
  expect(await statusOf(host, runEdit)).toMatchObject({ state: "finished", outcome: { status: "cancelled" } });
}, 30_000);

test("a client that is not the owner waits for and lists only the runs it started", async () => {
  const { host, home } = await served();
  const file = await scriptIn(home, "mine.js", ["export default workflow({ output: z.number() }, async () => { return 1; });"]);
  const clients: NiwaApi[] = [];
  const holding = async (name: string): Promise<NiwaApi> => {
    const secret = host.issueToken(principalOf("session", name), { grant: grant(["workflow.start", "workflow.wait", "workflow.runs"]) });
    const client = await connect({ home, id: `session:${name}`, token: secret });
    clients.push(client);
    return client;
  };
  try {
    const first = await holding("first");
    const second = await holding("second");
    const runFirst = ((await first.call(START, { file, wait: true, timeoutMs: 20_000 })) as { run: string }).run;
    await expect(second.call(WAIT, { run: runFirst })).rejects.toThrow("only the owner or whoever made it");
    expect(await first.call(WAIT, { run: runFirst })).toMatchObject({ state: "finished" });
    expect(((await second.call(RUNS, {})) as { entries: unknown[] }).entries).toEqual([]);
    expect(((await first.call(RUNS, {})) as { entries: unknown[] }).entries).toHaveLength(1);
    expect(((await host.call(RUNS, {})) as { entries: unknown[] }).entries).toHaveLength(1);
  } finally {
    for (const client of clients) await client.close().catch(() => undefined);
  }
}, 30_000);

test("niwa.host.status counts the runs by state and the open requests", async () => {
  const { host, home } = await served();
  const done = await scriptIn(home, "done.js", ["export default workflow({ output: z.number() }, async () => { return 1; });"]);
  const asks = await scriptIn(home, "asks.js", ['export default workflow({ output: z.json() }, async () => { return await ask.confirm("go on?"); });']);
  const runDone = ((await host.call(START, { file: done, wait: true, timeoutMs: 20_000 })) as { run: string }).run;
  const runAsks = ((await host.call(START, { file: asks })) as { run: string }).run;
  const started = Date.now();
  // The run asks once it has started: look until the question is written.
  while (((await statusOf(host, runAsks, 300)).requests?.length ?? 0) === 0 && Date.now() - started < 20_000);
  const status = (await host.call(actionName("niwa.host.status"), { detail: "full" })) as { plugins: Array<{ name: string; summary?: Record<string, number> }> };
  expect(status.plugins.find((one) => one.name === "workflow")?.summary).toEqual({ running: 1, paused: 0, finished: 1 });
  expect(status.plugins.find((one) => one.name === "requests")?.summary).toEqual({ open: 1 });
}, 30_000);

test("a run that is going shows its phase and what it waits for: a sleep with its time, a wait with its type", async () => {
  const { host, home } = await served();
  const sleeper = await scriptIn(home, "sleeper.js", [
    'export default workflow({ output: z.number(), phases: [{ title: "resting" }, { title: "after" }] }, async () => { phase("resting"); await sleep("2h", { label: "nap" }); return 1; });',
  ]);
  const waiter = await scriptIn(home, "waiter.js", [
    'export default workflow({ output: z.number() }, async () => { await wait("x.y"); return 1; });',
  ]);
  const runSleeper = ((await host.call(START, { file: sleeper })) as { run: string }).run;
  const runWaiter = ((await host.call(START, { file: waiter })) as { run: string }).run;
  const entryOf = async (run: string, text: RegExp) => {
    const started = Date.now();
    for (;;) {
      const entry = ((await host.call(RUNS, {})) as { entries: Array<{ run: string; name: string; state: string; about?: string; waiting?: string }> }).entries.find((one) => one.run === run);
      if (entry?.waiting !== undefined && text.test(entry.waiting)) return entry;
      if (Date.now() - started > 20_000) return entry;
      await Bun.sleep(100);
    }
  };
  const sleeperEntry = await entryOf(runSleeper, /sleep nap/);
  expect(sleeperEntry).toMatchObject({ run: runSleeper, name: "sleeper", state: "running", about: "resting (1/2)" });
  expect(sleeperEntry?.waiting).toMatch(/^sleep nap until \d\d:\d\d:\d\d$/);
  const waiterEntry = await entryOf(runWaiter, /wait x/);
  expect(waiterEntry).toMatchObject({ run: runWaiter, name: "waiter", state: "running", waiting: "wait x.y" });
  const status = await statusOf(host, runSleeper, 200);
  expect(status).toMatchObject({ state: "running", phases: [{ title: "resting", state: "current" }, { title: "after", state: "ahead" }] });
  expect(status.waiting).toMatch(/^sleep nap until/);
}, 30_000);

test("workflow sleep parks natively via service.schedule while timer.list shows scheduled timers", async () => {
  const home = await tempHome();
  homes.push(home);
  const host = createNiwa({ home: home.path });
  host.use(requests(), timers([{ id: "digest", daily: "21:00" }]), workflow());
  await host.serve();
  hosts.push(host);
  const file = await scriptIn(home.path, "napper.js", ['export default workflow({ output: z.number() }, async () => { await sleep("2h", { label: "nap" }); return 1; });']);
  const { run } = (await host.call(START, { file })) as { run: string };
  await eventually(async () => (await statusOf(host, run, 200)).waiting?.startsWith("sleep nap until ") === true, 20_000, "the sleep should park");
  const stepRows = await host.records.read({ types: ["workflow.step.started"], filter: { run } });
  expect(stepRows.some((row) => (row.data as { wait?: { kind?: string } }).wait?.kind === "timer")).toBe(true);
  const list = async () => (await host.call(actionName("timer.list"), {})) as { sleeps?: string[]; timers?: Array<{ name: string; schedule: unknown; nextDue: number | null }> };
  const { sleeps, timers: scheduled } = await list();
  expect(sleeps ?? []).toEqual([]);
  expect(scheduled).toHaveLength(1);
  expect(scheduled?.[0]).toMatchObject({ name: "digest", schedule: { kind: "daily", time: "21:00" } });
  expect(scheduled?.[0]?.nextDue).toBeGreaterThan(Date.now());
}, 30_000);
