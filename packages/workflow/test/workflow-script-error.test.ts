// A script error pauses the run with choices, and the run waits on it.
//
// A failure pauses the run. A script that throws (and no step failed) pauses the run too
// with choices ["retry", "cancel"] so an owner can retry or cancel it.
//
// The scenario runs against a real host process (test/fixtures/revision-host.ts).

import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import type { ActionName, StoredRecord } from "@niwa-labs/core";
import { connect, eventually, spawnHost, tempHome, watch, connectAsOwner } from "@niwa-labs/testing";
import { z } from "zod";


const HOST_SCRIPT = fileURLToPath(new URL("./fixtures/revision-host.ts", import.meta.url));
const RESUME = "workflow.resume" as ActionName;
const RUNS = "workflow.runs" as ActionName;
const WAIT = "workflow.wait" as ActionName;

const RunOutput = z.object({ run: z.string(), finished: z.boolean() });
const PausedRecord = z.object({ run: z.string(), choices: z.array(z.string()).optional() });

function pausesOf(seen: StoredRecord[], run: string): Array<z.infer<typeof PausedRecord>> {
  return seen.flatMap((record) => {
    if (record.type !== "workflow.run.paused") return [];
    const parsed = PausedRecord.safeParse(record.data);
    return parsed.success && parsed.data.run === run ? [parsed.data] : [];
  });
}

test("a script error pauses the run with choices, and a retry goes on", async () => {
  const home = await tempHome();
  const homePath = home.path;
  let host: ReturnType<typeof spawnHost> | undefined;
  let observer: Awaited<ReturnType<typeof watch>> | undefined;
  try {
    host = spawnHost(HOST_SCRIPT, homePath);
    await host.ready();
    const client = await connectAsOwner(homePath);
    observer = await watch(homePath);
    const seen = observer.seen;

    // The script makes a call that finishes, then throws unless the flag file exists.
    const flag = `${homePath}/fixed`;
    const script = `${homePath}/error-script.js`;
    await Bun.write(
      script,
      [
        'export default workflow({ uses: ["revision.agent"], output: z.json() }, async () => {',
        '  const first = await ask({ label: "work:first" }, "Study the core.");',
        `  if (!(await Bun.file(${JSON.stringify(flag)}).exists())) throw new Error("the script is broken");`,
        "  return first;",
        '});',
        "",
      ].join("\n"),
    );
    const started = RunOutput.parse(await client.call("workflow.start" as never, { file: script } as never));

    await eventually(() => pausesOf(seen, started.run).length > 0, 20_000, "the run should pause");
    const pause = pausesOf(seen, started.run)[0];
    if (pause === undefined) throw new Error("no pause");
    // A failure of the script itself is on no step: there is no step to skip.
    expect(pause.choices).toEqual(["retry", "cancel"]);

    // The run waits paused for the owner.
    const pausedStatus = (await client.call(WAIT, { run: started.run, timeoutMs: 200 } as never)) as {
      state: string;
      choices?: string[];
    };
    expect(pausedStatus.state).toBe("paused");
    expect(pausedStatus.choices).toEqual(["retry", "cancel"]);
    expect(((await client.call(RUNS, { state: "paused" } as never)) as { entries: Array<{ run: string }> }).entries.map((e) => e.run)).toEqual([started.run]);
    expect(seen.filter((r) => r.type === "workflow.run.finished")).toHaveLength(0);

    // The script is fixed and the owner retries: the run finishes.
    await Bun.write(flag, "1");
    await client.call(RESUME, { run: started.run, choice: "retry" } as never);
    await eventually(
      () => seen.some((r) => r.type === "workflow.run.finished"),
      30_000,
      "the run should finish after the retry",
    );
    const finished = seen.find((r) => r.type === "workflow.run.finished");
    expect((finished?.data as { run?: string }).run).toBe(started.run);
    expect((finished?.data as { outcome?: { result?: unknown } }).outcome?.result).toEqual({ answer: "answered: Study the core." });
    expect(((await client.call(RUNS, { state: "paused" } as never)) as { entries: unknown[] }).entries).toHaveLength(0);
    await client.close().catch(() => {});
  } finally {
    await observer?.stop();
    await host?.kill().catch(() => {});
    await home.cleanup();
  }
}, 60_000);

test("a resume of a run paused by a script error resolves the pause and finishes", async () => {
  const home = await tempHome();
  const homePath = home.path;
  let host: ReturnType<typeof spawnHost> | undefined;
  let observer: Awaited<ReturnType<typeof watch>> | undefined;
  try {
    host = spawnHost(HOST_SCRIPT, homePath);
    await host.ready();
    const client = await connectAsOwner(homePath);
    observer = await watch(homePath);
    const seen = observer.seen;
    const flag = `${homePath}/fixed`;
    const script = `${homePath}/error-script.js`;
    await Bun.write(
      script,
      [
        'export default workflow({ uses: ["revision.agent"], output: z.json() }, async () => {',
        `  if (!(await Bun.file(${JSON.stringify(flag)}).exists())) throw new Error("the script is broken");`,
        '  return await ask({ label: "work:first" }, "Study the core.");',
        '});',
        "",
      ].join("\n"),
    );
    const started = RunOutput.parse(await client.call("workflow.start" as never, { file: script } as never));
    await eventually(() => pausesOf(seen, started.run).length > 0, 20_000, "the run should pause");
    await Bun.write(flag, "1");
    await client.call(RESUME, { run: started.run } as never);
    await eventually(() => seen.some((r) => r.type === "workflow.run.finished"), 30_000, "the run should finish");
    expect(seen.filter((r) => r.type === "workflow.run.finished")).toHaveLength(1);
    expect(((await client.call(RUNS, { state: "paused" } as never)) as { entries: unknown[] }).entries).toHaveLength(0);
    await client.close().catch(() => {});
  } finally {
    await observer?.stop();
    await host?.kill().catch(() => {});
    await home.cleanup();
  }
}, 60_000);

async function brokenRun(homePath: string, client: Awaited<ReturnType<typeof connect>>) {
  const script = `${homePath}/broken.js`;
  await Bun.write(
    script,
    [
      'export default workflow({ uses: ["revision.agent"] }, async () => {',
      '  await ask({ label: "work:first" }, "Study the core.");',
      '  throw new Error("the script is broken");',
      '});',
      "",
    ].join("\n"),
  );
  return RunOutput.parse(await client.call("workflow.start" as never, { file: script } as never));
}

test("a cancel of the pause ends the run, and a retry that fails again keeps it paused", async () => {
  const home = await tempHome();
  const homePath = home.path;
  let host: ReturnType<typeof spawnHost> | undefined;
  let observer: Awaited<ReturnType<typeof watch>> | undefined;
  try {
    host = spawnHost(HOST_SCRIPT, homePath);
    await host.ready();
    const client = await connectAsOwner(homePath);
    observer = await watch(homePath);
    const seen = observer.seen;
    const started = await brokenRun(homePath, client);
    await eventually(() => pausesOf(seen, started.run).length > 0, 20_000, "the run should pause");
    // A skip of a failure of the script itself is not offered: there is no step to skip.
    await expect(client.call(RESUME, { run: started.run, choice: "skip" } as never)).rejects.toThrow("does not offer skip");
    // A retry reruns it and it pauses again: one paused run in workflow.runs.
    await client.call(RESUME, { run: started.run, choice: "retry" } as never);
    await eventually(
      () => pausesOf(seen, started.run).length >= 2,
      20_000,
      "the retry reruns the script, which pauses again",
    );
    expect(((await client.call(RUNS, { state: "paused" } as never)) as { entries: Array<{ run: string }> }).entries.map((e) => e.run)).toEqual([started.run]);
    await client.call(RESUME, { run: started.run, choice: "cancel" } as never);
    await eventually(
      () => seen.some((r) => r.type === "workflow.run.finished"),
      20_000,
      "the cancel should end the run",
    );
    expect(seen.find((r) => r.type === "workflow.run.finished")?.data).toMatchObject({
      run: started.run,
      outcome: { status: "cancelled" },
    });
    expect(((await client.call(RUNS, { state: "paused" } as never)) as { entries: unknown[] }).entries).toHaveLength(0);
    await client.close().catch(() => {});
  } finally {
    await observer?.stop();
    await host?.kill().catch(() => {});
    await home.cleanup();
  }
}, 60_000);

test("a restart while paused keeps one pause, and no second call", async () => {
  const home = await tempHome();
  const homePath = home.path;
  let host: ReturnType<typeof spawnHost> | undefined;
  let observer: Awaited<ReturnType<typeof watch>> | undefined;
  try {
    host = spawnHost(HOST_SCRIPT, homePath);
    await host.ready();
    let client = await connectAsOwner(homePath);
    observer = await watch(homePath);
    const seen = observer.seen;
    const started = await brokenRun(homePath, client);
    await eventually(() => pausesOf(seen, started.run).length > 0, 20_000, "the run should pause");
    await client.close().catch(() => {});
    await host.kill();
    host = spawnHost(HOST_SCRIPT, homePath);
    await host.ready();
    client = await connectAsOwner(homePath);
    const pausedRuns = ((await client.call(RUNS, { state: "paused" } as never)) as { entries: Array<{ run: string }> }).entries;
    expect(pausedRuns.map((e) => e.run)).toEqual([started.run]);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(seen.filter((r) => r.type === "workflow.run.paused")).toHaveLength(1);
    expect(seen.filter((r) => r.type === "workflow.run.finished")).toHaveLength(0);
    await client.close().catch(() => {});
  } finally {
    await observer?.stop();
    await host?.kill().catch(() => {});
    await home.cleanup();
  }
}, 60_000);
