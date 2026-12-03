// A failure pauses the run with a request, and the owner
// answers that request with one of the choices the pause offers.
//
// The scenario runs against a real host process (test/fixtures/revision-host.ts), which installs the
// requests module next to the workflow:
//
//   1. the script makes one call that finishes and one that fails: the run pauses
//   2. the pause is on the owner's list of open requests, with the choices retry, skip, cancel
//   3. the owner answers "skip": the run goes on without the failed call, and finishes
//   4. the owner answers "cancel": the run ends there, and the failed call is never made
//
// Only the public API is used: the entries of the packages, and of testing.

import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import type { ActionName, StoredRecord } from "@niwa-labs/core";
import { counter, eventually, spawnHost, tempHome, watch, connectAsOwner } from "@niwa-labs/testing";
import { z } from "zod";


const HOST_SCRIPT = fileURLToPath(new URL("./fixtures/revision-host.ts", import.meta.url));
const SCRIPT = fileURLToPath(new URL("./fixtures/revision-script.js", import.meta.url));
const RESUME = "workflow.resume" as ActionName;
const RUNS = "workflow.runs" as ActionName;
const WAIT = "workflow.wait" as ActionName;

/** What the workflow actions answer. */
const RunOutput = z.object({ run: z.string(), finished: z.boolean() });

const PausedRecord = z.object({
  run: z.string(),
  reason: z.string(),
  key: z.string().optional(),
  attempt: z.number().optional(),
  choices: z.array(z.string()).optional(),
});

/** The records of one type, as the observer saw them. */
function ofType(seen: StoredRecord[], type: string): StoredRecord[] {
  return seen.filter((record) => record.type === type);
}

function pausesOf(seen: StoredRecord[], run: string): Array<z.infer<typeof PausedRecord>> {
  return ofType(seen, "workflow.run.paused").flatMap((record) => {
    const parsed = PausedRecord.safeParse(record.data);
    return parsed.success && parsed.data.run === run ? [parsed.data] : [];
  });
}

test("rq-4: a failed call pauses the run, and the owner answers the pause", async () => {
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

    // 1. The script runs: the first call finishes, the second fails and the run pauses.
    const started = RunOutput.parse(
      await client.call("workflow.start" as never, { file: SCRIPT } as never),
    );

    await eventually(
      () => pausesOf(seen, started.run).length > 0,
      20_000,
      "the run should have paused",
    );
    const pause = pausesOf(seen, started.run)[0];
    if (pause === undefined) throw new Error("the run did not pause");

    // The pause offers the choices of the core.
    expect(pause.choices).toEqual(["retry", "skip", "cancel"]);
    // It paused on the step of the call that failed.
    expect(pause.key).toBe("label:work:second");
    // The first call finished; the second failed.
    expect(counter(homePath, "revision.agent").count()).toBe(2);

    // 2. The pause is on the owner's list of paused runs, and wait reports its choices.
    const pausedStatus = (await client.call(WAIT, { run: started.run, timeoutMs: 200 } as never)) as {
      state: string;
      choices?: string[];
    };
    expect(pausedStatus.state).toBe("paused");
    expect(pausedStatus.choices).toEqual(["retry", "skip", "cancel"]);
    const pausedRuns = ((await client.call(RUNS, { state: "paused" } as never)) as { entries: Array<{ run: string }> }).entries;
    expect(pausedRuns.map((entry) => entry.run)).toEqual([started.run]);

    // 3. The owner answers "skip": the run goes on without the failed call.
    await client.call(RESUME, { run: started.run, choice: "skip" } as never);

    await eventually(
      () => ofType(seen, "workflow.run.finished").length > 0,
      30_000,
      "the run should have finished after the skip",
    );
    const finished = ofType(seen, "workflow.run.finished")[0];
    expect((finished?.data as { run?: string }).run).toBe(started.run);
    // The first call has its answer; the skipped one has none, and the script goes on.
    expect((finished?.data as { outcome?: { result?: unknown } }).outcome?.result).toEqual({
      first: { answer: "answered: Study the core." },
      second: null,
    });
    expect(ofType(seen, "workflow.step.resolved")[0]?.data).toMatchObject({
      run: started.run,
      key: "label:work:second",
      choice: "skip",
    });

    // The failed call was not made again, and the run is not paused any more.
    expect(counter(homePath, "revision.agent").count()).toBe(2);
    expect(((await client.call(RUNS, { state: "paused" } as never)) as { entries: unknown[] }).entries).toHaveLength(0);

    await client.close().catch(() => {});
  } finally {
    await observed?.stop();
    await host?.kill().catch(() => {});
    await home.cleanup();
  }
}, 60_000);

test("rq-4: the owner cancels the paused run, and it ends there", async () => {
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

    // The script runs and pauses on the call that failed.
    const started = RunOutput.parse(
      await client.call("workflow.start" as never, { file: SCRIPT } as never),
    );
    await eventually(
      () => pausesOf(seen, started.run).length > 0,
      20_000,
      "the run should have paused",
    );
    expect(counter(homePath, "revision.agent").count()).toBe(2);

    // The owner answers "cancel": the run ends, and the failed call is never made.
    await client.call(RESUME, { run: started.run, choice: "cancel" } as never);

    await eventually(
      () => ofType(seen, "workflow.run.finished").length > 0,
      20_000,
      "the run should have ended after the cancel",
    );
    expect(ofType(seen, "workflow.run.finished")[0]?.data).toMatchObject({
      run: started.run,
      outcome: { status: "cancelled" },
    });
    expect(counter(homePath, "revision.agent").count()).toBe(2);

    // The pause is not on the list of paused runs any more.
    expect(((await client.call(RUNS, { state: "paused" } as never)) as { entries: unknown[] }).entries).toHaveLength(0);

    await client.close().catch(() => {});
  } finally {
    await observed?.stop();
    await host?.kill().catch(() => {});
    await home.cleanup();
  }
}, 60_000);
