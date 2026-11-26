// A question cut off by a restart of the host while the session's process works on.
//
// The host runs out of process (fixtures/ask-receipt-host.ts), so it can really be killed while
// `session.ask` waits for the turn. The fake control side never answers the ask; it only reads the
// receipts a session process keeps. On the restart the cut-off ask is judged by its check:
//
//   - a receipt of a turn that ended with `end_turn`, whose answer passes the schema, completes it;
//   - no receipt, or an answer that does not pass, leaves it unknown and the invocation pauses;
//   - a turn the agent ended otherwise fails the step;
//   - the question is never asked again.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect, test } from "bun:test";

import { connectAsOwner, counter, eventually, lastState, spawnHost, tempHome, watch } from "@niwa-labs/testing";

import { Start, receiptFile } from "./fixtures/ask-receipt-host.ts";

const HOST_SCRIPT = join(import.meta.dir, "fixtures/ask-receipt-host.ts");

type Seen = Awaited<ReturnType<typeof watch>>["seen"];

function askOperation(seen: Seen): string {
  const intent = seen.find((record) => record.type === "niwa.step.intent" && (record.data as { action?: unknown }).action === "session.ask");
  const operation = (intent?.data as { operationId?: unknown } | undefined)?.operationId;
  if (typeof operation !== "string") throw new Error("the ask left no intent");
  return operation;
}

function keep(home: string, key: string, kept: { stopReason: string; value: unknown; session?: string }): void {
  const file = receiptFile(home, key);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ session: kept.session ?? "session-1", stopReason: kept.stopReason, value: kept.value }));
}

function askOutcome(seen: Seen): unknown {
  return seen.findLast((record) => record.type === "niwa.step.outcome" && (record.data as { key?: unknown }).key === "2")?.data;
}

async function cutOff(whileDown: (home: string, operation: string) => void) {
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
    await client.emit(Start, { n: 1 });
    await eventually(() => counter(home.path, "ask").count() >= 1, 10_000, "the question should have been asked");
    await first.kill();
    await client.close().catch(() => {});
    whileDown(home.path, askOperation(watcher.seen));
    const second = spawnHost(HOST_SCRIPT, home.path);
    hosts.push(second);
    await second.ready();
    return { home: home.path, seen: watcher.seen, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test("the receipt of the last prompt that ended completes a cut-off question", async () => {
  const run = await cutOff((home, operation) => {
    keep(home, `${operation}#ask-0`, { stopReason: "end_turn", value: { wrong: true } });
    keep(home, `${operation}#ask-1`, { stopReason: "end_turn", value: { answer: "kept" } });
  });
  try {
    await eventually(() => run.seen.some((record) => record.type === "ask-receipt.answered"), 15_000, "the question should have been answered");
    expect(run.seen.find((record) => record.type === "ask-receipt.answered")?.data).toEqual({ value: { answer: "kept" } });
    expect(askOutcome(run.seen)).toMatchObject({ outcome: { status: "completed", value: { value: { answer: "kept" } } } });
    expect(counter(run.home, "ask").count()).toBe(1);
  } finally {
    await run.cleanup();
  }
}, 40_000);

test("without a receipt, with one of another session, or with an answer that does not pass, the question stays unknown", async () => {
  const run = await cutOff((home, operation) => {
    keep(home, `${operation}#ask-0`, { stopReason: "end_turn", value: { answer: "elsewhere" }, session: "session-2" });
    // The log of the session may hold the answer as text: it is not a receipt and is never read.
    writeFileSync(join(home, "session-1.log"), '{"answer":"text in a log"}');
  });
  try {
    await eventually(() => lastState(run.seen)?.state === "paused", 15_000, "the invocation should have paused");
    expect(askOutcome(run.seen)).toMatchObject({ outcome: { status: "unknown" } });
    expect(run.seen.some((record) => record.type === "ask-receipt.answered")).toBe(false);
    expect(counter(run.home, "ask").count()).toBe(1);
  } finally {
    await run.cleanup();
  }
}, 40_000);

test("a turn the agent ended otherwise fails the question", async () => {
  const run = await cutOff((home, operation) => keep(home, `${operation}#ask-0`, { stopReason: "cancelled", value: { answer: "partial" } }));
  try {
    await eventually(() => askOutcome(run.seen) !== undefined, 15_000, "the question should have an outcome");
    expect(askOutcome(run.seen)).toMatchObject({ outcome: { status: "failed" } });
    expect(counter(run.home, "ask").count()).toBe(1);
  } finally {
    await run.cleanup();
  }
}, 40_000);
