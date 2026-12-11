// Scheduled turn SDK (`runScheduledTurn` and `resolveScheduledSession`): compile-time overload
// inference (freeform string answer vs Zod typed output) and runtime behavior across fresh,
// dedicated (KV-backed persistent with reuse, compaction, and recovery), and target session modes.

import { afterEach, expect, test } from "bun:test";
import { z } from "zod";

import { kv, plugin, stubAction } from "@niwa-labs/testing";

import {
  DEFAULT_SCHEDULED_SESSIONS_NAMESPACE,
  resolveScheduledSession,
  runScheduledTurn,
} from "../src/index.ts";
import type {
  ResolvedScheduledSession,
  ScheduledFreeformTurnResult,
  ScheduledTypedTurnResult,
} from "../src/index.ts";
import { flowHost, resultOf } from "./support.ts";
import type { FlowHost } from "./support.ts";

// --- Compile-time TypeScript overload & inference assertions --------------------------------

type AssertTrue<T extends true> = T;
type IsExact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;

const ReportSchema = z.object({
  status: z.enum(["ok", "warn"]),
  count: z.number().default(1),
  summary: z.string().transform((text) => text.trim()),
});

// Direct call-site type checks (never executed, verified statically by `tsc --noEmit`).
async function _typeCheckScheduledTurnOverloads() {
  const freeform = await runScheduledTurn({
    prompt: "Check status",
    session: { mode: "fresh" },
    harness: "fake",
  });
  const _freeformExact: AssertTrue<IsExact<typeof freeform, ScheduledFreeformTurnResult>> = true;
  const _freeformAnswer: string = freeform.answer;
  // @ts-expect-error freeform result has `answer`, not `output`
  void freeform.output;

  const explicitUndefined = await runScheduledTurn({
    prompt: "Check status",
    session: { mode: "target", sessionId: "s-1" },
    schema: undefined,
  });
  const _explicitExact: AssertTrue<IsExact<typeof explicitUndefined, ScheduledFreeformTurnResult>> = true;

  const typed = await runScheduledTurn({
    prompt: "Summarize",
    session: { mode: "dedicated", sessionKey: "daily", compactBeforeTurn: true },
    harness: "fake",
    schema: ReportSchema,
  });
  const _typedExact: AssertTrue<
    IsExact<typeof typed, ScheduledTypedTurnResult<{ status: "ok" | "warn"; count: number; summary: string }>>
  > = true;
  const _status: "ok" | "warn" = typed.output.status;
  const _count: number = typed.output.count;
  const _summary: string = typed.output.summary;
  // @ts-expect-error typed result has `output`, not `answer`
  void typed.answer;

  const handle = await resolveScheduledSession({
    session: { mode: "dedicated", sessionKey: "multi" },
    harness: "fake",
  });
  const _handleExact: AssertTrue<IsExact<typeof handle, ResolvedScheduledSession>> = true;
  const _handleId: string = handle.id;

  return { _freeformExact, _freeformAnswer, _explicitExact, _typedExact, _status, _count, _summary, _handleExact, _handleId };
}
void _typeCheckScheduledTurnOverloads;

// --- Runtime test harness with realistic stub session actions + real kv() -------------------

interface SessionEventLog {
  readonly kind: "harness-list" | "start" | "resume" | "compact" | "turn-send" | "turn-wait" | "ask" | "end";
  readonly session?: string;
  readonly harness?: string;
  readonly persistent?: boolean;
  readonly message?: string;
  readonly prompt?: unknown;
  readonly schema?: unknown;
  readonly visible?: unknown;
}

interface StubSessionHost {
  readonly flow: FlowHost;
  readonly events: SessionEventLog[];
  readonly ended: Set<string>;
  readonly live: Set<string>;
  nextAnswer: (session: string, message: string) => { status: "completed"; value: unknown } | { status: "no-answer" };
  nextAsk: (session: string, prompt: unknown, schema: unknown) => unknown;
}

const hosts: FlowHost[] = [];
afterEach(async () => {
  for (const one of hosts.splice(0)) await one.close();
}, 30_000);

async function scheduledHost(opts: { initialLive?: readonly string[]; compactUnsupported?: boolean } = {}): Promise<StubSessionHost> {
  const events: SessionEventLog[] = [];
  const ended = new Set<string>();
  const live = new Set<string>(opts.initialLive ?? []);
  const pendingTurns = new Map<string, { session: string; message: string }>();
  let sessionSeq = 0;
  let turnSeq = 0;

  const controller: Omit<StubSessionHost, "flow"> = {
    events,
    ended,
    live,
    nextAnswer: (session, message) => ({ status: "completed", value: `freeform[${session}]: ${message}` }),
    nextAsk: (session, prompt) => ({ status: "ok", summary: `  asked[${session}]: ${String(prompt)}  ` }),
  };

  const flow = await flowHost(
    {},
    {
      plugins: (home) => [
        kv(),
        plugin("stub-sessions", (api) => {
          api.action(
            stubAction("harness.list", {
              home,
              input: z.looseObject({ limit: z.number().optional(), includeOptions: z.boolean().optional() }),
              output: z.object({ items: z.array(z.object({ name: z.string(), primary: z.literal(true).optional() })) }),
              recovery: "repeat",
              effect: "read",
              result: (input) => {
                // Ignore `workflow.check`'s catalogue probe (`includeOptions: true`) so `events` reflects only script calls.
                if (input.includeOptions !== true) events.push({ kind: "harness-list" });
                return { items: [{ name: "secondary-h" }, { name: "primary-h", primary: true as const }] };
              },
            }),
          );
          api.action(
            stubAction("session.start", {
              home,
              input: z.looseObject({
                harness: z.string(),
                prompt: z.unknown(),
                persistent: z.boolean().optional(),
                visible: z.unknown().optional(),
              }),
              output: z.object({ session: z.string(), ref: z.string() }),
              recovery: "do-not-repeat",
              effect: "write",
              result: (input) => {
                sessionSeq += 1;
                const id = `s-${String(sessionSeq)}`;
                live.add(id);
                events.push({
                  kind: "start",
                  session: id,
                  harness: input.harness,
                  ...(input.persistent === undefined ? {} : { persistent: input.persistent }),
                  ...(input.visible === undefined ? {} : { visible: input.visible }),
                });
                return { session: id, ref: `${input.harness} ${id}` };
              },
            }),
          );
          api.action(
            stubAction("session.resume", {
              home,
              input: z.looseObject({ session: z.string() }),
              output: z.object({ resumed: z.boolean(), session: z.string(), ref: z.string() }),
              recovery: "repeat",
              effect: "write",
              result: ({ session }) => {
                events.push({ kind: "resume", session });
                if (ended.has(session) || !live.has(session)) {
                  throw new Error(`the session "${session}" has ended or does not exist`);
                }
                return { resumed: true, session, ref: `fake ${session}` };
              },
            }),
          );
          api.action(
            stubAction("session.compact", {
              home,
              input: z.looseObject({ session: z.string(), customInstructions: z.string().optional() }),
              output: z.object({ compacted: z.boolean() }),
              recovery: "do-not-repeat",
              effect: "write",
              result: ({ session }) => {
                events.push({ kind: "compact", session });
                if (opts.compactUnsupported) {
                  const err = new Error("compact is not supported");
                  err.name = "Unsupported";
                  throw err;
                }
                return { compacted: true };
              },
            }),
          );
          api.action(
            stubAction("session.turn-send", {
              home,
              input: z.looseObject({
                session: z.string(),
                message: z.string(),
                schema: z.unknown().optional(),
              }),
              output: z.object({
                receipt: z.object({ status: z.literal("started"), turn: z.number() }),
                handle: z.object({ session: z.string(), operation: z.string(), turn: z.number() }),
              }),
              recovery: "repeat-with-key",
              effect: "write",
              result: ({ session, message, schema }) => {
                turnSeq += 1;
                const op = `op-${String(turnSeq)}`;
                pendingTurns.set(op, { session, message });
                events.push({
                  kind: "turn-send",
                  session,
                  message,
                  ...(schema === undefined ? {} : { schema }),
                });
                return {
                  receipt: { status: "started" as const, turn: turnSeq },
                  handle: { session, operation: op, turn: turnSeq },
                };
              },
            }),
          );
          api.action(
            stubAction("session.turn-wait", {
              home,
              input: z.looseObject({ session: z.string(), operation: z.string(), turn: z.number().optional() }),
              output: z.any(),
              recovery: "repeat",
              effect: "read",
              result: ({ session, operation }) => {
                events.push({ kind: "turn-wait", session });
                const entry = pendingTurns.get(operation);
                return controller.nextAnswer(session, entry?.message ?? "");
              },
            }),
          );
          api.action(
            stubAction("session.ask", {
              home,
              input: z.looseObject({ session: z.string(), prompt: z.unknown(), schema: z.unknown() }),
              output: z.object({ value: z.unknown() }),
              recovery: "do-not-repeat",
              effect: "write",
              result: ({ session, prompt, schema }) => {
                events.push({ kind: "ask", session, prompt, schema });
                return { value: controller.nextAsk(session, prompt, schema) };
              },
            }),
          );
          api.action(
            stubAction("session.end", {
              home,
              input: z.looseObject({ session: z.string(), reason: z.string(), workflowCleanup: z.boolean().optional() }),
              output: z.object({ ended: z.boolean() }),
              recovery: "repeat",
              effect: "write",
              result: ({ session }) => {
                // Match real `sessions()` idempotency: ending an already-ended session is a no-op.
                const id = session.includes(" ") ? session.split(" ").pop()! : session;
                if (ended.has(id)) return { ended: false };
                events.push({ kind: "end", session: id });
                live.delete(id);
                ended.add(id);
                return { ended: true };
              },
            }),
          );
        }),
      ],
    },
  );
  hosts.push(flow);
  return Object.assign(controller, { flow });
}

test("fresh mode runs a freeform turn without JSON wrapper, ends cleanly, and supports keepOpen + default harness", async () => {
  const ctx = await scheduledHost();

  const freeform = resultOf(
    await ctx.flow.run(`
      import { runScheduledTurn } from "@niwa-labs/flow";
      export default workflow({ output: z.json() }, async () =>
        runScheduledTurn({
          prompt: "Check CI failures",
          session: { mode: "fresh" },
          visible: ["kv.get"],
          key: "check",
        }));
    `),
  );

  expect(freeform).toEqual({
    session: "s-1",
    mode: "fresh",
    reused: false,
    answer: "freeform[s-1]: Check CI failures",
  });
  // Resolved primary harness from harness.list, started non-persistent, sent freeform (no schema!), and closed.
  expect(ctx.events.map((e) => e.kind)).toEqual(["harness-list", "start", "turn-send", "turn-wait", "end"]);
  expect(ctx.events[1]).toMatchObject({ kind: "start", harness: "primary-h", visible: { actions: ["kv.get"] } });
  expect(ctx.events[1]?.persistent).toBeUndefined();
  expect(ctx.events[2]?.schema).toBeUndefined();
  expect(ctx.ended.has("s-1")).toBe(true);

  // keepOpen: true starts with persistent: true and leaves the session alive.
  ctx.events.length = 0;
  const kept = resultOf(
    await ctx.flow.run(`
      import { runScheduledTurn } from "@niwa-labs/flow";
      export default workflow({ output: z.json() }, async () =>
        runScheduledTurn({
          prompt: "Stay warm",
          session: { mode: "fresh" },
          harness: "explicit-h",
          keepOpen: true,
        }));
    `),
  );
  expect(kept).toEqual({
    session: "s-2",
    mode: "fresh",
    reused: false,
    answer: "freeform[s-2]: Stay warm",
  });
  expect(ctx.events.map((e) => e.kind)).toEqual(["start", "turn-send", "turn-wait"]);
  expect(ctx.events[0]).toMatchObject({ kind: "start", harness: "explicit-h", persistent: true });
  expect(ctx.live.has("s-2")).toBe(true);
}, 30_000);

test("fresh mode supports typed Zod schema with defaults/transforms and empty freeform no-answer", async () => {
  const ctx = await scheduledHost();

  const typed = resultOf(
    await ctx.flow.run(`
      import { runScheduledTurn } from "@niwa-labs/flow";
      const Out = z.object({
        status: z.enum(["ok", "warn"]),
        count: z.number().default(7),
        summary: z.string().transform((s) => s.trim()),
      });
      export default workflow({ output: z.json() }, async () =>
        runScheduledTurn({
          prompt: "Audit build",
          session: { mode: "fresh" },
          harness: "fake",
          schema: Out,
          label: "audit",
        }));
    `),
  );

  expect(typed).toEqual({
    session: "s-1",
    mode: "fresh",
    reused: false,
    output: { status: "ok", count: 7, summary: "asked[s-1]: Audit build" },
  });
  expect(ctx.events.map((e) => e.kind)).toEqual(["start", "ask", "end"]);
  expect(ctx.events[1]?.schema).toMatchObject({ type: "object", required: ["status", "summary"] });

  // Freeform no-answer settles cleanly as empty string.
  ctx.nextAnswer = () => ({ status: "no-answer" });
  const quiet = resultOf(
    await ctx.flow.run(`
      import { runScheduledTurn } from "@niwa-labs/flow";
      export default workflow({ output: z.json() }, async () =>
        runScheduledTurn({
          prompt: "Silent tool work",
          session: { mode: "fresh" },
          harness: "fake",
        }));
    `),
  );
  expect(quiet).toEqual({ session: "s-2", mode: "fresh", reused: false, answer: "" });
}, 30_000);

test("dedicated mode creates, persists in kv, reuses with compactBeforeTurn, and transparently recovers when ended", async () => {
  const ctx = await scheduledHost();

  const script = (prompt: string, compactBeforeTurn = false) => `
    import { runScheduledTurn } from "@niwa-labs/flow";
    export default workflow({ output: z.json() }, async () =>
      runScheduledTurn({
        prompt: ${JSON.stringify(prompt)},
        session: { mode: "dedicated", sessionKey: "morning-digest", compactBeforeTurn: ${String(compactBeforeTurn)} },
        harness: "fake",
        key: "digest",
      }));
  `;

  // Run 1: creates dedicated persistent session s-1, saves to kv, does NOT close or compact.
  const first = resultOf(await ctx.flow.run(script("tick 1", true)));
  expect(first).toEqual({
    session: "s-1",
    mode: "dedicated",
    reused: false,
    answer: "freeform[s-1]: tick 1",
  });
  expect(ctx.events.map((e) => e.kind)).toEqual(["start", "turn-send", "turn-wait"]);
  expect(ctx.events[0]?.persistent).toBe(true);
  expect(ctx.live.has("s-1")).toBe(true);
  const stored1 = (await ctx.flow.host.call("kv.get" as never, {
    namespace: DEFAULT_SCHEDULED_SESSIONS_NAMESPACE,
    key: "morning-digest",
  } as never)) as { entry: { value?: unknown } | null };
  expect(stored1.entry?.value).toBe("s-1");

  // Run 2: looks up s-1 in kv, resumes it, compacts before turn, reuses s-1, leaves it open.
  ctx.events.length = 0;
  const second = resultOf(await ctx.flow.run(script("tick 2", true)));
  expect(second).toEqual({
    session: "s-1",
    mode: "dedicated",
    reused: true,
    answer: "freeform[s-1]: tick 2",
  });
  expect(ctx.events.map((e) => e.kind)).toEqual(["resume", "compact", "turn-send", "turn-wait"]);
  expect(ctx.live.has("s-1")).toBe(true);

  // Externally end s-1 -> Run 3 transparently recreates s-2 and updates kv!
  ctx.live.delete("s-1");
  ctx.ended.add("s-1");
  ctx.events.length = 0;
  const third = resultOf(await ctx.flow.run(script("tick 3", true)));
  expect(third).toEqual({
    session: "s-2",
    mode: "dedicated",
    reused: false,
    answer: "freeform[s-2]: tick 3",
  });
  expect(ctx.events.map((e) => e.kind)).toEqual(["resume", "start", "turn-send", "turn-wait"]);
  expect(ctx.events[1]?.persistent).toBe(true);
  const stored2 = (await ctx.flow.host.call("kv.get" as never, {
    namespace: DEFAULT_SCHEDULED_SESSIONS_NAMESPACE,
    key: "morning-digest",
  } as never)) as { entry: { value?: unknown } | null };
  expect(stored2.entry?.value).toBe("s-2");
}, 45_000);

test("target mode sends into an existing session without starting or closing it", async () => {
  const ctx = await scheduledHost({ initialLive: ["s-existing"] });

  const out = resultOf(
    await ctx.flow.run(`
      import { runScheduledTurn } from "@niwa-labs/flow";
      export default workflow({ output: z.json() }, async () =>
        runScheduledTurn({
          prompt: "Ping existing session",
          session: { mode: "target", sessionId: "s-existing" },
          key: "ping",
        }));
    `),
  );

  expect(out).toEqual({
    session: "s-existing",
    mode: "target",
    reused: true,
    answer: "freeform[s-existing]: Ping existing session",
  });
  expect(ctx.events.map((e) => e.kind)).toEqual(["resume", "turn-send", "turn-wait"]);
  expect(ctx.live.has("s-existing")).toBe(true);
  expect(ctx.ended.has("s-existing")).toBe(false);
}, 30_000);

test("resolveScheduledSession returns a multi-turn ScriptSession that disposes fresh sessions and keeps dedicated/target open", async () => {
  const ctx = await scheduledHost({ initialLive: ["s-target"] });

  const result = resultOf(
    await ctx.flow.run(`
      import { resolveScheduledSession } from "@niwa-labs/flow";
      const StepSchema = z.object({ status: z.enum(["ok", "warn"]), summary: z.string() });
      export default workflow({ output: z.json() }, async () => {
        let freshAnswers: string[] = [];
        {
          await using fresh = await resolveScheduledSession({
            session: { mode: "fresh" },
            harness: "fake",
            key: "f",
          });
          const t1 = await fresh.session.send("step 1");
          const a1 = await t1.wait();
          const a2 = await fresh.session.ask("step 2", { schema: StepSchema });
          freshAnswers = [a1, a2.summary.trim()];
        }

        let dedicatedId = "";
        {
          await using ded = await resolveScheduledSession({
            session: { mode: "dedicated", sessionKey: "worker" },
            harness: "fake",
            key: "d",
          });
          dedicatedId = ded.id;
          const t = await ded.session.send("keep alive");
          await t.wait();
        }

        let targetReused = false;
        {
          await using tgt = await resolveScheduledSession({
            session: { mode: "target", sessionId: "s-target" },
            key: "t",
          });
          targetReused = tgt.reused;
          const t = await tgt.session.send("into target");
          await t.wait();
        }

        return { freshAnswers, dedicatedId, targetReused };
      });
    `),
  );

  expect(result).toEqual({
    freshAnswers: ["freeform[s-1]: step 1", "asked[s-1]: step 2"],
    dedicatedId: "s-2",
    targetReused: true,
  });
  // s-1 (fresh) was closed on await using disposal; s-2 (dedicated) and s-target (target) stayed alive!
  expect(ctx.ended.has("s-1")).toBe(true);
  expect(ctx.live.has("s-2")).toBe(true);
  expect(ctx.ended.has("s-2")).toBe(false);
  expect(ctx.live.has("s-target")).toBe(true);
  expect(ctx.ended.has("s-target")).toBe(false);
}, 45_000);
