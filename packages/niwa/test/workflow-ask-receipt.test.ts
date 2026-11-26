// The incident of a workflow run whose agent step was cut off by a restart of the host while the
// session it asked worked on in a process that outlived the host (run-3cef89, 2026-11-26).
//
// The host runs out of process (fixtures/ask-receipt/host.ts) over a fake harness that never
// answers the question and keeps receipts as files, as the Claude Code adapter does.
//
//   - with no receipt at the restart the run pauses on the unknown step, and a recheck is refused;
//     text the session wrote elsewhere is never read;
//   - once the session's process has kept its receipt, a recheck completes the step from it, the
//     run finishes with the answer, and nothing is started or asked again.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect, test } from "bun:test";

import { connectAsOwner, counter, eventually, spawnHost, tempHome, watch } from "@niwa-labs/testing";

import { receiptFile } from "./fixtures/ask-receipt/host.ts";

const HOST_SCRIPT = join(import.meta.dir, "fixtures/ask-receipt/host.ts");
const SCRIPT = join(import.meta.dir, "fixtures/ask-receipt/script.js");

type Seen = Awaited<ReturnType<typeof watch>>["seen"];

function askOperation(seen: Seen): string {
  const intent = seen.find((record) => record.type === "niwa.step.intent" && (record.data as { action?: unknown }).action === "session.ask");
  const operation = (intent?.data as { operationId?: unknown } | undefined)?.operationId;
  if (typeof operation !== "string") throw new Error("the run asked no question");
  return operation;
}

test("a recheck completes a cut-off agent step from the session's receipt, never from text", async () => {
  const home = await tempHome();
  const hosts: Array<ReturnType<typeof spawnHost>> = [];
  let watcher: Awaited<ReturnType<typeof watch>> | undefined;
  try {
    const first = spawnHost(HOST_SCRIPT, home.path);
    hosts.push(first);
    await first.ready();
    watcher = await watch(home.path);
    const client = await connectAsOwner(home.path);
    const { run } = await client.call("workflow.start" as never, { file: SCRIPT } as never) as { run: string };
    await eventually(() => counter(home.path, "ask").count() >= 1, 15_000, "the question should have been asked");
    await first.kill();
    await client.close().catch(() => {});

    // The session's log holds an answer, but no receipt says its turn ended.
    writeFileSync(join(home.path, "session-1.log"), '{"answer":"text in a log"}');
    const second = spawnHost(HOST_SCRIPT, home.path);
    hosts.push(second);
    await second.ready();
    const owner = await connectAsOwner(home.path);
    await eventually(async () => {
      const inspected = await owner.call("workflow.inspect" as never, { run } as never) as { status?: { state?: string } };
      return inspected.status?.state === "paused";
    }, 20_000, "the run should have paused on the unknown step");
    await expect(owner.call("workflow.resume" as never, { run, choice: "recheck" } as never)).rejects.toThrow();

    // The session's process kept the receipt when the agent answered.
    const file = receiptFile(home.path, `${askOperation(watcher.seen)}#ask-0`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ stopReason: "end_turn", value: { answer: "from the receipt" } }));
    await owner.call("workflow.resume" as never, { run, choice: "recheck" } as never);
    await eventually(() => watcher!.seen.some((record) => record.type === "workflow.run.finished"), 20_000, "the run should have finished");
    const finished = watcher.seen.find((record) => record.type === "workflow.run.finished")?.data as { outcome?: { result?: unknown } };
    expect(finished.outcome?.result).toEqual({ answer: "from the receipt" });
    expect(counter(home.path, "start").count()).toBe(1);
    expect(counter(home.path, "ask").count()).toBe(1);
    await owner.close();
  } finally {
    await watcher?.stop();
    for (const host of hosts) await host.kill().catch(() => {});
    await home.cleanup();
  }
}, 90_000);
