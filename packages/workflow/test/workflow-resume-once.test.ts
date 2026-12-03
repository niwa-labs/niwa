// A run is not started twice at once.
//
// While a run is actively executing a step, an unedited `workflow.resume` wakes/continues without
// starting a second run or duplicating the in-flight call. A paused run resolved by `workflow.resume`
// records `workflow.step.resolved` and continues on the same run.
//
// Only the public API is used: the entries of the packages, and of testing.

import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import type { ActionName, StoredRecord } from "@niwa-labs/core";
import { counter, eventually, gate, spawnHost, tempHome, watch, connectAsOwner } from "@niwa-labs/testing";
import { z } from "zod";


const HOST_SCRIPT = fileURLToPath(new URL("./fixtures/running-host.ts", import.meta.url));
const SCRIPT = fileURLToPath(new URL("./fixtures/running-script.js", import.meta.url));

/** What the workflow actions answer. */
const RunOutput = z.object({ run: z.string(), finished: z.boolean() });

/** The records of one type, as the observer saw them. */
function ofType(seen: StoredRecord[], type: string): StoredRecord[] {
  return seen.filter((record) => record.type === type);
}

test("an unedited resume while a run is actively executing does not start a second run", async () => {
  const home = await tempHome();
  const homePath = home.path;
  let host: ReturnType<typeof spawnHost> | undefined;
  let observed: Awaited<ReturnType<typeof watch>> | undefined;

  try {
    host = spawnHost(HOST_SCRIPT, homePath);
    await host.ready();
    const client = await connectAsOwner(homePath);
    observed = await watch(homePath);
    const seen = observed.seen;

    // 1. The script runs: the first call is made and blocks on the gate, so the run is active.
    const started = RunOutput.parse(
      await client.call("workflow.start" as ActionName, { file: SCRIPT } as never),
    );
    await eventually(
      () => counter(homePath, "running.agent").count() === 1,
      20_000,
      "the first call should have been made",
    );
    await eventually(
      () => ofType(seen, "workflow.step.started").some((row) => (row.data as { run?: string }).run === started.run),
      20_000,
      "the step should be started",
    );

    // 2. Resuming an unedited active run returns the same run and does not start another.
    const resumed = RunOutput.parse(
      await client.call("workflow.resume" as ActionName, { run: started.run } as never),
    );
    expect(resumed).toEqual({ run: started.run, finished: false });

    // No second run was started, and no call was made twice.
    expect(ofType(seen, "workflow.run.started")).toHaveLength(1);
    expect(counter(homePath, "running.agent").count()).toBe(1);

    gate(homePath, "running.gate").open();
    await eventually(
      () => ofType(seen, "workflow.run.finished").length === 1,
      20_000,
      "the run should finish once the gate opens",
    );

    await client.close().catch(() => {});
  } finally {
    gate(homePath, "running.gate").open();
    await observed?.stop();
    await host?.kill().catch(() => {});
    await home.cleanup();
  }
}, 60_000);

test("a paused run is resolved as part of the resume on the same run", async () => {
  const home = await tempHome();
  const homePath = home.path;
  let host: ReturnType<typeof spawnHost> | undefined;
  let observed: Awaited<ReturnType<typeof watch>> | undefined;

  try {
    host = spawnHost(HOST_SCRIPT, homePath);
    await host.ready();
    const client = await connectAsOwner(homePath);
    observed = await watch(homePath);
    const seen = observed.seen;

    // The script runs: its first call fails, so the run pauses.
    const script = `${homePath}/running-pausing.js`;
    await Bun.write(
      script,
      [
        "export default workflow({ output: z.json() }, async () => {",
        '  const answer = await ask({ label: "work:first" }, "This one will fail.");',
        "  return answer;",
        "});",
        "",
      ].join("\n"),
    );
    const started = RunOutput.parse(
      await client.call("workflow.start" as ActionName, { file: script } as never),
    );

    await eventually(
      () => ofType(seen, "workflow.run.paused").some((row) => (row.data as { run?: string }).run === started.run),
      20_000,
      "the run should have paused",
    );

    // The resume resolves the pause with a retry on the same run.
    const resumed = RunOutput.parse(
      await client.call("workflow.resume" as ActionName, { run: started.run } as never),
    );
    expect(resumed.run).toBe(started.run);

    await eventually(
      () => ofType(seen, "workflow.run.paused").filter((row) => (row.data as { run?: string }).run === started.run).length >= 2,
      20_000,
      "the retried step should fail and pause again",
    );

    const forRun = (record: StoredRecord) => (record.data as { run?: string }).run === started.run;
    expect(ofType(seen, "workflow.run.requested").filter(forRun)).toHaveLength(1);
    expect(ofType(seen, "workflow.run.started").filter(forRun)).toHaveLength(1);

    // The resolution of the pause was written: answered with retry on the failing step.
    const resolutions = ofType(seen, "workflow.step.resolved").filter(forRun);
    expect(resolutions).toHaveLength(1);
    expect(resolutions[0]?.data).toMatchObject({ run: started.run, key: "label:work:first", choice: "retry" });

    await client.close().catch(() => {});
  } finally {
    await observed?.stop();
    await host?.kill().catch(() => {});
    await home.cleanup();
  }
}, 60_000);
