import { afterEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { action, actionName, record } from "@niwa-labs/core";
import type { ActionName } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { requestAnswer, requestGet } from "@niwa-labs/requests/records";
import { connectAsOwner, createNiwa, eventually, requests, tempHome, testClock, timers } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { workflow } from "../src/index.ts";
import { hasLiveChild } from "../src/runner.ts";

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
});

const ContinueEvt = record("sdktest.continue", z.object({ ok: z.boolean() }));

async function setup(opts: { parkAfterMs?: number } = {}) {
  const home = await tempHome();
  homes.push(home);
  const calls: string[] = [];
  let sessCounter = 0;

  const sessionStart = action("session.start.fake", {
    description: "Fake session start",
    input: z.object({ harness: z.string().optional(), label: z.string().optional(), prompt: z.string().optional() }),
    output: z.object({ session: z.string(), ref: z.string() }),
    recovery: "do-not-repeat",
    effect: "write",
    run: async ({ prompt }) => {
      sessCounter += 1;
      const id = `sess-${String(sessCounter)}`;
      calls.push(prompt === undefined ? `start:${id}` : `ask-oneshot:${id}`);
      return { session: id, ref: `fake ${id}` };
    },
  });

  const sessionAsk = action("session.ask", {
    description: "Fake session ask/turn",
    input: z.object({ session: z.string(), prompt: z.unknown(), schema: z.unknown().optional() }),
    output: z.object({ value: z.unknown() }),
    recovery: "do-not-repeat",
    effect: "write",
    run: async ({ session, prompt }) => {
      const text =
        typeof prompt === "string"
          ? prompt
          : Array.isArray((prompt as { sections?: Array<{ text: string }> })?.sections)
            ? (prompt as { sections: Array<{ text: string }> }).sections.map((s) => s.text).join("\n")
            : "";
      calls.push(`turn:${session}:${text}`);
      return { value: { answer: `reply:${text}` } };
    },
  });

  const sessionInterrupt = action("session.interrupt", {
    description: "Fake session interrupt",
    input: z.object({ session: z.string() }),
    output: z.object({ interrupted: z.boolean() }),
    recovery: "repeat",
    effect: "write",
    run: async ({ session }) => {
      calls.push(`interrupt:${session}`);
      return { interrupted: true };
    },
  });

  const sessionEnd = action("session.end", {
    description: "Fake session end",
    input: z.object({ session: z.string(), reason: z.string() }),
    output: z.object({ ended: z.boolean() }),
    recovery: "repeat",
    effect: "write",
    run: async ({ session }) => {
      calls.push(`end:${session}`);
      return { ended: true };
    },
  });

  const emitContinue = action("sdktest.go", {
    description: "Emit continue event",
    input: z.object({ ok: z.boolean() }),
    output: z.object({ ok: z.boolean() }),
    recovery: "do-not-repeat",
    effect: "record",
    run: async (input, ctx) => {
      await ctx.emit(ContinueEvt, input);
      return input;
    },
  });

  const host = createNiwa({ home: home.path, clock: testClock(1_700_000_000_000) });
  host.use(requests());
  host.use(timers([]));
  host.use(
    plugin("sdktest", (api) => {
      api.declare(ContinueEvt);
      api.action(sessionStart);
      api.action(sessionAsk);
      api.action(sessionInterrupt);
      api.action(sessionEnd);
      api.action(emitContinue);
    }),
  );
  host.use(
    workflow({
      agentAction: sessionStart,
      triggers: [ContinueEvt],
      ...(opts.parkAfterMs === undefined ? {} : { parkAfterMs: opts.parkAfterMs }),
    }),
  );
  await host.serve();
  hosts.push(host);

  const wf = (name: string) => actionName(`workflow.${name}`) as ActionName;
  return { home, host, calls, wf, emitContinue };
}

test("requests.create composes with wait.any, requests.wait, and requests.cancel", async () => {
  const { home, host, wf } = await setup({ parkAfterMs: 25 });
  const file = join(home.path, "requests-sdk.ts");
  await writeFile(
    file,
    `export default workflow(
      {
        description: "compose requests.create with wait.any and requests.cancel",
        output: z.object({ winnerTag: z.string().optional(), confirmed: z.boolean(), cancelledId: z.string() }),
      },
      async () => {
        const reqA = await requests.create({ kind: "confirm", text: "Deploy now?" }, { label: "req-a" });
        const reqB = await requests.create({ kind: "text", text: "Alternative note?" }, { label: "req-b" });
        const hit = await wait.any("pick-one", [
          { kind: "request", id: reqA.id, tag: "a" },
          { kind: "request", id: reqB.id, tag: "b" },
          { kind: "timer", after: "1h", tag: "timeout" },
        ]);
        await requests.cancel(reqB.id, { reason: "reqA answered first", label: "cancel-b" });
        const waited = await requests.wait(reqA.id, { label: "wait-a" });
        const ans = waited.answer as { ids: string[] };
        return { winnerTag: hit.tag, confirmed: ans.ids[0] === "yes", cancelledId: reqB.id };
      },
    );\n`,
  );

  const started = (await host.call(wf("start"), { file })) as { run: string };

  // Wait until both requests exist and the run is waiting.
  let openIds: string[] = [];
  await eventually(async () => {
    const res = (await host.call(actionName("request.open") as ActionName, {})) as {
      requests: Array<{ id?: string; title?: string; input?: { title?: string } }>;
    };
    const titleOf = (r: { title?: string; input?: { title?: string } }) => r.title ?? r.input?.title;
    const a = res.requests.find((r) => titleOf(r) === "Deploy now?");
    const b = res.requests.find((r) => titleOf(r) === "Alternative note?");
    if (a?.id !== undefined && b?.id !== undefined) {
      openIds = [a.id, b.id];
      return true;
    }
    return false;
  });

  // Answer reqA — wakes wait.any, cancels reqB, and requests.wait(reqA.id) resolves immediately from settled state.
  const ownerClient = await connectAsOwner(home.path);
  try {
    await ownerClient.call(requestAnswer, { id: openIds[0]!, answer: { ids: ["yes"] } });
  } finally {
    await ownerClient.close();
  }

  const done = (await host.call(wf("wait"), { run: started.run, timeoutMs: 10_000 })) as {
    state: string;
    outcome?: { status: string; result?: { winnerTag?: string; confirmed: boolean; cancelledId: string } };
  };
  expect(done.state).toBe("finished");
  expect(done.outcome?.status).toBe("done");
  expect(done.outcome?.result).toEqual({
    winnerTag: "a",
    confirmed: true,
    cancelledId: openIds[1]!,
  });

  const reqBState = await host.call(requestGet, { id: openIds[1]! });
  expect(reqBState.status).toBe("cancelled");
});

test("sessions.open supports await using with turn, interrupt, and idempotent disposal on replay", async () => {
  const { home, host, calls, wf, emitContinue } = await setup({ parkAfterMs: 25 });
  const file = join(home.path, "sessions-sdk.ts");
  await writeFile(
    file,
    `export default workflow(
      {
        description: "step-by-step session handle with await using and replay",
        output: z.object({ first: z.string(), interrupted: z.boolean(), second: z.string(), resumed: z.boolean() }),
      },
      async () => {
        let first = "";
        let interrupted = false;
        let second = "";
        {
          await using s = await sessions.open({ harness: "fake", label: "coder" });
          const r1 = await s.turn("plan work", { label: "t1" });
          first = r1.answer;
          const intr = await s.interrupt({ label: "int1" });
          interrupted = intr.interrupted;
          const r2 = await s.turn("apply patch", { label: "t2" });
          second = r2.answer;
        }
        // Cold-park AFTER the await using block so replay re-enters the block and verifies disposal is idempotent!
        const evt = await wait.any("resume", [
          { kind: "event", type: "sdktest.continue", tag: "go" },
          { kind: "timer", after: "1h", tag: "late" },
        ]);
        return { first, interrupted, second, resumed: (evt.data as { ok: boolean }).ok };
      },
    );\n`,
  );

  const started = (await host.call(wf("start"), { file })) as { run: string };

  // Wait for cold park on the post-session wait.any step.
  await eventually(() => calls.includes("end:sess-1") && !hasLiveChild(started.run));

  // Wake run -> replays from top, re-enters `await using s = await sessions.open(...)` and hits cached `session.end`!
  await host.call(emitContinue, { ok: true });

  const done = (await host.call(wf("wait"), { run: started.run, timeoutMs: 10_000 })) as {
    state: string;
    outcome?: { status: string; result?: { first: string; interrupted: boolean; second: string; resumed: boolean } };
  };
  expect(done.state).toBe("finished");
  expect(done.outcome?.status).toBe("done");
  expect(done.outcome?.result).toEqual({
    first: "reply:plan work",
    interrupted: true,
    second: "reply:apply patch",
    resumed: true,
  });

  // Verify every step (including session.end from await using) ran ONCE despite cold-park replay!
  expect(calls).toEqual([
    "start:sess-1",
    "turn:sess-1:plan work",
    "interrupt:sess-1",
    "turn:sess-1:apply patch",
    "end:sess-1",
  ]);
});
