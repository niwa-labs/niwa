// Host Pillar A lifecycle guarantees:
//   1. `niwa.invocation.cancel` for waiting, paused, and running invocations + no resurrection on late records
//   2. Host restart with waiting invocations: 0 handler calls on boot, wakes cleanly on real event or service emit
//   3. `niwa.invocation.move`: owner authorization check + `{ all: true }` batch move
//   4. `PluginApi` bridge methods: `api.call`, `api.checkAction`, `api.actionMeta`, `api.onCommit`

import { expect, test } from "bun:test";
import { z } from "zod";

import { connect } from "@niwa-labs/client";
import {
  CANCEL_INVOCATION_ACTION,
  CORE_TYPES,
  DeniedError,
  MOVE_ACTION,
  action,
  actionRef,
  grant,
  principalOf,
  record,
} from "@niwa-labs/core";
import type { CheckResult, Handler, OperationId, StoredRecord } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import { plugin } from "@niwa-labs/plugin";
import type { PluginApi } from "@niwa-labs/plugin";
import { eventually, tempHome } from "@niwa-labs/testing";

const Start = record("lc.start", z.object({ id: z.string() }));
const Answer = record("lc.answer", z.object({ id: z.string(), text: z.string() }));
const Done = record("lc.done", z.object({ id: z.string(), by: z.string() }));

function invocationStates(records: readonly StoredRecord[], invocation?: string) {
  return records
    .filter((r) => r.type === CORE_TYPES.invocationState)
    .map((r) => r.data as { invocation: string; state: string; reason?: string })
    .filter((d) => invocation === undefined || d.invocation === invocation);
}

function admittedInvocations(records: readonly StoredRecord[]) {
  return records
    .filter((r) => r.type === CORE_TYPES.invocationAdmitted)
    .map((r) => r.data as { invocation: string; handler: string });
}

// --- (a) niwa.invocation.cancel ----------------------------------------------

test("niwa.invocation.cancel cancels waiting invocation, frees slot, and prevents resurrection on late record", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  let handlerCalls = 0;

  niwa.use(
    plugin(
      "lc-wait",
      (api) => {
        api.declare(Start, Answer, Done);
        api.on(Start, { concurrency: 1 }, async (data, step) => {
          handlerCalls += 1;
          const got = await step.wait(Answer, { filter: { id: data.id }, key: "ans" });
          await step.emit(Done, { id: data.id, by: got.data.text });
        });
      },
      { version: "1" },
    ),
  );

  await niwa.serve();
  try {
    await niwa.emit(Start, { id: "first" });
    await niwa.emit(Start, { id: "second" });

    await eventually(async () => {
      const recs = await niwa.records.read();
      return invocationStates(recs).at(-1)?.state === "waiting";
    });
    const firstInv = admittedInvocations(await niwa.records.read())[0]!.invocation;
    // Concurrency is 1: second record is not admitted yet.
    expect(admittedInvocations(await niwa.records.read())).toHaveLength(1);
    expect(handlerCalls).toBe(1);

    const res = await niwa.call<{ invocation: string }, { cancelled: boolean }>(
      CANCEL_INVOCATION_ACTION,
      { invocation: firstInv },
    );
    expect(res).toEqual({ cancelled: true });
    expect(invocationStates(await niwa.records.read(), firstInv).at(-1)).toMatchObject({
      state: "done",
      reason: "cancelled",
    });

    // Idempotent when already done.
    const again = await niwa.call<{ invocation: string }, { cancelled: boolean }>(
      CANCEL_INVOCATION_ACTION,
      { invocation: firstInv },
    );
    expect(again).toEqual({ cancelled: false });

    // Subscription slot was freed: second invocation is admitted and waiting.
    await eventually(async () => admittedInvocations(await niwa.records.read()).length === 2);
    const secondInv = admittedInvocations(await niwa.records.read())[1]!.invocation;
    await eventually(async () => invocationStates(await niwa.records.read(), secondInv).at(-1)?.state === "waiting");

    // Late record for the cancelled first invocation must NOT resurrect it!
    const callsBeforeLate = handlerCalls;
    await niwa.emit(Answer, { id: "first", text: "late" });
    await Bun.sleep(100);
    expect(handlerCalls).toBe(callsBeforeLate);
    expect(await niwa.records.read({ types: [Done] })).toHaveLength(0);
    expect(invocationStates(await niwa.records.read(), firstInv).at(-1)?.state).toBe("done");
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

test("niwa.invocation.cancel cancels paused invocation and frees subscription slot", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  let shouldThrow = true;

  niwa.use(
    plugin(
      "lc-pause",
      (api) => {
        api.declare(Start, Done);
        api.on(Start, { concurrency: 1 }, async (data, step) => {
          if (shouldThrow) throw new Error("boom");
          await step.emit(Done, { id: data.id, by: "ok" });
        });
      },
      { version: "1" },
    ),
  );

  await niwa.serve();
  try {
    await niwa.emit(Start, { id: "p1" });
    await niwa.emit(Start, { id: "p2" });
    await eventually(async () => invocationStates(await niwa.records.read()).at(-1)?.state === "paused");

    const pausedInv = admittedInvocations(await niwa.records.read())[0]!.invocation;
    expect(admittedInvocations(await niwa.records.read())).toHaveLength(1);

    shouldThrow = false;
    const res = await niwa.call<{ invocation: string }, { cancelled: boolean }>(
      CANCEL_INVOCATION_ACTION,
      { invocation: pausedInv },
    );
    expect(res).toEqual({ cancelled: true });
    expect(invocationStates(await niwa.records.read(), pausedInv).at(-1)).toMatchObject({
      state: "done",
      reason: "cancelled",
    });

    // Second invocation now runs and completes.
    await eventually(async () => (await niwa.records.read({ types: [Done] })).length === 1);
    const [done] = await niwa.records.read({ types: [Done] });
    expect(done?.data).toEqual({ id: "p2", by: "ok" });
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

test("niwa.invocation.cancel aborts running invocation and ends it as done instead of waiting or paused", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  let started = false;
  let signalAborted = false;
  let handlerCalls = 0;

  niwa.use(
    plugin(
      "lc-run",
      (api) => {
        api.declare(Start, Answer);
        api.action(
          action("lc.block", {
            description: "blocks until aborted",
            input: z.object({}),
            output: z.object({}),
            recovery: "do-not-repeat",
            effect: "write",
            run: (_input, ctx) =>
              new Promise((_resolve, reject) => {
                started = true;
                ctx.signal?.addEventListener("abort", () => {
                  signalAborted = true;
                  reject(new Error("aborted"));
                });
              }),
          }),
        );
        api.on(Start, async (data, step) => {
          handlerCalls += 1;
          try {
            await step("lc.block" as never, {}, { key: "blk" });
          } catch {
            // Even if handler catches and tries to wait, cancellation ends it as done!
            await step.wait(Answer, { filter: { id: data.id }, key: "after" });
          }
        });
      },
      { version: "1" },
    ),
  );

  await niwa.serve();
  try {
    await niwa.emit(Start, { id: "r1" });
    await eventually(() => started);
    const inv = admittedInvocations(await niwa.records.read())[0]!.invocation;

    const res = await niwa.call<{ invocation: string }, { cancelled: boolean }>(
      CANCEL_INVOCATION_ACTION,
      { invocation: inv },
    );
    expect(res).toEqual({ cancelled: true });

    await eventually(async () => invocationStates(await niwa.records.read(), inv).at(-1)?.state === "done");
    expect(signalAborted).toBe(true);
    expect(invocationStates(await niwa.records.read(), inv).at(-1)).toMatchObject({
      state: "done",
      reason: "cancelled",
    });

    // Late record does not resurrect the cancelled invocation.
    const countAfterCancel = handlerCalls;
    await niwa.emit(Answer, { id: "r1", text: "late" });
    await Bun.sleep(100);
    expect(handlerCalls).toBe(countAfterCancel);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

test("niwa.invocation.cancel authorizes only owner or the handler's own plugin", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  let apiRef: PluginApi | undefined;

  niwa.use(
    plugin(
      "lc-auth",
      (api) => {
        apiRef = api;
        api.declare(Start, Answer);
        api.on(Start, async (data, step) => {
          await step.wait(Answer, { filter: { id: data.id }, key: "ans" });
        });
      },
      { version: "1" },
    ),
  );

  await niwa.serve();
  try {
    await niwa.emit(Start, { id: "a1" });
    await eventually(async () => invocationStates(await niwa.records.read()).at(-1)?.state === "waiting");
    const inv = admittedInvocations(await niwa.records.read())[0]!.invocation;

    // Non-owner client principal with broad grant is still refused.
    const stranger = principalOf("client", "stranger");
    const strangerToken = niwa.issueToken(stranger, { grant: grant([`call:${CANCEL_INVOCATION_ACTION}`]) });
    const client = await connect({ home: home.path, client: "stranger", token: strangerToken });
    try {
      await expect(client.call(CANCEL_INVOCATION_ACTION, { invocation: inv })).rejects.toThrow(/owner/);
    } finally {
      await client.close();
    }

    // Another plugin principal is refused.
    const otherPlugin = principalOf("plugin", "other-plugin");
    const otherToken = niwa.issueToken(otherPlugin, { grant: grant([`call:${CANCEL_INVOCATION_ACTION}`]) });
    const otherClient = await connect({ home: home.path, client: "other", token: otherToken });
    try {
      await expect(otherClient.call(CANCEL_INVOCATION_ACTION, { invocation: inv })).rejects.toThrow(/owner/);
    } finally {
      await otherClient.close();
    }

    // The handler's own plugin principal IS allowed.
    const ownPlugin = principalOf("plugin", "lc-auth");
    const ownToken = niwa.issueToken(ownPlugin, { grant: grant([`call:${CANCEL_INVOCATION_ACTION}`]) });
    const ownClient = await connect({ home: home.path, client: "own", token: ownToken });
    try {
      const res = await ownClient.call<{ invocation: string }, { cancelled: boolean }>(
        CANCEL_INVOCATION_ACTION,
        { invocation: inv },
      );
      expect(res).toEqual({ cancelled: true });
    } finally {
      await ownClient.close();
    }
    expect(apiRef).toBeDefined();
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

// --- (b) Zero-replay host restart for waiting invocations --------------------

test("restarting host restores waiting invocations with 0 handler calls until a real event arrives", async () => {
  const home = await tempHome();
  let firstCalls = 0;
  let secondCalls = 0;

  const makePlugin = (onEnter: () => void) =>
    plugin(
      "lc-restart",
      (api) => {
        api.declare(Start, Answer, Done);
        api.on(Start, async (data, step) => {
          onEnter();
          const got = await step.wait(Answer, { filter: { id: data.id }, key: "ans" });
          await step.emit(Done, { id: data.id, by: got.data.text });
        });
      },
      { version: "1" },
    );

  try {
    const first = createNiwa({ home: home.path });
    first.use(makePlugin(() => { firstCalls += 1; }));
    await first.serve();
    await first.emit(Start, { id: "r1" });
    await eventually(async () => invocationStates(await first.records.read()).at(-1)?.state === "waiting");
    expect(firstCalls).toBe(1);
    const statesBeforeRestart = invocationStates(await first.records.read()).length;
    await first.close();

    const second = createNiwa({ home: home.path });
    second.use(makePlugin(() => { secondCalls += 1; }));
    await second.serve();
    try {
      // Give event loop time to ensure nothing scheduled the waiting invocation.
      await Bun.sleep(150);
      expect(secondCalls).toBe(0);
      expect(invocationStates(await second.records.read())).toHaveLength(statesBeforeRestart);

      // Now emit the real answer: handler wakes once and finishes!
      await second.emit(Answer, { id: "r1", text: "woke" });
      await eventually(async () => (await second.records.read({ types: [Done] })).length === 1);
      expect(secondCalls).toBe(1);
      expect((await second.records.read({ types: [Done] }))[0]?.data).toEqual({ id: "r1", by: "woke" });
    } finally {
      await second.close();
    }
  } finally {
    await home.cleanup();
  }
});

test("restarting host restores wait slots BEFORE startServices so a service emit wakes waiting invocations immediately", async () => {
  const home = await tempHome();
  let secondCalls = 0;

  const makePlugin = (emitOnStart: boolean, onEnter: () => void) =>
    plugin(
      "lc-svc-wake",
      (api) => {
        api.declare(Start, Answer, Done);
        api.on(Start, async (data, step) => {
          onEnter();
          const got = await step.wait(Answer, { filter: { id: data.id }, key: "ans" });
          await step.emit(Done, { id: data.id, by: got.data.text });
        });
        if (emitOnStart) {
          api.service((ctx) => {
            void ctx.emit(Answer, { id: "s1", text: "from-service" });
            return () => {};
          });
        }
      },
      { version: "1" },
    );

  try {
    const first = createNiwa({ home: home.path });
    first.use(makePlugin(false, () => {}));
    await first.serve();
    await first.emit(Start, { id: "s1" });
    await eventually(async () => invocationStates(await first.records.read()).at(-1)?.state === "waiting");
    await first.close();

    const second = createNiwa({ home: home.path });
    second.use(makePlugin(true, () => { secondCalls += 1; }));
    await second.serve();
    try {
      await eventually(async () => (await second.records.read({ types: [Done] })).length === 1);
      expect(secondCalls).toBe(1);
      expect((await second.records.read({ types: [Done] }))[0]?.data).toEqual({ id: "s1", by: "from-service" });
    } finally {
      await second.close();
    }
  } finally {
    await home.cleanup();
  }
});

// --- (d) MOVE_ACTION: requireOwner + { all: true } ---------------------------

test("MOVE_ACTION enforces owner authorization and supports { all: true } batch move", async () => {
  const home = await tempHome();
  const StartB = record("lc.startb", z.object({ id: z.string() }));
  const DoneB = record("lc.doneb", z.object({ id: z.string(), by: z.string() }));
  const Fail = record("lc.fail", z.object({ id: z.string() }));

  const oldA: Handler<z.infer<typeof Start.schema>> = async (data, step) => {
    await step.wait(Answer, { filter: { id: data.id }, key: "ans" });
    await step.emit(Done, { id: data.id, by: "old-a" });
  };
  const newA: Handler<z.infer<typeof Start.schema>> = async (data, step) => {
    await step.wait(Answer, { filter: { id: data.id }, key: "ans" });
    await step.emit(Done, { id: data.id, by: "new-a" });
  };
  const oldB: Handler<z.infer<typeof StartB.schema>> = async (data, step) => {
    await step.wait(Answer, { filter: { id: data.id }, key: "ans" });
    await step.emit(DoneB, { id: data.id, by: "old-b" });
  };
  const newB: Handler<z.infer<typeof StartB.schema>> = async (data, step) => {
    await step.wait(Answer, { filter: { id: data.id }, key: "ans" });
    await step.emit(DoneB, { id: data.id, by: "new-b" });
  };

  const makeA = (h: Handler<z.infer<typeof Start.schema>>, v: string) =>
    plugin("mv-a", (api) => { api.declare(Start, Answer, Done); api.on(Start, h); }, { version: v });
  const makeB = (h: Handler<z.infer<typeof StartB.schema>>, v: string) =>
    plugin("mv-b", (api) => { api.declare(StartB, DoneB); api.on(StartB, h); }, { version: v });
  const makeFail = (v: string) =>
    plugin("mv-fail", (api) => {
      api.declare(Fail);
      api.on(Fail, () => {
        throw new Error("ordinary handler failure");
      });
    }, { version: v });

  try {
    const first = createNiwa({ home: home.path });
    first.use(makeA(oldA, "v1"), makeB(oldB, "v1"), makeFail("v1"));
    await first.serve();
    await first.emit(Start, { id: "x" });
    await first.emit(StartB, { id: "y" });
    await first.emit(Fail, { id: "z" });
    await eventually(async () => {
      const recs = await first.records.read();
      const invs = admittedInvocations(recs);
      const a = invs.find((i) => i.handler.startsWith("mv-a/"))?.invocation;
      const b = invs.find((i) => i.handler.startsWith("mv-b/"))?.invocation;
      const f = invs.find((i) => i.handler.startsWith("mv-fail/"))?.invocation;
      return (
        a !== undefined &&
        b !== undefined &&
        f !== undefined &&
        invocationStates(recs, a).at(-1)?.state === "waiting" &&
        invocationStates(recs, b).at(-1)?.state === "waiting" &&
        invocationStates(recs, f).at(-1)?.state === "paused"
      );
    });
    await first.close();

    // Restart with v2 for all three -> mv-a and mv-b pause with "plugin version unavailable",
    // while mv-fail stays paused with its ordinary handler failure reason.
    const second = createNiwa({ home: home.path });
    second.use(makeA(newA, "v2"), makeB(newB, "v2"), makeFail("v2"));
    await second.serve();
    try {
      await eventually(async () => {
        const recs = await second.records.read();
        const invs = admittedInvocations(recs).map((a) => a.invocation);
        return invs.length === 3 && invs.every((id) => invocationStates(recs, id).at(-1)?.state === "paused");
      });

      // Non-owner client is refused by MOVE_ACTION even with grant!
      const nonOwner = principalOf("client", "not-owner");
      const token = second.issueToken(nonOwner, { grant: grant([`call:${MOVE_ACTION}`]) });
      const client = await connect({ home: home.path, client: "not-owner", token });
      try {
        await expect(client.call(MOVE_ACTION, { all: true })).rejects.toThrow(/owner/);
      } finally {
        await client.close();
      }

      // Owner batch move moves ONLY the two "plugin version unavailable" paused invocations onto v2.
      const res = await second.call<{ all: true }, { moved: Array<{ invocation: string; from: string; to: string }> }>(
        MOVE_ACTION,
        { all: true },
      );
      expect(res.moved).toHaveLength(2);
      expect(res.moved.every((m) => m.from === "v1" && m.to === "v2")).toBe(true);
      expect(res.moved.some((m) => m.invocation.includes("mv-fail/"))).toBe(false);

      // Both moved invocations now wait on v2 and complete when answers arrive.
      await eventually(async () => {
        const recs = await second.records.read();
        const invs = admittedInvocations(recs).filter((i) => !i.handler.startsWith("mv-fail/")).map((i) => i.invocation);
        return invs.every((id) => invocationStates(recs, id).at(-1)?.state === "waiting");
      });
      await second.emit(Answer, { id: "x", text: "go" });
      await second.emit(Answer, { id: "y", text: "go" });
      await eventually(async () => (await second.records.read({ types: [Done, DoneB] })).length === 2);
      const bys = (await second.records.read({ types: [Done, DoneB] }))
        .map((r) => (r.data as { by: string }).by)
        .sort();
      expect(bys).toEqual(["new-a", "new-b"]);
    } finally {
      await second.close();
    }
  } finally {
    await home.cleanup();
  }
});

// --- (e) PluginApi bridge: call, checkAction, actionMeta, onCommit -----------

test("PluginApi bridge: call (with/without as, operationId, signal), checkAction, actionMeta, onCommit", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  let api!: PluginApi;

  const seenCalls: Array<{ op: OperationId; callerKind: string; principalId?: string; aborted: boolean }> = [];
  const checkLog: Array<{ op: OperationId; principalId?: string }> = [];

  const pingRef = actionRef("bridge.ping", {
    description: "pings with operationId and signal",
    input: z.object({ value: z.string(), waitForAbort: z.boolean().optional() }),
    output: z.object({ echoed: z.string(), op: z.string() }),
  });

  const noCheckRef = actionRef("bridge.nocheck", {
    description: "has no check handler",
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
  });

  const throwCheckRef = actionRef("bridge.throwcheck", {
    description: "whose check throws",
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
  });

  niwa.use(
    plugin(
      "bridge",
      (pApi) => {
        api = pApi;
        pApi.declare(Start);
        pApi.action(
          action(pingRef, {
            recovery: "repeat-with-key",
            effect: "write",
            run: async (input, ctx) => {
              if (input.waitForAbort) {
                await new Promise<void>((resolve) => {
                  ctx.signal?.addEventListener("abort", () => resolve(), { once: true });
                });
              }
              seenCalls.push({
                op: ctx.operationId,
                callerKind: ctx.caller.kind,
                principalId: ctx.caller.kind === "client" ? String(ctx.caller.principal?.id) : undefined,
                aborted: ctx.signal?.aborted === true,
              });
              return { echoed: input.value, op: ctx.operationId };
            },
            check: async (operationId, ctx): Promise<CheckResult<{ echoed: string; op: string }>> => {
              checkLog.push({
                op: operationId,
                principalId: ctx.caller.kind === "client" ? String(ctx.caller.principal?.id) : undefined,
              });
              return { status: "completed", value: { echoed: "from-check", op: operationId } };
            },
          }),
        );
        pApi.action(
          action(noCheckRef, {
            recovery: "do-not-repeat",
            effect: "irreversible",
            run: async () => ({ ok: true }),
          }),
        );
        pApi.action(
          action(throwCheckRef, {
            recovery: "repeat",
            effect: "read",
            run: async () => ({ ok: true }),
            check: async () => {
              throw new Error("check exploded");
            },
          }),
        );
      },
      { version: "1" },
    ),
  );

  await niwa.serve();
  try {
    // 1. actionMeta
    expect(api.actionMeta("bridge.ping")).toEqual({ effect: "write", recovery: "repeat-with-key" });
    expect(api.actionMeta("bridge.nocheck")).toEqual({ effect: "irreversible", recovery: "do-not-repeat" });
    expect(api.actionMeta("bridge.missing")).toBeUndefined();
    expect(api.actionMeta("invalid / name")).toBeUndefined();

    // 2. call without `as` (as host) + explicit operationId + signal
    const op1 = "op-custom-1" as OperationId;
    const out1 = await api.call(pingRef, { value: "hi" }, { operationId: op1 });
    expect(out1).toEqual({ echoed: "hi", op: op1 });
    expect(seenCalls.at(-1)).toEqual({ op: op1, callerKind: "host", principalId: undefined, aborted: false });

    const ac = new AbortController();
    const pending = api.call(pingRef, { value: "sig", waitForAbort: true }, { signal: ac.signal });
    await Bun.sleep(10);
    ac.abort("stop");
    await pending;
    expect(seenCalls.at(-1)?.aborted).toBe(true);

    // 3. call with `as` enforces grant (atDoor = true)
    const allowedRun = principalOf("run", "run-allowed");
    niwa.issueToken(allowedRun, { grant: grant(["call:bridge.ping"]) });
    const out2 = await api.call(pingRef, { value: "as-run" }, { as: allowedRun, operationId: "op-run-1" as OperationId });
    expect(out2).toEqual({ echoed: "as-run", op: "op-run-1" });
    expect(seenCalls.at(-1)).toEqual({ op: "op-run-1" as OperationId, callerKind: "client", principalId: "run-allowed", aborted: false });

    const deniedRun = principalOf("run", "run-denied");
    niwa.issueToken(deniedRun, { grant: grant(["call:bridge.nocheck"]) });
    await expect(api.call(pingRef, { value: "nope" }, { as: deniedRun })).rejects.toThrow(DeniedError);

    // 4. checkAction
    const checked = await api.checkAction("bridge.ping", "op-chk-1" as OperationId, allowedRun);
    expect(checked).toEqual({ status: "completed", value: { echoed: "from-check", op: "op-chk-1" } });
    expect(checkLog.at(-1)).toEqual({ op: "op-chk-1" as OperationId, principalId: "run-allowed" });

    expect(await api.checkAction("bridge.nocheck", "op-chk-2" as OperationId)).toEqual({ status: "unknown" });
    expect(await api.checkAction("bridge.throwcheck", "op-chk-3" as OperationId)).toEqual({ status: "unknown" });
    expect(await api.checkAction("bridge.does-not-exist", "op-chk-4" as OperationId)).toEqual({ status: "unknown" });

    // 5. onCommit synchronous observer + unsubscribe
    const batches: string[][] = [];
    const unsubscribe = api.onCommit((records) => {
      batches.push(records.map((r) => String(r.type)));
    });
    const emitted = await niwa.emit(Start, { id: "c1" });
    // Synchronous: already observed right after emit returns!
    expect(batches.some((b) => b.includes(String(emitted.type)))).toBe(true);

    const countBeforeUnsub = batches.length;
    unsubscribe();
    await niwa.emit(Start, { id: "c2" });
    expect(batches.length).toBe(countBeforeUnsub);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});
