/**
 * Targeted tests for the crash-safe parkable workflow session-operation bridge:
 * - Cold parking (0 MB RAM child exit) during cooldowns & queues, waking on `SessionOperationReady`.
 * - Crash recovery between `StepStarted` and `session.operation.prepare` without `UNKNOWN_DELIVERY`.
 * - Crash recovery after `SessionOperationReady` before `StepSettled`.
 * - Cancellation while queued (`workflow.cancel`, `workflow.stop`, and startup sweep respecting `continuedFrom`).
 * - `session.start.<harness>` composite lowering (only wrapper grant needed, idle start -> parkable ask -> end,
 *   crash recovery across cooldown without duplicate start, prompt-less open, custom stub preservation).
 * - Denied/revoked grant and uncertain delivery settlement.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { action, actionName, idSchema, recordId } from "@niwa-labs/core";
import type { StoredRecord } from "@niwa-labs/core";
import { harnessId, sessionId } from "@niwa-labs/harness";
import { plugin } from "@niwa-labs/plugin";
import type { PluginApi } from "@niwa-labs/plugin";
import {
  SessionEnded,
  SessionOperationCancelled,
  SessionOperationQueued,
  SessionOperationReady,
  SessionOperationUncertain,
  SessionStarted,
  SessionTurnSettled,
  SessionTurnStarted,
  harnessGet,
  sessionAsk,
  sessionEnd,
  sessionOperationInspect,
  sessionOperationPrepare,
  sessionOperationStop,
  sessionRef,
  sessionSend,
  sessionStart,
} from "@niwa-labs/sessions/records";
import type { OperationInspectResult, OperationMilestone } from "@niwa-labs/sessions/records";
import { createNiwa, eventually, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import {
  RunFinished,
  RunId,
  RunRequested,
  RunStarted,
  RunSuperseded,
  StepSettled,
  StepStarted,
  workflow,
  workflowCancel,
  workflowStart,
  workflowStop,
} from "../src/index.ts";
import { hasLiveChild } from "../src/runner.ts";
import { RunStore } from "../src/run-store.ts";
import { deriveWorkflowSessionOpId, sessionOperationDigest } from "../src/session-operation.ts";
import { waitingFor } from "../src/waiting.ts";

const HARNESS = "fake-h";

interface MockOpRecord {
  op: string;
  action: string;
  input: unknown;
  digest: string;
  until: OperationMilestone;
  run?: string;
  step?: string;
  grantAction?: string;
  grantTarget?: string;
  state: "queued" | "succeeded" | "failed" | "cancelled" | "uncertain";
  inspectResult: OperationInspectResult;
}

class MockSessionPortController {
  readonly prepared: Array<z.output<typeof sessionOperationPrepare.input>> = [];
  readonly stopped: Array<z.output<typeof sessionOperationStop.input>> = [];
  readonly startedSessions: Array<{ prompt: unknown; id: string; ref: string }> = [];
  readonly endedSessions: Array<{ session: string; reason: string }> = [];
  readonly ops = new Map<string, MockOpRecord>();
  private api: PluginApi | undefined;
  private sessionSeq = 0;
  private eventSeq = 0;

  /** When true, `prepare` succeeds in memory without persisting to `ops`, simulating a crash before sessions DB commit. */
  dropNextPrepare = false;

  attach(api: PluginApi): void {
    this.api = api;
  }

  plugin() {
    const ctrl = this;
    return plugin("sessions", (api) => {
      ctrl.attach(api);
      api.declare(
        SessionStarted,
        SessionEnded,
        SessionTurnStarted,
        SessionTurnSettled,
        SessionOperationQueued,
        SessionOperationReady,
        SessionOperationCancelled,
        SessionOperationUncertain,
      );

      api.action(
        action(harnessGet, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: async (input) => ({
            name: input.name,
            kind: "fake-kind" as never,
            machine: "machine-1" as never,
            capabilities: {
              control: { start: true, resume: true, send: true, interrupt: true, ask: true, structuredOutput: true },
            },
          }),
        }),
      );

      api.action(
        action(sessionStart, {
          recovery: "do-not-repeat",
          effect: "write",
          world: "local",
          run: async (input, ctx) => {
            const n = ++ctrl.sessionSeq;
            const id = idSchema("session").parse(`s-${String(n).padStart(6, "0")}`);
            const ref = sessionRef(sessionId(harnessId(input.harness), `native-${String(n)}`));
            const run = ctx.caller.kind === "client" && ctx.caller.principal?.kind === "run" ? ctx.caller.principal.id : undefined;
            ctrl.startedSessions.push({ prompt: input.prompt, id, ref });
            await ctx.emit(SessionStarted, { session: ref, id, ...(run === undefined ? {} : { run }) });
            return { session: id, ref };
          },
        }),
      );

      api.action(
        action(sessionEnd, {
          recovery: "repeat",
          effect: "write",
          world: "local",
          run: async (input, ctx) => {
            const target = typeof input.session === "string" ? input.session : `${input.session.harness} ${input.session.native}`;
            const found = ctrl.startedSessions.find((s) => s.id === target || s.ref === target);
            ctrl.endedSessions.push({ session: target, reason: input.reason });
            if (found !== undefined) {
              await ctx.emit(SessionEnded, { session: found.ref, reason: input.reason });
            }
            return { ended: true };
          },
        }),
      );

      api.action(
        action(sessionSend, {
          recovery: "do-not-repeat",
          effect: "write",
          world: "local",
          run: async () => ({ receipt: { status: "started" as const, turn: 1 } }),
        }),
      );

      api.action(
        action(sessionAsk, {
          recovery: "do-not-repeat",
          effect: "write",
          world: "local",
          run: async () => ({ value: { answer: "direct-ask" } }),
        }),
      );

      api.action(
        action(sessionOperationPrepare, {
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: async (input) => {
            ctrl.prepared.push(input);
            if (ctrl.dropNextPrepare) {
              ctrl.dropNextPrepare = false;
              return {
                op: input.op,
                state: "queued" as const,
                ready: false,
                digest: input.digest,
              };
            }
            const existing = ctrl.ops.get(input.op);
            if (existing !== undefined) {
              return {
                op: existing.op,
                state: existing.state,
                ready: existing.inspectResult.status !== "pending",
                ...(existing.inspectResult.status === "ready"
                  ? { milestone: existing.inspectResult.milestone, resultRef: existing.inspectResult.resultRef }
                  : {}),
                digest: existing.digest,
              };
            }
            ctrl.ops.set(input.op, {
              op: input.op,
              action: input.action,
              input: input.input,
              digest: input.digest,
              until: input.until,
              ...(input.run === undefined ? {} : { run: input.run }),
              ...(input.step === undefined ? {} : { step: input.step }),
              ...(input.grantAction === undefined ? {} : { grantAction: input.grantAction }),
              ...(input.grantTarget === undefined ? {} : { grantTarget: input.grantTarget }),
              state: "queued",
              inspectResult: { status: "pending", op: input.op, state: "queued" },
            });
            return {
              op: input.op,
              state: "queued" as const,
              ready: false,
              digest: input.digest,
            };
          },
        }),
      );

      api.action(
        action(sessionOperationInspect, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: async (input) => {
            const found = ctrl.ops.get(input.op);
            if (found === undefined) {
              return { status: "missing" as const, op: input.op };
            }
            return found.inspectResult;
          },
        }),
      );

      api.action(
        action(sessionOperationStop, {
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: async (input) => {
            ctrl.stopped.push(input);
            // A run cancel names every operation of the run in one call: the ones still queued go
            // first, so a slot handed back by a stopped one is not taken by another of the run.
            for (const op of new Set([input.op, ...(input.ops ?? [])])) {
              const found = ctrl.ops.get(op);
              if (found !== undefined && (found.state === "queued" || found.state === "dispatching" || found.state === "running")) {
                found.state = "cancelled";
                found.inspectResult = { status: "cancelled", op, reason: input.reason };
              }
            }
            return { op: input.op, state: "cancelled" as const, stopped: true };
          },
        }),
      );
    });
  }

  async resolveReady(op: string, result: unknown, emitRecord = true): Promise<void> {
    const rec = this.ops.get(op);
    if (rec === undefined) throw new Error(`missing op ${op}`);
    const ref = `res:${op}:${String(++this.eventSeq)}`;
    rec.state = "succeeded";
    rec.inspectResult = {
      status: "ready",
      op,
      milestone: rec.until,
      resultRef: ref,
      digest: rec.digest,
      result,
    };
    if (emitRecord && this.api !== undefined) {
      await this.api.emit(SessionOperationReady, {
        v: 1,
        id: `ready-${String(this.eventSeq)}`,
        at: Date.now(),
        rev: this.eventSeq,
        op,
        milestone: rec.until,
        resultRef: ref,
        digest: rec.digest,
        outcome: "ok",
      });
    }
  }

  async resolveFailed(op: string, code: string, message: string): Promise<void> {
    const rec = this.ops.get(op);
    if (rec === undefined) throw new Error(`missing op ${op}`);
    const ref = `err:${op}:${String(++this.eventSeq)}`;
    rec.state = "failed";
    rec.inspectResult = {
      status: "failed",
      op,
      state: "failed",
      code,
      message,
      effectPossible: false,
    };
    if (this.api !== undefined) {
      await this.api.emit(SessionOperationReady, {
        v: 1,
        id: `ready-${String(this.eventSeq)}`,
        at: Date.now(),
        rev: this.eventSeq,
        op,
        milestone: rec.until,
        resultRef: ref,
        digest: rec.digest,
        outcome: "error",
      });
    }
  }

  async resolveUncertain(op: string, reason: string): Promise<void> {
    const rec = this.ops.get(op);
    if (rec === undefined) throw new Error(`missing op ${op}`);
    const ref = `unc:${op}:${String(++this.eventSeq)}`;
    rec.state = "uncertain";
    rec.inspectResult = { status: "uncertain", op, reason };
    if (this.api !== undefined) {
      await this.api.emit(SessionOperationReady, {
        v: 1,
        id: `ready-${String(this.eventSeq)}`,
        at: Date.now(),
        rev: this.eventSeq,
        op,
        milestone: rec.until,
        resultRef: ref,
        digest: rec.digest,
        outcome: "uncertain",
      });
    }
  }
}

const hosts: Host[] = [];
const homes: Array<{ cleanup(): Promise<void> }> = [];

afterEach(async () => {
  for (const host of hosts.splice(0).reverse()) await host.close().catch(() => {});
  for (const home of homes.splice(0).reverse()) await home.cleanup();
}, 30_000);

async function bootHost(
  homePath: string,
  ctrl: MockSessionPortController,
  extraOpts: Parameters<typeof workflow>[0] = {},
): Promise<Host> {
  const host = createNiwa({ home: homePath });
  host.use(ctrl.plugin());
  host.use(workflow({ harnesses: [HARNESS], parkAfterMs: 60, ...extraOpts }));
  await host.serve();
  hosts.push(host);
  return host;
}

function finishedOutcomeOf(records: readonly StoredRecord[], run: string): { status: string; result?: unknown } | undefined {
  const row = records.find(
    (r) => r.type === RunFinished.name && (r.data as { run?: string }).run === run,
  );
  return (row?.data as { outcome?: { status: string; result?: unknown } } | undefined)?.outcome;
}

describe("workflow parkable session_operation bridge", () => {
  test("cold-parks child at 0 MB RAM during cooldown and wakes on SessionOperationReady", async () => {
    const home = await tempHome();
    homes.push(home);
    const ctrl = new MockSessionPortController();
    const host = await bootHost(home.path, ctrl);

    const file = join(home.path, "send-park.js");
    await writeFile(
      file,
      `export default workflow({ output: z.json() }, async () => {
        const opened = await call("session.start", { harness: "${HARNESS}", prompt: "" });
        const sent = await call("session.send", { session: opened.session, message: "hello during cooldown" });
        return { session: opened.session, turn: sent.receipt.turn };
      });`,
    );

    const { run } = await host.call(workflowStart, { file });

    // Empty-prompt session.start runs immediately without prepare; session.send prepares a durable session_operation.
    await eventually(() => ctrl.prepared.length === 1, 10_000, "session.send should prepare operation");
    const prepared = ctrl.prepared[0]!;
    expect(prepared.action).toBe("session.send");
    expect(prepared.until).toBe("receipt");
    expect(prepared.run).toBe(run);
    expect(prepared.originKind).toBe("workflow");

    // Verify durable wait descriptor was written inside the first StepStarted record.
    const recordsDuringWait = await host.records.read();
    const sendStart = recordsDuringWait.find(
      (r) => r.type === StepStarted.name && (r.data as { action?: string }).action === "session.send",
    );
    expect((sendStart?.data as { wait?: unknown })?.wait).toMatchObject({
      kind: "session_operation",
      op: prepared.op,
      action: "session.send",
      until: "receipt",
    });

    // Child process cold-parks cleanly after parkAfterMs (0 MB RAM while cooling).
    await eventually(() => !hasLiveChild(run), 10_000, "child should cold-park during cooldown");

    // Cooldown ends -> SessionOperationReady arrives -> run wakes and completes without re-preparing!
    await ctrl.resolveReady(prepared.op, { receipt: { status: "started", turn: 1 } });

    await eventually(
      async () => finishedOutcomeOf(await host.records.read(), run) !== undefined,
      10_000,
      "run should wake and finish after SessionOperationReady",
    );
    const outcome = finishedOutcomeOf(await host.records.read(), run);
    expect(outcome).toEqual({
      status: "done",
      result: { session: "s-000001", turn: 1 },
    });
    expect(ctrl.prepared).toHaveLength(1);
  }, 30_000);

  test("crash between StepStarted and session.operation.prepare recovers by repeating prepare with zero UNKNOWN_DELIVERY", async () => {
    const home = await tempHome();
    homes.push(home);
    const ctrl = new MockSessionPortController();
    ctrl.dropNextPrepare = true; // Simulate crash right after StepStarted before sessions DB commits prepare!

    const host1 = await bootHost(home.path, ctrl);
    const file = join(home.path, "crash-before-prepare.js");
    await writeFile(
      file,
      `export default workflow({ output: z.json() }, async () => {
        const opened = await call("session.start", { harness: "${HARNESS}", prompt: "" });
        const sent = await call("session.send", { session: opened.session, message: "survive crash" });
        return sent.receipt;
      });`,
    );

    const { run } = await host1.call(workflowStart, { file });
    await eventually(() => ctrl.prepared.length === 1, 10_000, "initial prepare should be attempted");
    const firstOp = ctrl.prepared[0]!.op;
    expect(ctrl.ops.has(firstOp)).toBe(false); // Not persisted in sessions DB!

    // Shut down host 1 (simulating crash before sessions DB commit).
    await host1.close();
    hosts.pop();

    // Boot host 2 on same home: startup must detect missing op, repeat prepare cleanly, and NEVER emit UNKNOWN_DELIVERY!
    const host2 = await bootHost(home.path, ctrl);
    await eventually(() => ctrl.ops.has(firstOp), 10_000, "startup should repeat prepare for missing operation");

    expect(ctrl.prepared).toHaveLength(2);
    expect(ctrl.prepared[1]!.op).toBe(firstOp);
    expect(ctrl.prepared[1]!.digest).toBe(ctrl.prepared[0]!.digest);

    // No RunPaused and no unknown step outcome!
    const midRecords = await host2.records.read();
    expect(midRecords.filter((r) => r.type === "workflow.run.paused")).toEqual([]);
    expect(
      midRecords.filter(
        (r) =>
          r.type === StepSettled.name &&
          (r.data as { outcome?: { status?: string } }).outcome?.status === "unknown",
      ),
    ).toEqual([]);

    // Resolve operation -> run finishes cleanly!
    await ctrl.resolveReady(firstOp, { receipt: { status: "started", turn: 2 } });
    await eventually(
      async () => finishedOutcomeOf(await host2.records.read(), run) !== undefined,
      10_000,
      "recovered run should complete",
    );
    expect(finishedOutcomeOf(await host2.records.read(), run)).toEqual({
      status: "done",
      result: { status: "started", turn: 2 },
    });
  }, 30_000);

  test("crash after SessionOperationReady before StepSettled settles once from stored result on restart", async () => {
    const home = await tempHome();
    homes.push(home);
    const ctrl = new MockSessionPortController();
    const host1 = await bootHost(home.path, ctrl);

    const file = join(home.path, "crash-after-ready.js");
    await writeFile(
      file,
      `export default workflow({ output: z.json() }, async () => {
        const opened = await call("session.start", { harness: "${HARNESS}", prompt: "" });
        const sent = await call("session.send", { session: opened.session, message: "already ready" });
        return sent.receipt;
      });`,
    );

    const { run } = await host1.call(workflowStart, { file });
    await eventually(() => ctrl.prepared.length === 1 && !hasLiveChild(run), 10_000);
    const op = ctrl.prepared[0]!.op;

    // Close host 1 while operation is parked, then mark operation ready in sessions store BEFORE host 2 boots.
    await host1.close();
    hosts.pop();
    await ctrl.resolveReady(op, { receipt: { status: "started", turn: 7 } }, false);

    // Host 2 boots -> inspects ready op -> settles once without re-preparing -> finishes run!
    const host2 = await bootHost(home.path, ctrl);
    await eventually(
      async () => finishedOutcomeOf(await host2.records.read(), run) !== undefined,
      10_000,
      "host 2 should settle ready op on startup",
    );
    expect(finishedOutcomeOf(await host2.records.read(), run)).toEqual({
      status: "done",
      result: { status: "started", turn: 7 },
    });
    expect(ctrl.prepared).toHaveLength(1);
  }, 30_000);

  test("cancellation while queued calls session.operation.stop for both run cancel and branch stop", async () => {
    const home = await tempHome();
    homes.push(home);
    const ctrl = new MockSessionPortController();
    const host = await bootHost(home.path, ctrl);

    // 1. Whole-run cancel while cold-parked on queued operation.
    const file1 = join(home.path, "cancel-queued.js");
    await writeFile(
      file1,
      `export default workflow({ output: z.json() }, async () => {
        const opened = await call("session.start", { harness: "${HARNESS}", prompt: "" });
        return await call("session.send", { session: opened.session, message: "cancel me" });
      });`,
    );
    const { run: run1 } = await host.call(workflowStart, { file: file1 });
    await eventually(() => ctrl.prepared.length === 1 && !hasLiveChild(run1), 10_000);
    const op1 = ctrl.prepared[0]!.op;

    await host.call(workflowCancel, { run: run1 });
    await eventually(
      () => ctrl.stopped.some((s) => s.op === op1),
      10_000,
      "workflow.cancel should call session.operation.stop",
    );
    expect(finishedOutcomeOf(await host.records.read(), run1)).toEqual({ status: "cancelled" });
    expect((await host.records.read()).filter((r) => r.type === "workflow.run.paused")).toEqual([]);

    // 2. Branch stop (`workflow.stop`) cancels only the targeted branch's queued operation.
    const file2 = join(home.path, "stop-branch.js");
    await writeFile(
      file2,
      `export default workflow({ output: z.json() }, async () => {
        const opened = await call("session.start", { harness: "${HARNESS}", prompt: "" });
        return await scope("work", undefined, async (s) => {
          s.start("a", () => call("session.send", { session: opened.session, message: "stop-a" }, { label: "send-a" }));
          s.start("b", async () => {
            const res = await call("session.send", { session: opened.session, message: "keep-b" }, { label: "send-b" });
            return res.receipt.turn;
          });
          return await s.rest();
        });
      });`,
    );
    const { run: run2 } = await host.call(workflowStart, { file: file2 });
    await eventually(() => ctrl.prepared.length === 3, 10_000, "both parallel branches should prepare ops");
    const opA = ctrl.prepared.find((p) => (p.input as { message?: string }).message === "stop-a")!;
    const opB = ctrl.prepared.find((p) => (p.input as { message?: string }).message === "keep-b")!;

    await host.call(workflowStop, { run: run2, at: "@work.a", reason: "drop branch a" });
    await eventually(() => ctrl.stopped.some((s) => s.op === opA.op), 10_000, "stopped branch op should call stop");
    expect(ctrl.stopped.some((s) => s.op === opB.op)).toBe(false);

    await ctrl.resolveReady(opB.op, { receipt: { status: "started", turn: 5 } });
    await eventually(
      async () => finishedOutcomeOf(await host.records.read(), run2) !== undefined,
      10_000,
      "run2 should finish with branch b result",
    );
    expect(finishedOutcomeOf(await host.records.read(), run2)).toEqual({
      status: "done",
      result: {
        a: { ok: false, error: { name: "Cancelled", message: "drop branch a" } },
        b: { ok: true, value: 5 },
      },
    });
  }, 30_000);

  test("session.start.<harness> composite lowers to idle start -> parkable ask -> end, survives restart without duplicate start, and honors wrapper-only grant", async () => {
    const home = await tempHome();
    homes.push(home);
    const ctrl = new MockSessionPortController();
    const host1 = await bootHost(home.path, ctrl);

    // Script ONLY declares `uses: ["session.start.fake-h"]` (NO raw `session.start`, `session.ask`, or `session.end`!).
    const file = join(home.path, "composite-ask.js");
    await writeFile(
      file,
      `export default workflow({ uses: ["session.start.${HARNESS}"], output: z.json() }, async () => {
        return await ask({ harness: "${HARNESS}" }, "Solve the puzzle");
      });`,
    );

    const { run } = await host1.call(workflowStart, { file });

    // The ask is prepared via the runner port with the wrapper grantAction, and the harness is NOT
    // started while the ask waits for a slot: the idle start rides on the ask instead.
    await eventually(() => ctrl.prepared.length === 1, 10_000, "composite should prepare session.ask");
    expect(ctrl.startedSessions).toHaveLength(0);
    const askPrep = ctrl.prepared[0]!;
    expect(askPrep.action).toBe("session.ask");
    expect(askPrep.until).toBe("answer");
    expect(askPrep.grantAction).toBe(`session.start.${HARNESS}`);
    expect(askPrep.grantTarget).toBe(HARNESS);
    const askInput = askPrep.input as {
      session?: string;
      prompt?: string;
      start?: { harness?: string; prompt?: unknown };
    };
    expect(askInput.session).toBeUndefined();
    expect(askInput.prompt).toBe("Solve the puzzle");
    // The deferred start is the raw idle start: an empty prompt, which the sessions module turns
    // into its empty prompt sections when it admits the operation.
    expect(askInput.start?.harness).toBe(HARNESS);
    expect(askInput.start?.prompt).toBe("");

    // Child cold-parks cleanly at 0 MB RAM while ask waits in cooldown!
    await eventually(() => !hasLiveChild(run), 10_000, "composite ask should cold-park");

    // Host restarts mid-cooldown!
    await host1.close();
    hosts.pop();
    const host2 = await bootHost(home.path, ctrl);

    // Wait briefly to confirm boot stays cold-parked (0 starts, 0 pauses, 0 UNKNOWN_DELIVERY): the
    // queued ask is prepared again with the same start, and still nothing has been started.
    await Bun.sleep(150);
    expect(ctrl.startedSessions).toHaveLength(0);
    expect(ctrl.prepared.length).toBeGreaterThanOrEqual(1);
    expect(ctrl.prepared.at(-1)!.input).toEqual(askInput);
    expect(hasLiveChild(run)).toBe(false);
    expect((await host2.records.read()).filter((r) => r.type === "workflow.run.paused")).toEqual([]);

    // Cooldown ends -> SessionOperationReady delivers the answer, naming the session the ask started
    // -> composite runs Phase 4 (session.end) and returns the answer!
    await ctrl.resolveReady(askPrep.op, {
      value: { answer: "42" },
      session: "s-000001",
      ref: `${HARNESS} native-1`,
    });
    await eventually(
      async () => finishedOutcomeOf(await host2.records.read(), run) !== undefined,
      10_000,
      "composite run should finish after answer arrives",
    );
    expect(finishedOutcomeOf(await host2.records.read(), run)).toEqual({
      status: "done",
      result: { answer: "42" },
    });
    expect(ctrl.startedSessions).toHaveLength(0);
    expect(ctrl.endedSessions).toEqual([{ session: "s-000001", reason: "workflow question finished" }]);
  }, 30_000);

  test("prompt-less session() opens idle without prepare, and custom agent stubs keep direct behavior", async () => {
    const home = await tempHome();
    homes.push(home);
    const ctrl = new MockSessionPortController();
    let customCalls = 0;
    const customStub = action("session.start.custom-stub", {
      description: "Custom agent stub",
      input: z.object({ prompt: z.string() }),
      output: z.object({ answer: z.string() }),
      recovery: "repeat",
      effect: "write",
      run: async (input) => {
        customCalls += 1;
        return { answer: `stub:${input.prompt}` };
      },
    });
    const host = createNiwa({ home: home.path });
    host.use(ctrl.plugin());
    host.use(plugin("custom-agent-stub", (api) => {
      api.action(customStub);
    }));
    host.use(workflow({ harnesses: [HARNESS], parkAfterMs: 60, agents: { "custom-stub": customStub } }));
    await host.serve();
    hosts.push(host);

    // 1. Prompt-less session.start.<harness> returns open session without quota wait / prepare.
    const file1 = join(home.path, "idle-open.js");
    await writeFile(
      file1,
      `export default workflow({ uses: ["session.start.${HARNESS}"], output: z.json() }, async () => {
        const s = await call("session.start.${HARNESS}", {});
        return { id: s.session, ref: s.ref };
      });`,
    );
    const { run: run1 } = await host.call(workflowStart, { file: file1 });
    await eventually(async () => finishedOutcomeOf(await host.records.read(), run1) !== undefined, 10_000);
    expect(finishedOutcomeOf(await host.records.read(), run1)).toEqual({
      status: "done",
      result: { id: "s-000001", ref: `${HARNESS} native-1` },
    });
    expect(ctrl.prepared).toHaveLength(0);

    // 2. Custom agent stub runs directly without composite lowering.
    const file2 = join(home.path, "custom-stub.js");
    await writeFile(
      file2,
      `export default workflow({ output: z.json() }, async () => {
        return await ask({ harness: "custom-stub" }, "ping");
      });`,
    );
    const { run: run2 } = await host.call(workflowStart, { file: file2 });
    await eventually(async () => finishedOutcomeOf(await host.records.read(), run2) !== undefined, 10_000);
    expect(finishedOutcomeOf(await host.records.read(), run2)).toEqual({
      status: "done",
      result: { answer: "stub:ping" },
    });
    expect(customCalls).toBe(1);
    expect(ctrl.prepared).toHaveLength(0);
  }, 30_000);

  test("revoked grant settles denied and uncertain delivery settles unknown with step pause", async () => {
    const home = await tempHome();
    homes.push(home);
    const ctrl = new MockSessionPortController();
    const host = await bootHost(home.path, ctrl);

    const file = join(home.path, "denied-and-uncertain.js");
    await writeFile(
      file,
      `export default workflow({ input: z.object({ msg: z.string() }), output: z.json() }, async (input) => {
        const opened = await call("session.start", { harness: "${HARNESS}", prompt: "" });
        return await call("session.send", { session: opened.session, message: input.msg }, { label: "send-step" });
      });`,
    );

    // Case 1: grant revoked -> denied pause on send-step.
    const { run: run1 } = await host.call(workflowStart, { file, args: { msg: "denied-case" } });
    await eventually(() => ctrl.prepared.length === 1, 10_000);
    await ctrl.resolveFailed(ctrl.prepared[0]!.op, "grant-revoked", "run grant was revoked");
    await eventually(
      async () =>
        (await host.records.read()).some(
          (r) => r.type === "workflow.run.paused" && (r.data as { run?: string }).run === run1,
        ),
      10_000,
    );
    const records1 = await host.records.read();
    const settled1 = records1.find(
      (r) => r.type === StepSettled.name && (r.data as { run?: string; key?: string }).run === run1 && (r.data as { key?: string }).key === "label:send-step",
    );
    expect((settled1?.data as { outcome?: unknown })?.outcome).toEqual({
      status: "denied",
      reason: "run grant was revoked",
    });

    // Case 2: uncertain delivery -> unknown pause on send-step with retry/skip/cancel choices.
    const { run: run2 } = await host.call(workflowStart, { file, args: { msg: "uncertain-case" } });
    await eventually(() => ctrl.prepared.length === 2, 10_000);
    await ctrl.resolveUncertain(ctrl.prepared[1]!.op, "socket closed after upload");
    await eventually(
      async () =>
        (await host.records.read()).some(
          (r) => r.type === "workflow.run.paused" && (r.data as { run?: string }).run === run2,
        ),
      10_000,
    );
    const records2 = await host.records.read();
    const pause2 = records2.find(
      (r) => r.type === "workflow.run.paused" && (r.data as { run?: string }).run === run2,
    );
    expect(pause2?.data).toMatchObject({
      run: run2,
      key: "label:send-step",
      choices: ["retry", "skip", "cancel"],
    });
  }, 30_000);

  test("RunStore verifies continuedFrom lineage and waitingFor formats session_operation steps", () => {
    const store = new RunStore();
    const run1 = RunId.parse("run-aaaaaa");
    const run2 = RunId.parse("run-bbbbbb");
    const runBad = RunId.parse("run-cccccc");
    let seqNum = 0;
    const push = (type: string, data: Record<string, unknown>) => {
      seqNum += 1;
      store.absorb({
        id: recordId(`r-${String(seqNum)}`),
        type: type as StoredRecord["type"],
        data,
        seq: seqNum as StoredRecord["seq"],
        cause: null,
        root: recordId(`r-${String(seqNum)}`),
        actor: { kind: "host" },
        at: (1_700_000_000_000 + seqNum) as StoredRecord["at"],
        schema: 1,
        stream: "main" as StoredRecord["stream"],
      });
    };

    push(RunRequested.name, { run: run1, file: "/synthetic/flow.ts", args: {} });
    push(RunStarted.name, { run: run1, file: "/synthetic/flow.ts", args: {} });
    push(RunSuperseded.name, { run: run1, by: run2, reason: "continued-as-new" });
    push(RunRequested.name, { run: run2, file: "/synthetic/flow.ts", args: {}, continuedFrom: run1 });
    push(RunStarted.name, { run: run2, file: "/synthetic/flow.ts", args: {}, continuedFrom: run1 });

    expect(store.verifiedContinuationOf(run1)).toBe(run2);
    expect(store.verifiedContinuationTip(run1)).toBe(run2);
    expect(store.isLineageTerminated(run1)).toBe(false);

    // Mismatched file breaks verification (prevents forged continuation).
    push(RunSuperseded.name, { run: run2, by: runBad, reason: "continued-as-new" });
    push(RunRequested.name, { run: runBad, file: "/synthetic/other.ts", args: {}, continuedFrom: run2 });
    expect(store.verifiedContinuationOf(run2)).toBeUndefined();

    // Waiting display for open session_operation step.
    const op = deriveWorkflowSessionOpId(run2, "label:ask", `${run2}/label:ask#1`);
    const digest = sessionOperationDigest("session.ask", { prompt: "hi" });
    push(StepStarted.name, {
      run: run2,
      key: "label:ask",
      attempt: 1,
      action: "session.ask",
      input: { prompt: "hi" },
      inputHash: "h",
      operationId: `${run2}/label:ask#1`,
      wait: { kind: "session_operation", op, digest, action: "session.ask", until: "answer" },
    });
    // Mark run2 active by creating a fresh active run for waitingFor check.
    const run3 = RunId.parse("run-dddddd");
    push(RunRequested.name, { run: run3, file: "/synthetic/flow.ts", args: {} });
    push(StepStarted.name, {
      run: run3,
      key: "label:ask",
      attempt: 1,
      action: "session.ask",
      input: { prompt: "hi" },
      inputHash: "h",
      operationId: `${run3}/label:ask#1`,
      wait: { kind: "session_operation", op, digest, action: "session.ask", until: "answer" },
    });
    expect(waitingFor({} as never, run3, [], store)).toBe("session operation session.ask");
  });
});
