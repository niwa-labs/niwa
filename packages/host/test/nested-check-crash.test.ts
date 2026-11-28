// A call cut off while a call inside it was working, as a workflow's agent step is cut off while
// the session it asked works on in a process that outlived the host.
//
// The scenario runs against a real host process (fixtures/nested-check-crash-host.ts): the outer
// call and the inner call are both "do-not-repeat"; the inner one has a check that reads the
// evidence its operation left. The host is killed while the inner call works.
//
//   - evidence written while the host was down: the restarted host completes the inner call from
//     its check, enters the outer call again, and the code goes on without a pause;
//   - no evidence at the restart: the invocation pauses as before; a recheck without evidence is
//     refused and writes nothing; once the evidence is there, a recheck completes the step from it;
//   - nothing is ever called twice.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "bun:test";

import type { ActionName } from "@niwa-labs/core";
import { connectAsOwner, counter, eventually, gate, invocationOf, lastState, spawnHost, tempHome, watch } from "@niwa-labs/testing";

import { Start, evidenceFile } from "./fixtures/nested-check-crash-host.ts";

const HOST_SCRIPT = fileURLToPath(new URL("./fixtures/nested-check-crash-host.ts", import.meta.url));
const RESOLVE = "niwa.invocation.resolve" as ActionName;

type Seen = Awaited<ReturnType<typeof watch>>["seen"];

function innerOperation(seen: Seen): string {
  const intent = seen.find((record) => record.type === "niwa.step.intent" && (record.data as { action?: unknown }).action === "inner");
  const operation = (intent?.data as { operationId?: unknown } | undefined)?.operationId;
  if (typeof operation !== "string") throw new Error("the inner call left no intent");
  return operation;
}

function writeEvidence(home: string, operation: string, value: number): void {
  const file = evidenceFile(home, operation);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ value }));
}

function outcomeOf(seen: Seen, key: string): unknown {
  return seen.findLast((record) => record.type === "niwa.step.outcome" && (record.data as { key?: unknown }).key === key)?.data;
}

/** Start the scenario, kill the host while the inner call works, and run `whileDown` before the restart. */
async function crashed(whileDown: (home: string, seen: Seen) => void) {
  const home = await tempHome();
  const hosts: Array<ReturnType<typeof spawnHost>> = [];
  let watcher: Awaited<ReturnType<typeof watch>> | undefined;
  const cleanup = async (): Promise<void> => {
    await watcher?.stop();
    for (const host of hosts) await host.kill().catch(() => {});
    await home.cleanup();
  };
  try {
    const first = spawnHost(HOST_SCRIPT, home.path);
    hosts.push(first);
    await first.ready();
    watcher = await watch(home.path);
    const client = await connectAsOwner(home.path);
    await client.emit(Start, { n: 7 });
    await eventually(() => counter(home.path, "inner").count() >= 1, 10_000, "the inner call should have started");
    await eventually(() => watcher!.seen.some((record) => record.type === "niwa.step.intent" && (record.data as { action?: unknown }).action === "inner"), 10_000, "the watcher should have seen the inner intent");
    await first.kill();
    await client.close().catch(() => {});
    whileDown(home.path, watcher.seen);
    const second = spawnHost(HOST_SCRIPT, home.path);
    hosts.push(second);
    await second.ready();
    return { home: home.path, seen: watcher.seen, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test("evidence left while the host was down completes the cut-off call without a pause", async () => {
  const run = await crashed((home, seen) => writeEvidence(home, innerOperation(seen), 7));
  try {
    await eventually(() => lastState(run.seen)?.state === "done", 15_000, "the invocation should have finished");
    expect(outcomeOf(run.seen, "1")).toMatchObject({ outcome: { status: "completed", value: 70 } });
    expect(outcomeOf(run.seen, "2")).toMatchObject({ outcome: { status: "completed", value: 70 } });
    expect(run.seen.some((record) => record.type === "niwa.invocation.state" && (record.data as { state?: unknown }).state === "paused")).toBe(false);
    expect(counter(run.home, "inner").count()).toBe(1);
    expect(counter(run.home, "outer").count()).toBe(2);
  } finally {
    await run.cleanup();
  }
}, 40_000);

test("a recheck completes the step only from evidence, and a recheck without it writes nothing", async () => {
  const run = await crashed(() => {});
  try {
    await eventually(() => lastState(run.seen)?.state === "paused", 15_000, "the invocation should have paused");
    expect(lastState(run.seen)?.choices).toEqual(["retry", "skip", "cancel", "recheck"]);
    expect(outcomeOf(run.seen, "1")).toMatchObject({ outcome: { status: "unknown" } });

    // Without evidence the recheck is refused, and the journal stays as it was.
    const client = await connectAsOwner(run.home);
    const invocation = invocationOf(run.seen);
    const before = run.seen.length;
    expect(await client.call(RESOLVE, { invocation, choice: "recheck" })).toEqual({ resolved: false });
    await Bun.sleep(300);
    expect(run.seen.length).toBe(before);

    // The session answered after the restart: its evidence completes the step, nothing is called again.
    writeEvidence(run.home, innerOperation(run.seen), 9);
    gate(run.home, "g1").open();
    expect(await client.call(RESOLVE, { invocation, choice: "recheck" })).toEqual({ resolved: true });
    await eventually(() => lastState(run.seen)?.state === "done", 15_000, "the invocation should have finished after the recheck");
    expect(outcomeOf(run.seen, "2")).toMatchObject({ outcome: { status: "completed", value: 90 } });
    // The unknown outcome stays; the recheck's outcome is a record of its own.
    expect(run.seen.filter((record) => record.type === "niwa.step.outcome" && (record.data as { key?: unknown }).key === "1")
      .map((record) => (record.data as { outcome: { status: string } }).outcome.status)).toEqual(["unknown", "completed"]);
    expect(counter(run.home, "inner").count()).toBe(1);
    await client.close();
  } finally {
    await run.cleanup();
  }
}, 40_000);

test("an outer call that does not make every effect a nested step is never entered again", async () => {
  process.env.NESTED_CHECK_OPT_OUT = "1";
  try {
    const run = await crashed((home, seen) => writeEvidence(home, innerOperation(seen), 7));
    try {
      await eventually(() => lastState(run.seen)?.state === "paused", 15_000, "the invocation should have paused");
      expect(outcomeOf(run.seen, "1")).toMatchObject({ outcome: { status: "unknown" } });
      expect(lastState(run.seen)?.choices).toEqual(["retry", "skip", "cancel", "recheck"]);
      const client = await connectAsOwner(run.home);
      expect(await client.call(RESOLVE, { invocation: invocationOf(run.seen), choice: "recheck" })).toEqual({ resolved: false });
      await client.close();
      expect(counter(run.home, "outer").count()).toBe(1);
    } finally {
      await run.cleanup();
    }
  } finally {
    delete process.env.NESTED_CHECK_OPT_OUT;
  }
}, 40_000);
