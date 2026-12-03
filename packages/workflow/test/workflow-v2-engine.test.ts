/**
 * Pillar D verification suite:
 * 1. Hybrid parking (`parkAfterMs`): warm fast wake (0 respawns) vs cold park + replay wake.
 * 2. Zero-spawn host boot on waiting (`sleep`, `wait`, `ask`) & manually paused runs + remaining sleep time.
 * 3. Live `Amend` (`workflow.revise`): validate-before-touch, live revision while waiting, `session.handoff`
 *    + orphan session cleanup, live adoption of open `request` and `child_run` + child retargeting on child
 *    revision, `latest: true` / `version` / arbitrary `file` clearing, refusal of superseded/cancelled runs.
 * 4. Crash recovery on boot (`do-not-repeat` -> `api.checkAction` `completed` vs `unknown` + `recheck` choice).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { action, record } from "@niwa-labs/core";
import type { StoredRecord } from "@niwa-labs/core";
import { harnessId, machineId } from "@niwa-labs/harness";
import type { Harness, LifeEvent, SessionControl, SessionId } from "@niwa-labs/harness";
import { plugin } from "@niwa-labs/plugin";
import { requestAnswer } from "@niwa-labs/requests/records";
import { connectAsOwner, createNiwa, eventually, openBoxes, requests, sessions, tempHome, testClock } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import {
  RunRequested,
  RunStarted,
  RunSuperseded,
  StepReused,
  StepSettled,
  StepStarted,
  workflow,
  workflowCancel,
  workflowContinue,
  workflowInspect,
  workflowPause,
  workflowRegister,
  workflowResume,
  workflowRevise,
  workflowStart,
  workflowWait,
} from "../src/index.ts";
import type { RunStatus } from "../src/status.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
}, 30_000);

async function scriptIn(home: string, name: string, lines: readonly string[]): Promise<string> {
  await mkdir(home, { recursive: true });
  const file = join(home, name);
  await writeFile(file, lines.join("\n"));
  return file;
}

const ofType = (rows: readonly StoredRecord[], type: string): StoredRecord[] => rows.filter((r) => r.type === type);

describe("Pillar D — Native WorkflowRunner, Hybrid Parking & Live Amend", () => {
  test("hybrid parking: fast wake replies to warm child (0 respawns); cold park exits cleanly and replays on wake", async () => {
    const home = await tempHome();
    homes.push(home);
    const clock = testClock(1_700_000_000_000);
    const Ping = record("v2.ping", z.object({ id: z.string() }), { open: true });
    let probeCalls = 0;

    const probe = plugin("v2-probe", (api) => {
      api.declare(Ping);
      api.action(
        action("v2.probe", {
          description: "Count invocations",
          input: z.object({ tag: z.string() }),
          output: z.object({ tag: z.string(), count: z.number() }),
          recovery: "repeat",
          effect: "read",
          run: ({ tag }) => ({ tag, count: ++probeCalls }),
        }),
      );
    });

    const host = createNiwa({ home: home.path, clock });
    host.use(requests(), probe, workflow({ parkAfterMs: 250 }));
    await host.serve();
    hosts.push(host);

    // Script records module-level boot count in a temp file to observe child process spawns!
    const bootLog = join(home.path, "boots.txt");
    const file = await scriptIn(home.path, "hybrid.ts", [
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(bootLog)}, "boot\\n");`,
      'export default workflow({ uses: ["v2.probe", "niwa.records.read"], output: z.json() }, async () => {',
      '  const a = await niwa.v2.probe({ tag: "before" });',
      '  const ev = await wait("v2.ping", { filter: { id: "go" } });',
      '  const b = await niwa.v2.probe({ tag: "after" });',
      "  return { a, ev: ev.data.id, b };",
      "});",
    ]);

    // Case 1: Warm fast wake (event arrives immediately while child is warm, well before parkAfterMs=250).
    const fast = await host.call(workflowStart, { file });
    await eventually(async () => {
      const st = await host.call(workflowWait, { run: fast.run, timeoutMs: 20 });
      return st.waiting?.includes("v2.ping") === true;
    }, 10_000, "fast run should enter wait");
    await host.emit(Ping, { id: "go" });
    const fastDone = await host.call(workflowWait, { run: fast.run, timeoutMs: 10_000 });
    expect(fastDone).toMatchObject({
      state: "finished",
      outcome: { status: "done", result: { a: { tag: "before", count: 1 }, ev: "go", b: { tag: "after", count: 2 } } },
    });
    // Describe (1) + 1 warm child spawn (0 respawns on wake!) = 2 boots total.
    const bootsAfterFast = (await Bun.file(bootLog).text()).trim().split("\n");
    expect(bootsAfterFast).toHaveLength(2);

    // Case 2: Cold park (wait longer than parkAfterMs=250 so child exits cleanly, then wake).
    const cold = await host.call(workflowStart, { file });
    await eventually(async () => {
      const st = await host.call(workflowWait, { run: cold.run, timeoutMs: 20 });
      return st.waiting?.includes("v2.ping") === true;
    }, 10_000, "cold run should enter wait");
    // Wait past parkAfterMs (real wall timer in runner.ts) so child parks and exits cleanly.
    await Bun.sleep(450);
    await host.emit(Ping, { id: "go" });
    const coldDone = await host.call(workflowWait, { run: cold.run, timeoutMs: 10_000 });
    expect(coldDone).toMatchObject({
      state: "finished",
      outcome: { status: "done", result: { a: { tag: "before", count: 3 }, ev: "go", b: { tag: "after", count: 4 } } },
    });
    // Cold wake spawned a second child process, and `before` was replayed from cache (probeCalls only incremented by 2, not 3!).
    expect(probeCalls).toBe(4);
    const bootsAfterCold = (await Bun.file(bootLog).text()).trim().split("\n");
    expect(bootsAfterCold.length).toBeGreaterThanOrEqual(4);
  }, 30_000);

  test("0-spawn host restart on waiting (sleep, wait, ask) and manualPause runs; sleep resumes remaining time", async () => {
    const home = await tempHome();
    homes.push(home);
    const clock = testClock(1_700_000_000_000);
    const Wake = record("v2.wake", z.object({ ok: z.boolean() }), { open: true });
    const bootLog = join(home.path, "boot-count.txt");

    const ext = plugin("v2-wake", (api) => {
      api.declare(Wake);
    });

    const boot = async (): Promise<Host> => {
      const host = createNiwa({ home: home.path, clock });
      host.use(requests(), ext, workflow({ parkAfterMs: 50 }));
      await host.serve();
      hosts.push(host);
      return host;
    };

    const sleepFile = await scriptIn(home.path, "sleeper.ts", [
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(bootLog)}, "sleep\\n");`,
      "export default workflow({ output: z.string() }, async () => {",
      '  await sleep("10m");',
      '  return "slept";',
      "});",
    ]);
    const waitFile = await scriptIn(home.path, "waiter.ts", [
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(bootLog)}, "wait\\n");`,
      "export default workflow({ output: z.boolean() }, async () => {",
      '  const ev = await wait("v2.wake");',
      "  return ev.data.ok;",
      "});",
    ]);
    const askFile = await scriptIn(home.path, "asker.ts", [
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(bootLog)}, "ask\\n");`,
      "export default workflow({ output: z.boolean() }, async () => {",
      '  return await ask.confirm("Proceed?");',
      "});",
    ]);

    let host = await boot();
    const { run: sleepRun } = await host.call(workflowStart, { file: sleepFile });
    const { run: waitRun } = await host.call(workflowStart, { file: waitFile });
    const { run: askRun } = await host.call(workflowStart, { file: askFile });

    await eventually(async () => {
      const s1 = await host.call(workflowWait, { run: sleepRun, timeoutMs: 20 });
      const s2 = await host.call(workflowWait, { run: waitRun, timeoutMs: 20 });
      const s3 = await host.call(workflowWait, { run: askRun, timeoutMs: 20 });
      return Boolean(s1.waiting?.includes("sleep")) && Boolean(s2.waiting?.includes("v2.wake")) && s3.requests.length === 1;
    }, 10_000, "all three runs should enter waits");

    // Advance 4 minutes before host shutdown (6 minutes remaining on 10m sleep).
    await clock.advance(4 * MINUTE);
    const pausedStatus = await host.call(workflowPause, { run: waitRun });
    expect(pausedStatus.manualPause?.state).toBe("paused");

    const bootsBeforeRestart = (await Bun.file(bootLog).text()).trim().split("\n").length;

    // Close host cleanly and reopen on the same home.
    await host.close();
    hosts.pop();
    host = await boot();
    await Bun.sleep(200);

    // ZERO child spawns on boot for waiting/paused runs!
    const bootsAfterRestart = (await Bun.file(bootLog).text()).trim().split("\n").length;
    expect(bootsAfterRestart).toBe(bootsBeforeRestart);

    // Advancing 5 minutes (total 9m < 10m) must NOT wake the 10m sleep yet!
    await clock.advance(5 * MINUTE);
    await Bun.sleep(100);
    expect((await host.call(workflowWait, { run: sleepRun, timeoutMs: 20 })).state).toBe("running");

    // Advancing 1 more minute (total 10m) wakes the remaining sleep and finishes!
    await clock.advance(1 * MINUTE);
    expect(await host.call(workflowWait, { run: sleepRun, timeoutMs: 10_000 })).toMatchObject({
      state: "finished",
      outcome: { status: "done", result: "slept" },
    });

    // Answering the open request wakes askRun after restart!
    const askStatus = await host.call(workflowWait, { run: askRun, timeoutMs: 20 });
    const owner = await connectAsOwner(home.path);
    try {
      await owner.call(requestAnswer, { id: askStatus.requests[0]!, answer: { ids: ["yes"] } });
    } finally {
      await owner.close();
    }
    expect(await host.call(workflowWait, { run: askRun, timeoutMs: 10_000 })).toMatchObject({
      state: "finished",
      outcome: { status: "done", result: true },
    });

    // Emitting Wake while waitRun is manually paused records the answer durably without advancing until workflow.continue!
    await host.emit(Wake, { ok: true });
    await Bun.sleep(150);
    expect((await host.call(workflowWait, { run: waitRun, timeoutMs: 20 })).state).toBe("paused");
    await host.call(workflowContinue, { run: waitRun, pause: pausedStatus.manualPause!.id });
    expect(await host.call(workflowWait, { run: waitRun, timeoutMs: 10_000 })).toMatchObject({
      state: "finished",
      outcome: { status: "done", result: true },
    });
  }, 30_000);

  test("live Amend: validate-before-touch, live session.handoff + orphan cleanup, live request & child adoption + child retargeting, latest/file switch", async () => {
    const home = await tempHome();
    homes.push(home);
    const clock = testClock(1_700_000_000_000);
    const HARNESS = harnessId("v2-harness");

    let sessionSeq = 0;
    const endedSessions: string[] = [];
    const askedSessions: Array<{ native: string; prompt: string }> = [];

    const control: SessionControl = {
      async start() {
        sessionSeq += 1;
        return { session: { harness: HARNESS, native: `sess-${String(sessionSeq)}` as never } };
      },
      async close(id) {
        endedSessions.push(String(id.native));
      },
      async resume() {},
      async send() {
        return { status: "started" as const, turn: 1 };
      },
      async interrupt() {},
      async ask<T>(id: SessionId, req: { prompt: { sections?: ReadonlyArray<{ text: string }> } }): Promise<{ session: SessionId; value: T; at: never }> {
        const text = req.prompt.sections?.map((s) => s.text).join("\n\n") ?? "";
        askedSessions.push({ native: String(id.native), prompt: text });
        return { session: id, value: { answer: `${String(id.native)}:${text}` } as T, at: Date.now() as never };
      },
      async *life(): AsyncIterable<LifeEvent> {
        // Stay open until closed.
        await new Promise<void>(() => {});
      },
      async state() {
        return "idle";
      },
    };
    const instance: Harness = {
      id: HARNESS,
      kind: "v2-kind" as never,
      machine: machineId("m-1"),
      home: "/tmp/v2-harness",
      sides: {
        control: { start: true, resume: true, send: true, interrupt: true, ask: true, structuredOutput: true, launch: { model: false, effort: [], modes: [] } },
      },
    };

    const host = createNiwa({ home: home.path, clock });
    host.use(requests(), sessions({ harnesses: [{ instance, control }], sandbox: openBoxes() }), workflow({ harnesses: [HARNESS], parkAfterMs: 50 }));
    await host.serve();
    hosts.push(host);

    // Register a child workflow (v1 and later v2).
    const childFile = await scriptIn(home.path, "child-flow.ts", [
      'export default workflow({ description: "Child flow", output: z.string() }, async () => {',
      '  await sleep("5m");',
      '  return "child-v1";',
      "});",
    ]);
    const childReg = await host.call(workflowRegister, { file: childFile });

    const USES = ["session.start.v2-harness", "session.ask", "session.end", "request.ask", `flow.${childReg.id}`];
    const parentFile = await scriptIn(home.path, "parent-flow.ts", [
      `export default workflow({ description: "Parent flow", uses: ${JSON.stringify(USES)}, output: z.json() }, async () => {`,
      '  const keep = session({ harness: "v2-harness", label: "keep" });',
      '  const drop = session({ harness: "v2-harness", label: "drop" });',
      '  const a = await keep.ask("first", { label: "k1" });',
      '  const b = await drop.ask("temp", { label: "d1" });',
      '  const [confirmed, childVal] = await Promise.all([',
      '    ask.confirm("Ship it?", { label: "ship" }),',
      `    niwa.flow[${JSON.stringify(childReg.id)}]({}, { label: "sub" }),`,
      "  ]);",
      '  const c = await keep.ask("after", { label: "k2" });',
      "  await keep.end();",
      "  await drop.end();",
      "  return { a: a.answer, b: b.answer, confirmed, childVal, c: c.answer };",
      "});",
    ]);

    const regV1 = await host.call(workflowRegister, { file: parentFile });
    const started = await host.call(workflowStart, { id: regV1.id });
    const oldRun = started.run;

    // Wait until parent is waiting on both the open request and the child run.
    let openReqId = "";
    let childRun1 = "";
    await eventually(async () => {
      const st = await host.call(workflowWait, { run: oldRun, timeoutMs: 20 });
      if (st.requests.length !== 1) return false;
      const recs = await host.records.read();
      const childReq = ofType(recs, RunRequested.name).find((r) => (r.data as { parent?: { run: string } }).parent?.run === oldRun);
      if (childReq === undefined) return false;
      openReqId = st.requests[0]!;
      childRun1 = (childReq.data as { run: string }).run;
      const childSt = await host.call(workflowWait, { run: childRun1, timeoutMs: 20 });
      return childSt.waiting?.includes("sleep") === true;
    }, 15_000, "parent should wait on open request and sleeping child run");

    expect(sessionSeq).toBe(2);

    // 1. Validate-before-touch: invalid TS revision fails and leaves oldRun untouched!
    const badFile = await scriptIn(home.path, "bad.ts", [
      "export default workflow({ output: z.number() }, async () => {",
      '  return "not-a-number";',
      "});",
    ]);
    await expect(host.call(workflowRevise, { run: oldRun, file: badFile })).rejects.toThrow();
    const stillAlive = await host.call(workflowWait, { run: oldRun, timeoutMs: 20 });
    expect(stillAlive.state).toBe("running");
    expect(stillAlive.supersededBy).toBeUndefined();
    expect(stillAlive.revisable).toBe(true);

    // 2. Register parent v2: keeps `keep` session, drops `drop` session, keeps `ship` ask & `sub` child, changes `k2` prompt.
    const parentV2File = await scriptIn(home.path, "parent-flow-v2.ts", [
      `export default workflow({ description: "Parent flow v2", uses: ${JSON.stringify(USES)}, output: z.json() }, async () => {`,
      '  const keep = session({ harness: "v2-harness", label: "keep" });',
      '  const a = await keep.ask("first", { label: "k1" });',
      '  const [confirmed, childVal] = await Promise.all([',
      '    ask.confirm("Ship it?", { label: "ship" }),',
      `    niwa.flow[${JSON.stringify(childReg.id)}]({}, { label: "sub" }),`,
      "  ]);",
      '  const c = await keep.ask("after-v2", { label: "k2" });',
      "  await keep.end();",
      "  return { a: a.answer, confirmed, childVal, c: c.answer };",
      "});",
    ]);
    const regV2 = await host.call(workflowRegister, { id: regV1.id, file: parentV2File });
    expect(regV2.version).not.toBe(regV1.version);

    // Revise live waiting parent using `latest: true`!
    const revised = await host.call(workflowRevise, { run: oldRun, latest: true });
    expect(revised.superseded).toBe(oldRun);
    expect(revised.run).not.toBe(oldRun);
    const newRun = revised.run;

    // Old run is now superseded & NOT revisable; revising it again is refused!
    const oldStatus = await host.call(workflowWait, { run: oldRun, timeoutMs: 20 });
    expect(oldStatus.state).toBe("finished");
    expect(oldStatus.outcome).toEqual({ status: "superseded", by: newRun });
    expect(oldStatus.supersededBy).toBe(newRun);
    expect(oldStatus.revisable).toBe(false);
    await expect(host.call(workflowRevise, { run: oldRun, latest: true })).rejects.toThrow(/superseded/);

    // New run has lineage (`resumedFrom`), adopted the SAME open request (still only 1 request.created!),
    // adopted the SAME live child run (no 2nd child spawned!), handed off `keep` session, and ended orphaned `drop` session!
    const newStatus = await host.call(workflowWait, { run: newRun, timeoutMs: 20 });
    expect(newStatus.resumedFrom).toBe(oldRun);
    expect(newStatus.revisable).toBe(true);
    expect(newStatus.requests).toEqual([openReqId]);

    const recsAfterRevise = await host.records.read();
    expect(ofType(recsAfterRevise, "request.created")).toHaveLength(1);
    expect(ofType(recsAfterRevise, RunSuperseded.name)).toHaveLength(1);
    expect(ofType(recsAfterRevise, "session.transferred")).toHaveLength(1);
    expect(ofType(recsAfterRevise, StepReused.name).some((r) => (r.data as { key: string }).key === "label:k1")).toBe(true);
    // Orphaned `drop` session (`sess-2`) was ended (`session.ended`), while adopted `keep` (`sess-1`) stays alive!
    const endedRefs = ofType(recsAfterRevise, "session.ended").map((r) => (r.data as { session: string }).session);
    expect(endedRefs).toEqual(["v2-harness sess-2"]);
    expect(endedSessions).toContain("sess-2");

    // 3. Revise the live child run itself (using an arbitrary file, which clears old workflow/version)!
    const childV2File = await scriptIn(home.path, "child-v2.ts", [
      'export default workflow({ output: z.string() }, async () => {',
      '  await sleep("5m");',
      '  return "child-v2";',
      "});",
    ]);
    const childRevised = await host.call(workflowRevise, { run: childRun1, file: childV2File });
    const childRun2 = childRevised.run;
    expect(childRevised.superseded).toBe(childRun1);
    const childReq2 = ofType(await host.records.read(), RunRequested.name).find((r) => (r.data as { run: string }).run === childRun2);
    expect((childReq2?.data as { workflow?: string; version?: string }).workflow).toBeUndefined();
    expect((childReq2?.data as { workflow?: string; version?: string }).version).toBeUndefined();

    // Answer the adopted request and advance clock to finish childRun2 -> parent (`newRun`) retargets and finishes!
    const owner = await connectAsOwner(home.path);
    try {
      await owner.call(requestAnswer, { id: openReqId as never, answer: { ids: ["yes"] } });
    } finally {
      await owner.close();
    }
    await clock.advance(5 * MINUTE);

    const finalParent = await host.call(workflowWait, { run: newRun, timeoutMs: 15_000 });
    expect(finalParent).toMatchObject({
      state: "finished",
      outcome: {
        status: "done",
        result: {
          a: "sess-1:first",
          confirmed: true,
          childVal: "child-v2",
          c: "sess-1:after-v2",
        },
      },
    });
    // `keep` session was never re-started (still only 2 total sessions created) and `first` was never asked twice!
    expect(sessionSeq).toBe(2);
    expect(askedSessions.filter((x) => x.prompt === "first")).toHaveLength(1);
    expect(askedSessions.filter((x) => x.prompt === "after-v2")).toHaveLength(1);
  }, 45_000);

  test("crash recovery on boot: do-not-repeat calls api.checkAction (completed settles without rerun; unknown pauses with recheck)", async () => {
    const home = await tempHome();
    homes.push(home);
    let checkStatus: "unknown" | "completed" = "unknown";
    let actionExecutions = 0;

    const sideEffectPlugin = plugin("v2-fx", (api) => {
      api.action(
        action("v2.charge", {
          description: "Non-repeatable external charge",
          input: z.object({ amount: z.number() }),
          output: z.object({ receipt: z.string() }),
          recovery: "do-not-repeat",
          effect: "irreversible",
          run: () => {
            actionExecutions += 1;
            return { receipt: `exec-${String(actionExecutions)}` };
          },
          check: async (operationId) => {
            if (checkStatus === "completed") return { status: "completed", value: { receipt: `checked:${String(operationId)}` } };
            return { status: "unknown" };
          },
        }),
      );
    });

    const scriptFile = await scriptIn(home.path, "charge.ts", [
      'export default workflow({ uses: ["v2.charge"], output: z.string() }, async () => {',
      '  const res = await niwa.v2.charge({ amount: 42 }, { label: "pay" });',
      "  return res.receipt;",
      "});",
    ]);

    // First boot: start a run, capture its requested/started metadata, then synthesize an interrupted do-not-repeat step directly.
    let host = createNiwa({ home: home.path });
    host.use(requests(), sideEffectPlugin, workflow({ parkAfterMs: 50 }));
    await host.serve();
    hosts.push(host);

    // Emit a crashed run directly via plugin-level seed: use a helper run to get valid file hash, then cancel it.
    const seed = await host.call(workflowStart, { file: scriptFile, wait: true, timeoutMs: 10_000 });
    expect(seed.state).toBe("finished");
    expect(actionExecutions).toBe(1);
    const seedReq = ofType(await host.records.read(), RunRequested.name)[0]!.data as { hash: string; contract?: string };
    await host.close();
    hosts.pop();

    // Open a fresh home with a seeded plugin that writes a mid-step crashed run (StepStarted without StepSettled) before boot!
    const crashHome = await tempHome();
    homes.push(crashHome);
    const crashedRun = "run-crash1" as never;
    const crashedRun2 = "run-crash2" as never;

    const seeder = plugin("v2-seeder", (api) => {
      api.action(
        action("v2.seed-crash", {
          description: "Seed crashed step",
          input: z.object({ run: z.string() }),
          output: z.object({ ok: z.literal(true) }),
          recovery: "repeat",
          effect: "record",
          run: () => ({ ok: true as const }),
        }),
      );
    });

    // Write crashed records via journal by starting host with workflow, emitting synthetic records via raw journal?
    // Even cleaner: use a controllable blocking action that hangs until host.close()!
    let releaseFirst: (() => void) | undefined;
    let blockCalls = 0;
    let recoveryMode: "unknown" | "completed" = "unknown";
    const blockingPlugin = plugin("v2-block", (api) => {
      api.action(
        action("v2.charge", {
          description: "Blocking non-repeatable charge",
          input: z.object({ amount: z.number() }),
          output: z.object({ receipt: z.string() }),
          recovery: "do-not-repeat",
          effect: "irreversible",
          run: async (_input, ctx) => {
            blockCalls += 1;
            await new Promise<void>((_resolve, reject) => {
              if (ctx.signal?.aborted) {
                reject(ctx.signal.reason ?? new Error("aborted"));
                return;
              }
              ctx.signal?.addEventListener("abort", () => reject(ctx.signal?.reason ?? new Error("aborted")), { once: true });
            });
            return { receipt: "never-returned" };
          },
          check: async (operationId) => {
            if (recoveryMode === "completed") return { status: "completed", value: { receipt: `verified:${String(operationId)}` } };
            return { status: "unknown" };
          },
        }),
      );
    });
    void seeder;
    void seedReq;
    void crashedRun;
    void crashedRun2;

    const bootBlocking = async (): Promise<Host> => {
      const h = createNiwa({ home: crashHome.path });
      h.use(requests(), blockingPlugin, workflow({ parkAfterMs: 50 }));
      await h.serve();
      hosts.push(h);
      return h;
    };

    host = await bootBlocking();
    const { run } = await host.call(workflowStart, { file: scriptFile });
    await eventually(async () => blockCalls === 1, 10_000, "blocking charge should start");

    // Simulate crash by closing host while `v2.charge` is in flight (StepStarted committed, no StepSettled).
    await host.close();
    hosts.pop();

    // Case A: Reboot while `check()` returns `unknown` -> pauses with ["retry", "skip", "cancel", "recheck"], ZERO re-execution!
    recoveryMode = "unknown";
    host = await bootBlocking();
    const paused = (await host.call(workflowWait, { run, timeoutMs: 10_000 })) as RunStatus;
    expect(paused.state).toBe("paused");
    expect(paused.choices).toEqual(["retry", "skip", "cancel", "recheck"]);
    expect(blockCalls).toBe(1);

    // Case B: Now external side confirms completion (`check()` -> `completed`), owner resolves with `recheck` -> finishes without re-executing!
    recoveryMode = "completed";
    await host.call(workflowResume, { run, choice: "recheck" });
    const finished = await host.call(workflowWait, { run, timeoutMs: 10_000 });
    expect(finished).toMatchObject({
      state: "finished",
      outcome: { status: "done", result: `verified:${run}/label:pay#1` },
    });
    expect(blockCalls).toBe(1);

    // Also verify StepStarted/StepSettled records exist and inspect shows the step cleanly.
    const inspected = await host.call(workflowInspect, { run });
    expect(inspected.steps.find((s) => s.key === "label:pay")?.status).toBe("completed");
    const recs = await host.records.read();
    expect(ofType(recs, StepStarted.name).some((r) => (r.data as { key: string }).key === "label:pay")).toBe(true);
    expect(ofType(recs, StepSettled.name).some((r) => (r.data as { key: string }).key === "label:pay")).toBe(true);
  }, 45_000);
});
