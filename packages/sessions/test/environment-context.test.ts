import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { action, actionRef } from "@niwa-labs/core";
import { InputNotSent, InputPossiblySent, harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import type { AskOptions, Prompt, ResumeOptions, SessionControl, SessionId, StartOptions } from "@niwa-labs/harness";
import { plugin } from "@niwa-labs/plugin";
import { sandbox, spawnAgent } from "@niwa-labs/sandbox";
import { createNiwa, tempHome, unconfined } from "@niwa-labs/testing";
import { z } from "zod";

import { SESSIONS_MIGRATIONS } from "../src/db.ts";
import { EnvironmentPhase, launchContext } from "../src/environment.ts";
import type { PreparedContext } from "../src/environment.ts";
import { sessionRef } from "../src/identity.ts";
import { sessions } from "../src/index.ts";
import {
  SESSION_ENVIRONMENT_CONTEXT, SessionBoxManifest, SessionEnvironmentInput, SessionEnvironmentPrepared,
  SessionEnvironmentReady, sessionAsk, sessionResume, sessionSend, sessionStart,
} from "../src/records-entry.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function readContextHashRows(homePath: string, ref?: string) {
  const db = new Database(join(homePath, "journal.db"), { readonly: true });
  try {
    const query = ref === undefined
      ? db.query("SELECT session_ref, section_id, sha256, updated_at FROM session_context_hashes ORDER BY session_ref, section_id").all()
      : db.query("SELECT session_ref, section_id, sha256, updated_at FROM session_context_hashes WHERE session_ref = ? ORDER BY section_id").all(ref);
    return query as Array<{ session_ref: string; section_id: string; sha256: string; updated_at: number }>;
  } finally {
    db.close();
  }
}

const harness = harnessId("environment-fixture");
const native = sessionId(harness, "saved-native-id");
const plainText = (prompt: Prompt) => prompt.sections.map(section => section.text).join("\n");

class Control implements SessionControl {
  contextChannels: NonNullable<SessionControl["contextChannels"]> = {
    turnContext: true, emptyStart: true, systemAppend: { start: true, coldResume: true },
  };
  started: StartOptions[] = [];
  resumed: ResumeOptions[] = [];
  messages: string[] = [];
  questions: Prompt[] = [];
  failure?: "unsent" | "uncertain";
  alive = false;

  async start(options: StartOptions) {
    this.started.push(options);
    await this.open(options);
    await options.named?.(native);
    const first = plainText(options.prompt).trim() === "" ? undefined : { status: "started" as const, turn: 1 };
    return { session: native, first };
  }
  async resume(id: SessionId, options: ResumeOptions = {}) {
    expect(id).toEqual(native);
    this.resumed.push(options);
    if (!this.alive) await this.open(options);
    if (options.prompt !== undefined && this.failure === "uncertain") {
      throw new InputPossiblySent(harness, "resume", "the reply was lost on cold resume");
    }
  }
  private async open(options: ResumeOptions) {
    const child = await spawnAgent({
      harness, program: "/usr/bin/true", args: [], cwd: options.cwd,
      box: options.box, env: options.env,
    });
    if (child.exitCode === null) await new Promise<void>(resolve => child.once("exit", () => resolve()));
    this.alive = true;
  }
  async send(_session: SessionId, message: string) {
    if (this.failure === "unsent") throw new InputNotSent(harness, "send", "input never crossed the wire");
    this.messages.push(message);
    if (this.failure === "uncertain") throw new InputPossiblySent(harness, "send", "the reply was lost");
    return { status: "started" as const, turn: this.messages.length };
  }
  async interrupt() {}
  async ask<T>(session: SessionId, options: AskOptions<T>) {
    this.questions.push(options.prompt);
    return { session, value: options.schema.parse({ answer: "ok" }), at: 0 as never };
  }
  async *life() {
    // The fixture controls process state independently of what its (empty) life stream says.
  }
  async state() { return this.alive ? "idle" as const : "unknown" as const; }
}

type Host = ReturnType<typeof createNiwa>;
async function fixture(use: (host: Host, control: Control, serveAgain: (control: Control) => Promise<Host>, cwd: string) => Promise<void>,
  settings: { unsupported?: boolean; drift?: boolean; coldDrift?: boolean } = {}) {
  const home = await tempHome();
  let host: Host | undefined;
  const control = new Control();
  if (settings.unsupported) control.contextChannels = { turnContext: true, emptyStart: true };
  let providerCalls = 0;
  let launches = 0;
  const hiddenPath = join(home.path, "foreign-profile-secret-name");
  const adapted = unconfined();
  const box = sandbox({ adapter: {
    ...adapted,
    manifest(spec) {
      const manifest = adapted.manifest(spec);
      if (manifest.policy === undefined) return manifest;
      return { ...manifest, policy: {
        ...manifest.policy,
        net: (settings.drift && "NIWA_ID" in spec.env) || (settings.coldDrift && launches > 1)
          ? ["unexpected.example"] : manifest.policy.net,
        write: [...manifest.policy.write, hiddenPath],
        read: { only: [spec.cwd, ...spec.sockets, hiddenPath] },
      } };
    },
  }, closed: [hiddenPath] });
  const serve = async (control: Control) => {
    launches++;
    host = createNiwa({ home: home.path });
    const instance = {
      id: harness, kind: harnessKind("environment-fixture"), machine: machineId("local-test"), home: home.path,
      sides: { control: { start: true, resume: true, send: true, interrupt: true, ask: true, structuredOutput: true, launch: { model: true, effort: [], modes: [] } } },
    };
    host.use(sessions({ harnesses: [{ instance, control }], sandbox: box, environmentContext: { systemProviders: ["context-fixture"] } }),
      plugin("context-fixture", api => {
        api.offer(SESSION_ENVIRONMENT_CONTEXT, {
          id: "later", order: 20,
          sections: () => [{ id: "turn", text: "Second provider", channel: "turnContext" }],
        });
        api.offer(SESSION_ENVIRONMENT_CONTEXT, {
          id: "earlier", order: 10,
          sections: snapshot => {
            providerCalls++;
            expect(JSON.stringify(snapshot)).not.toContain("foreign-profile-secret-name");
            return [
              { id: "policy", channel: "systemAppend", required: true, text: "Host-authorized instruction" },
              { id: "turn", channel: "turnContext", text: "First provider" },
            ];
          },
        });
        api.offer(SESSION_ENVIRONMENT_CONTEXT, {
          id: "optional-failure",
          sections: () => { throw new Error("do not persist this diagnostic secret"); },
        });
      }),
      plugin("other-fixture", api => {
        api.offer(SESSION_ENVIRONMENT_CONTEXT, {
          id: "fallback", sections: () => [{ id: "note", channel: "systemAppend", text: "Explicit ordinary fallback", fallbackToTurn: true }],
        });
      }));
    await host.serve();
    return host;
  };
  try {
    await use(await serve(control), control, serve, home.path);
    if (!settings.unsupported) expect(providerCalls).toBe(1);
  } finally {
    await host?.close();
    await home.cleanup();
  }
}

test("launch snapshot and trusted roles are prepared before input and checked against the spawned policy", async () => {
  await fixture(async (host, control, _serve, cwd) => {
    const started = await host.call(sessionStart, { harness, cwd, prompt: "The actual task", box: { allow: [{ net: "example.com" }] } });
    expect(started.receipt?.status).toBe("started");
    const actual = control.started[0]!;
    expect(actual.systemAppend).toBe("Host-authorized instruction");
    const prompt = plainText(actual.prompt);
    expect(prompt.indexOf("First provider")).toBeLessThan(prompt.indexOf("Second provider"));
    expect(prompt).toContain("Explicit ordinary fallback");
    expect(prompt).toEndWith("The actual task");
    expect(prompt).not.toContain("Host-authorized instruction");
    expect(prompt).not.toContain("NIWA_ID");
    expect(prompt).not.toContain(actual.env!.NIWA_ID!);
    expect(prompt).not.toContain("foreign-profile-secret-name");

    const rows = await host.records.read({ types: [SessionEnvironmentPrepared, SessionBoxManifest, SessionEnvironmentInput] });
    const prepared = SessionEnvironmentPrepared.schema.parse(rows.find(row => row.type === SessionEnvironmentPrepared.name)?.data);
    const manifest = SessionBoxManifest.schema.parse(rows.find(row => row.type === SessionBoxManifest.name)?.data);
    expect(prepared.snapshot).toMatchObject({
      cwd: manifest.cwd,
      temp: actual.env?.TMPDIR,
      isolation: { source: "sandbox-manifest", network: manifest.policy.net, write: { omitted: expect.any(Number) } },
      environmentNames: ["HOME", "PATH", "TMPDIR"],
    });
    expect(prepared.sections).toContainEqual({ id: "context-fixture:optional-failure", state: "skipped", reason: "provider-failed" });
    expect(JSON.stringify(rows)).not.toContain("do not persist this diagnostic secret");
    expect(JSON.stringify(prepared)).not.toContain("Host-authorized instruction");
    await host.call(sessionSend, { session: started.ref, message: "next" });
    expect(control.messages).toEqual(["next"]);
  });
});

test("empty startup and cold restart keep instructions and apply a fresh snapshot only to the first ask", async () => {
  await fixture(async (host, control, serve, cwd) => {
    const started = await host.call(sessionStart, { harness, cwd, prompt: "" });
    const oldTemp = control.started[0]?.env?.TMPDIR;
    expect(started.receipt).toBeUndefined();
    expect(plainText(control.started[0]!.prompt)).toBe("");
    await host.close();

    const fresh = new Control();
    const restarted = await serve(fresh);
    await restarted.call(sessionResume, { session: started.ref });
    expect(fresh.resumed[0]?.systemAppend).toBe("Host-authorized instruction");
    const newTemp = fresh.resumed[0]?.env?.TMPDIR;
    expect(newTemp).toBeTruthy();
    expect(newTemp).not.toBe(oldTemp);

    const input = { session: started.ref, prompt: "Return an answer", schema: z.toJSONSchema(z.object({ answer: z.string() })) };
    expect(await restarted.call(sessionAsk, input)).toEqual({ value: { answer: "ok" } });
    const prompt = plainText(fresh.questions[0]!);
    expect(prompt).toContain(newTemp!);
    expect(prompt).not.toContain(oldTemp!);
    expect(prompt).toEndWith(input.prompt);
    await restarted.call(sessionSend, { session: started.ref, message: "ordinary follow-up" });
    expect(fresh.messages).toEqual(["ordinary follow-up"]);
  });
});

test("cold resume refuses a changed box before calling the adapter", async () => {
  await fixture(async (host, _control, serve, cwd) => {
    const { ref } = await host.call(sessionStart, { harness, cwd, prompt: "" });
    await host.close();
    const fresh = new Control();
    const restarted = await serve(fresh);
    await expect(restarted.call(sessionResume, { session: ref })).rejects.toThrow("policy could not be reproduced");
    expect(fresh.resumed).toEqual([]);
  }, { coldDrift: true });
});

test("an uncertain cold resume is still the current revision after a host restart", async () => {
  await fixture(async (host, _control, serve, cwd) => {
    const { ref } = await host.call(sessionStart, { harness, cwd, prompt: "" });
    await host.close();
    const fresh = new Control();
    fresh.failure = "uncertain";
    const restarted = await serve(fresh);
    await expect(restarted.call(sessionResume, { session: ref, prompt: "one turn" })).rejects.toThrow("reply was lost");
    await restarted.close();
    const final = new Control();
    const again = await serve(final);
    await expect(again.call(sessionResume, { session: ref, prompt: "another turn" })).rejects.toThrow("reconcile");
    expect(final.resumed).toEqual([]);
  });
});

test("confirmed unsent keeps the first context pending and possible delivery prevents repetition", async () => {
  await fixture(async (host, control, serve, cwd) => {
    const started = await host.call(sessionStart, { harness, cwd, prompt: "" });
    const input = { session: started.ref, operation: "first", message: "one first message" };
    control.failure = "unsent";
    await expect(host.call(sessionSend, input)).rejects.toThrow("never crossed");
    control.failure = "uncertain";
    await expect(host.call(sessionSend, input)).rejects.toThrow("reply was lost");
    expect(control.messages).toHaveLength(1);
    expect(control.messages[0]).toContain("Niwa launch environment");
    expect(control.messages[0]).toEndWith(input.message);
    await host.close();
    const fresh = new Control();
    const restarted = await serve(fresh);
    await expect(restarted.call(sessionSend, input)).rejects.toThrow("reply was lost");
    await expect(restarted.call(sessionResume, { session: started.ref })).rejects.toThrow("reconcile");
    expect(fresh.resumed).toEqual([]);
    expect(fresh.messages).toEqual([]);
  });
});

test("required system sections refuse before launch when the adapter has no system channel", async () => {
  await fixture(async (host, control, _serve, cwd) => {
    await expect(host.call(sessionStart, { harness, cwd, prompt: "task" })).rejects.toThrow("required context unavailable");
    expect(control.started).toEqual([]);
    const rows = await host.records.read({ types: [SessionEnvironmentPrepared, SessionEnvironmentInput] });
    expect(rows).toHaveLength(1);
    expect(SessionEnvironmentPrepared.schema.parse(rows[0]?.data).sections).toContainEqual({
      id: "context-fixture:earlier:policy", channel: "systemAppend", state: "refused", reason: "channel-unavailable",
    });
  }, { unsupported: true });
});

test("a changed policy is refused at the funnel before any boxed process starts", async () => {
  await fixture(async (host, control, _serve, cwd) => {
    await expect(host.call(sessionStart, { harness, cwd, prompt: "task" })).rejects.toThrow("policy changed");
    expect(control.alive).toBe(false);
    expect(await host.records.read({ types: [SessionBoxManifest] })).toEqual([]);
  }, { drift: true });
});

test("cold resume skips unchanged accepted provider sections while preserving systemAppend and sending fresh environment", async () => {
  const home = await tempHome();
  let host: Host | undefined;
  let providerCalls = 0;
  const serve = async (control: Control) => {
    host = createNiwa({ home: home.path });
    const instance = {
      id: harness, kind: harnessKind("environment-fixture"), machine: machineId("local-test"), home: home.path,
      sides: { control: { start: true, resume: true, send: true, interrupt: true, ask: true, structuredOutput: true, launch: { model: true, effort: [], modes: [] } } },
    };
    host.use(
      sessions({ harnesses: [{ instance, control }], sandbox: sandbox({ adapter: unconfined() }), environmentContext: { systemProviders: ["context-fixture"] } }),
      plugin("context-fixture", api => {
        api.offer(SESSION_ENVIRONMENT_CONTEXT, {
          id: "earlier", order: 10,
          sections: () => {
            providerCalls++;
            return [
              { id: "policy", channel: "systemAppend", tier: "constant", required: true, text: "Host-authorized instruction" },
              { id: "turn", channel: "turnContext", tier: "volatile", text: "First provider" },
            ];
          },
        });
        api.offer(SESSION_ENVIRONMENT_CONTEXT, {
          id: "later", order: 20,
          sections: () => [{ id: "turn", channel: "turnContext", tier: "stable", text: "Second provider" }],
        });
      }),
    );
    await host.serve();
    return host;
  };
  try {
    const first = new Control();
    const initial = await serve(first);
    const started = await initial.call(sessionStart, { harness, cwd: home.path, prompt: "turn one" });
    const startPrompt = plainText(first.started[0]!.prompt);
    expect(startPrompt).toContain("First provider");
    expect(startPrompt).toContain("Second provider");
    expect(startPrompt).toContain("Niwa launch environment");
    expect(first.started[0]!.systemAppend).toBe("Host-authorized instruction");

    const initialHashes = readContextHashRows(home.path, started.ref);
    expect(initialHashes.map(row => row.section_id)).toEqual([
      "context-fixture:earlier:turn",
      "context-fixture:later:turn",
      "niwa.environment",
    ]);
    expect(initialHashes.find(row => row.section_id === "context-fixture:earlier:turn")?.sha256).toBe(sha256("First provider"));
    expect(initialHashes.find(row => row.section_id === "context-fixture:later:turn")?.sha256).toBe(sha256("Second provider"));
    // Database stores only SHA-256 digests, never raw section text.
    expect(JSON.stringify(initialHashes)).not.toContain("First provider");
    expect(JSON.stringify(initialHashes)).not.toContain("Second provider");
    expect(JSON.stringify(initialHashes)).not.toContain("Host-authorized instruction");
    const envHashBefore = initialHashes.find(row => row.section_id === "niwa.environment")!.sha256;

    // Warm follow-up turn does not re-inject anything.
    await initial.call(sessionSend, { session: started.ref, message: "warm follow-up" });
    expect(first.messages).toEqual(["warm follow-up"]);
    await initial.close();

    // Restart and cold resume with a real prompt: provider sections stay skipped,
    // frozen recipe is reused, systemAppend is preserved, and only changed niwa.environment emits.
    const second = new Control();
    const restarted = await serve(second);
    await restarted.call(sessionResume, { session: started.ref, prompt: "turn two after restart" });
    expect(providerCalls).toBe(1);
    expect(second.resumed[0]?.systemAppend).toBe("Host-authorized instruction");
    const resumedPrompt = plainText(second.resumed[0]!.prompt!);
    expect(resumedPrompt).not.toContain("First provider");
    expect(resumedPrompt).not.toContain("Second provider");
    expect(resumedPrompt).toContain("Niwa launch environment");
    expect(resumedPrompt).toContain(second.resumed[0]!.env!.TMPDIR!);
    expect(resumedPrompt).toEndWith("turn two after restart");

    const preparedRows = await restarted.records.read({ types: [SessionEnvironmentPrepared] });
    const latestPrepared = SessionEnvironmentPrepared.schema.parse(preparedRows.at(-1)!.data);
    expect(latestPrepared.sections).toContainEqual({ id: "context-fixture:earlier:turn", channel: "turnContext", state: "skipped", reason: "unchanged" });
    expect(latestPrepared.sections).toContainEqual({ id: "context-fixture:later:turn", channel: "turnContext", state: "skipped", reason: "unchanged" });
    expect(latestPrepared.sections).toContainEqual({ id: "niwa.environment", channel: "turnContext", state: "pending-input" });

    const afterHashes = readContextHashRows(home.path, started.ref);
    expect(afterHashes.find(row => row.section_id === "context-fixture:earlier:turn")?.sha256).toBe(sha256("First provider"));
    expect(afterHashes.find(row => row.section_id === "niwa.environment")!.sha256).not.toBe(envHashBefore);

    await restarted.call(sessionSend, { session: started.ref, message: "post-resume follow-up" });
    expect(second.messages).toEqual(["post-resume follow-up"]);
  } finally {
    await host?.close();
    await home.cleanup();
  }
});

test("cold resume rejected send keeps old environment hash pending until retry succeeds", async () => {
  const home = await tempHome();
  let host: Host | undefined;
  const serve = async (control: Control) => {
    host = createNiwa({ home: home.path });
    const instance = {
      id: harness, kind: harnessKind("environment-fixture"), machine: machineId("local-test"), home: home.path,
      sides: { control: { start: true, resume: true, send: true, interrupt: true, ask: true, structuredOutput: true, launch: { model: true, effort: [], modes: [] } } },
    };
    host.use(
      sessions({ harnesses: [{ instance, control }], sandbox: sandbox({ adapter: unconfined() }), environmentContext: {} }),
      plugin("retry-fixture", api => {
        api.offer(SESSION_ENVIRONMENT_CONTEXT, {
          id: "state",
          sections: () => [{ id: "note", channel: "turnContext", tier: "volatile", text: "Stable note" }],
        });
      }),
    );
    await host.serve();
    return host;
  };
  try {
    const first = new Control();
    const initial = await serve(first);
    const started = await initial.call(sessionStart, { harness, cwd: home.path, prompt: "first" });
    const initialEnvHash = readContextHashRows(home.path, started.ref).find(row => row.section_id === "niwa.environment")!.sha256;
    await initial.close();

    // Cold resume without prompt prepares revision with fresh niwa.environment only.
    const second = new Control();
    const restarted = await serve(second);
    await restarted.call(sessionResume, { session: started.ref });
    expect(readContextHashRows(home.path, started.ref).find(row => row.section_id === "niwa.environment")!.sha256).toBe(initialEnvHash);

    // Rejected send (unsent) must not commit the new environment hash.
    second.failure = "unsent";
    await expect(restarted.call(sessionSend, { session: started.ref, message: "attempt 1" })).rejects.toThrow("never crossed");
    expect(readContextHashRows(home.path, started.ref).find(row => row.section_id === "niwa.environment")!.sha256).toBe(initialEnvHash);

    // Retry succeeds: injects fresh niwa.environment (not the already-accepted note) and persists the new hash.
    second.failure = undefined;
    await restarted.call(sessionSend, { session: started.ref, message: "attempt 2" });
    expect(second.messages).toHaveLength(1);
    expect(second.messages[0]).toContain("Niwa launch environment");
    expect(second.messages[0]).not.toContain("Stable note");
    expect(second.messages[0]).toEndWith("attempt 2");

    const updatedEnvHash = readContextHashRows(home.path, started.ref).find(row => row.section_id === "niwa.environment")!.sha256;
    expect(updatedEnvHash).not.toBe(initialEnvHash);

    // Follow-up send injects nothing.
    await restarted.call(sessionSend, { session: started.ref, message: "attempt 3" });
    expect(second.messages[1]).toBe("attempt 3");
  } finally {
    await host?.close();
    await home.cleanup();
  }
});

test("diff-gating, rejected sends, revert, restart persistence, session isolation, and phases work with real db and journal", async () => {
  const home = await tempHome();
  let mutableText = "alpha";
  let fixedText = "fixed-note";
  let providerCalls = 0;
  const observedPhases: Array<{ snapshotPhase: string | undefined; optionPhase: string | undefined }> = [];
  const preparedPlans = new Map<string, PreparedContext>();
  const refA = sessionRef(sessionId(harness, "session-a"));
  const refB = sessionRef(sessionId(harness, "session-b"));

  const control: SessionControl = {
    contextChannels: { turnContext: true, emptyStart: true, systemAppend: { start: true, coldResume: true } },
    async start() { throw new Error("unused"); },
    async resume() {},
    async send() { return { status: "started", turn: 1 }; },
    async interrupt() {},
    async ask() { throw new Error("unused"); },
    async *life() {},
    async state() { return "idle"; },
  };

  const prepareAction = actionRef("ctx-harness.prepare", {
    description: "Prepare launch context for testing",
    input: z.object({
      op: z.string(),
      mark: z.string(),
      session: z.string().optional(),
      stage: z.enum(["start", "coldResume"]).default("start"),
      phase: EnvironmentPhase.optional(),
      previousRevision: z.string().optional(),
    }),
    output: z.object({
      revision: z.string(),
      systemAppend: z.string().optional(),
      turn: z.string().optional(),
      sections: z.array(z.any()),
      recipeRef: z.string().optional(),
    }),
  });
  const dispatchAction = actionRef("ctx-harness.dispatch", {
    description: "Dispatch launch context for testing",
    input: z.object({
      op: z.string(),
      revision: z.string(),
      session: z.string(),
      outcome: z.enum(["accept", "reject-unsent", "reject-uncertain", "not-accepted"]),
      bindBefore: z.boolean().default(true),
    }),
    output: z.object({ delivered: z.string().optional() }),
  });

  const makeHost = async () => {
    const host = createNiwa({ home: home.path });
    host.use(
      plugin("phase-provider", api => {
        api.offer(SESSION_ENVIRONMENT_CONTEXT, {
          id: "core",
          sections: (snapshot, options) => {
            providerCalls++;
            observedPhases.push({ snapshotPhase: snapshot.phase, optionPhase: options?.phase });
            return [
              { id: "const-sys", channel: "systemAppend", tier: "constant", phases: ["full"], text: "Constant system rule" },
              { id: "stable-sys", channel: "systemAppend", tier: "stable", text: "Stable system rule" },
              { id: "fixed-turn", channel: "turnContext", tier: "stable", text: fixedText },
              { id: "mutable-turn", channel: "turnContext", tier: "volatile", text: mutableText },
              { id: "full-only", channel: "turnContext", tier: "volatile", phases: ["full"], text: "Full only note" },
              { id: "exit-only", channel: "turnContext", tier: "volatile", phases: ["exit"], text: "Exit summary note" },
            ];
          },
        });
      }),
      plugin("sessions", api => {
        api.declare(SessionEnvironmentPrepared, SessionEnvironmentReady, SessionEnvironmentInput, SessionBoxManifest);
        api.db.migrate(SESSIONS_MIGRATIONS);
        const lc = launchContext(api, { systemProviders: ["phase-provider"] });
        api.action(action(prepareAction, {
          recovery: "repeat",
          effect: "record",
          run: async (input, ctx) => {
            const prevRow = input.previousRevision === undefined
              ? undefined
              : api.journal?.()?.find({ type: SessionEnvironmentPrepared.name, field: "revision", equals: input.previousRevision }).at(-1);
            const previous = prevRow === undefined ? undefined : SessionEnvironmentPrepared.schema.parse(prevRow.data);
            const plan = await lc.prepare({ ...ctx, operationId: input.op }, {
              mark: input.mark,
              harness,
              control,
              stage: input.stage,
              cwd: home.path,
              disabled: [],
              ...(input.session === undefined ? {} : { session: input.session as typeof refA }),
              ...(input.phase === undefined ? {} : { phase: input.phase }),
              ...(previous === undefined ? {} : { previous }),
            });
            if (plan === undefined) throw new Error("expected prepared plan");
            preparedPlans.set(plan.revision, plan);
            const preparedRow = api.journal?.()?.find({ type: SessionEnvironmentPrepared.name, field: "revision", equals: plan.revision }).at(-1);
            const parsed = SessionEnvironmentPrepared.schema.parse(preparedRow!.data);
            return {
              revision: plan.revision,
              systemAppend: plan.systemAppend,
              turn: plan.turn,
              sections: parsed.sections,
              recipeRef: parsed.recipe?.digest,
            };
          },
        }));
        api.action(action(dispatchAction, {
          recovery: "repeat",
          effect: "record",
          run: async (input, ctx) => {
            const target = input.session as typeof refA;
            const plan = preparedPlans.get(input.revision);
            if (input.bindBefore) {
              await lc.ready(ctx, target, plan ?? { revision: input.revision });
            }
            let delivered: string | undefined;
            if (input.outcome === "reject-unsent") {
              await expect(lc.input(ctx, target, input.op, true, async text => {
                delivered = text;
                throw new InputNotSent(harness, "send", "not sent");
              })).rejects.toThrow("not sent");
              return { delivered };
            }
            if (input.outcome === "reject-uncertain") {
              await expect(lc.input(ctx, target, input.op, true, async text => {
                delivered = text;
                throw new InputPossiblySent(harness, "send", "possibly sent");
              })).rejects.toThrow("possibly sent");
              return { delivered };
            }
            if (input.outcome === "not-accepted") {
              await lc.first(ctx, plan, input.op, true, async text => {
                delivered = text;
                return { ok: false };
              }, result => result.ok, target);
              return { delivered };
            }
            await lc.first(ctx, plan, input.op, true, async text => {
              delivered = text;
              return { ok: true };
            }, result => result.ok, target);
            if (!input.bindBefore) {
              await lc.ready(ctx, target, plan ?? { revision: input.revision });
            }
            return { delivered };
          },
        }));
      }),
    );
    await host.serve();
    return host;
  };

  let host = await makeHost();
  try {
    // 1. Session A starts in full phase and accepts alpha.
    const a1 = await host.call(prepareAction, { op: "rev-a1", mark: "m-a1", session: refA, phase: "full" });
    expect(a1.systemAppend).toBe("Constant system rule\n\nStable system rule");
    expect(a1.turn).toContain("fixed-note");
    expect(a1.turn).toContain("alpha");
    expect(a1.turn).toContain("Full only note");
    expect(a1.turn).not.toContain("Exit summary note");
    expect(a1.sections).toContainEqual({ id: "phase-provider:core:exit-only", channel: "turnContext", state: "skipped", reason: "phase-excluded" });
    expect(observedPhases.at(-1)).toEqual({ snapshotPhase: "full", optionPhase: "full" });

    // Before acceptance, DB has zero hashes for session A.
    expect(readContextHashRows(home.path, refA)).toEqual([]);

    // Accept on session A without pre-binding ready() (mirrors session.start order).
    await host.call(dispatchAction, { op: "send-a1", revision: "rev-a1", session: refA, outcome: "accept", bindBefore: false });
    expect(readContextHashRows(home.path, refA).find(r => r.section_id === "phase-provider:core:mutable-turn")?.sha256).toBe(sha256("alpha"));

    // 2. Restart host: persisted hashes survive and unchanged sections are suppressed.
    await host.close();
    preparedPlans.clear();
    host = await makeHost();

    const a2 = await host.call(prepareAction, { op: "rev-a2", mark: "m-a2", session: refA, phase: "sparse" });
    expect(a2.systemAppend).toBe("Constant system rule\n\nStable system rule");
    // sparse excludes stable turnContext, full-only, exit-only, niwa.environment; mutable alpha is unchanged.
    expect(a2.turn).toBeUndefined();
    expect(a2.sections).toContainEqual({ id: "phase-provider:core:mutable-turn", channel: "turnContext", state: "skipped", reason: "unchanged" });
    expect(a2.sections).toContainEqual({ id: "phase-provider:core:fixed-turn", channel: "turnContext", state: "skipped", reason: "phase-excluded" });
    expect(a2.sections).toContainEqual({ id: "phase-provider:core:full-only", channel: "turnContext", state: "skipped", reason: "phase-excluded" });
    expect(a2.sections).toContainEqual({ id: "phase-provider:core:exit-only", channel: "turnContext", state: "skipped", reason: "phase-excluded" });
    expect(a2.sections).toContainEqual({ id: "niwa.environment", channel: "turnContext", state: "skipped", reason: "phase-excluded" });
    expect(observedPhases.at(-1)).toEqual({ snapshotPhase: "sparse", optionPhase: "sparse" });

    // 3. Session B is completely isolated from session A: receives identical alpha/fixed-note.
    const b1 = await host.call(prepareAction, { op: "rev-b1", mark: "m-b1", session: refB, phase: "sparse" });
    expect(b1.turn).toBe("alpha");
    expect(b1.systemAppend).toBe("Constant system rule\n\nStable system rule");

    // Rejected send (unsent) on session B leaves session B hashes empty; retry still delivers alpha.
    await host.call(dispatchAction, { op: "send-b1-fail", revision: "rev-b1", session: refB, outcome: "reject-unsent" });
    expect(readContextHashRows(home.path, refB)).toEqual([]);
    const b1Retry = await host.call(dispatchAction, { op: "send-b1-ok", revision: "rev-b1", session: refB, outcome: "accept" });
    expect(b1Retry.delivered).toBe("alpha");
    expect(readContextHashRows(home.path, refB).map(r => r.section_id)).toEqual(["phase-provider:core:mutable-turn"]);

    // 4. Mutable text changes alpha -> beta on session A: only beta emits.
    mutableText = "beta";
    const a3 = await host.call(prepareAction, { op: "rev-a3", mark: "m-a3", session: refA, phase: "sparse" });
    expect(a3.turn).toBe("beta");
    expect(a3.systemAppend).toBe("Constant system rule\n\nStable system rule");

    // Rejected (not-accepted) does NOT update persisted hash from alpha to beta.
    await host.call(dispatchAction, { op: "send-a3-no", revision: "rev-a3", session: refA, outcome: "not-accepted" });
    expect(readContextHashRows(home.path, refA).find(r => r.section_id === "phase-provider:core:mutable-turn")?.sha256).toBe(sha256("alpha"));

    // Uncertain delivery also does NOT advance persisted hash.
    const a3u = await host.call(prepareAction, { op: "rev-a3u", mark: "m-a3u", session: refA, phase: "sparse" });
    expect(a3u.turn).toBe("beta");
    await host.call(dispatchAction, { op: "send-a3u-uncertain", revision: "rev-a3u", session: refA, outcome: "reject-uncertain" });
    expect(readContextHashRows(home.path, refA).find(r => r.section_id === "phase-provider:core:mutable-turn")?.sha256).toBe(sha256("alpha"));

    // Accepted beta updates session A only; session B still has alpha.
    const a3ok = await host.call(prepareAction, { op: "rev-a3-ok", mark: "m-a3-ok", session: refA, phase: "sparse" });
    expect(a3ok.turn).toBe("beta");
    await host.call(dispatchAction, { op: "send-a3-ok", revision: "rev-a3-ok", session: refA, outcome: "accept" });
    expect(readContextHashRows(home.path, refA).find(r => r.section_id === "phase-provider:core:mutable-turn")?.sha256).toBe(sha256("beta"));
    expect(readContextHashRows(home.path, refB).find(r => r.section_id === "phase-provider:core:mutable-turn")?.sha256).toBe(sha256("alpha"));

    // Unchanged beta emits nothing.
    const a4 = await host.call(prepareAction, { op: "rev-a4", mark: "m-a4", session: refA, phase: "sparse" });
    expect(a4.turn).toBeUndefined();

    // Reverting back to alpha emits alpha again because last accepted was beta.
    mutableText = "alpha";
    const a5 = await host.call(prepareAction, { op: "rev-a5", mark: "m-a5", session: refA, phase: "sparse" });
    expect(a5.turn).toBe("alpha");

    // 5. Cold resume preserves frozen recipe and constant systemAppend across exit -> full phases without calling providers.
    const callsBeforeCold = providerCalls;
    const coldExit = await host.call(prepareAction, {
      op: "rev-a-exit", mark: "m-a-exit", session: refA, stage: "coldResume", phase: "exit", previousRevision: "rev-a1",
    });
    expect(providerCalls).toBe(callsBeforeCold);
    expect(coldExit.systemAppend).toBe("Constant system rule\n\nStable system rule");
    expect(coldExit.turn).toBe("Exit summary note");
    expect(coldExit.recipeRef).toBe(a1.recipeRef);

    // Cold resuming back to full from the exit revision still has the full frozen recipe!
    fixedText = "mutated-after-freeze";
    mutableText = "gamma";
    const coldFull = await host.call(prepareAction, {
      op: "rev-a-full-again", mark: "m-a-full-again", session: refA, stage: "coldResume", phase: "full", previousRevision: "rev-a-exit",
    });
    expect(providerCalls).toBe(callsBeforeCold);
    expect(coldFull.recipeRef).toBe(a1.recipeRef);
    expect(coldFull.systemAppend).toBe("Constant system rule\n\nStable system rule");
    // In frozen recipe, fixed-note is unchanged (skipped), mutable alpha differs from accepted beta (emitted),
    // mutated-after-freeze/gamma are NOT pulled because recipe is frozen.
    expect(coldFull.turn).toContain("alpha");
    expect(coldFull.turn).not.toContain("fixed-note");
    expect(coldFull.turn).not.toContain("mutated-after-freeze");
    expect(coldFull.turn).not.toContain("gamma");
    expect(coldFull.turn).not.toContain("Exit summary note");
    expect(coldFull.sections).toContainEqual({ id: "phase-provider:core:fixed-turn", channel: "turnContext", state: "skipped", reason: "unchanged" });
    expect(coldFull.sections).toContainEqual({ id: "phase-provider:core:full-only", channel: "turnContext", state: "skipped", reason: "unchanged" });
    expect(coldFull.sections).toContainEqual({ id: "phase-provider:core:exit-only", channel: "turnContext", state: "skipped", reason: "phase-excluded" });
  } finally {
    await host.close();
    await home.cleanup();
  }
});

test("real sessions isolate persisted context hashes across distinct sessions", async () => {
  const home = await tempHome();
  const control = new Control();
  let nextNative = 0;
  control.start = async function (options: StartOptions) {
    nextNative++;
    const sid = sessionId(harness, `iso-native-${nextNative}`);
    this.started.push(options);
    await options.named?.(sid);
    this.alive = true;
    return { session: sid, first: { status: "started" as const, turn: 1 } };
  };
  control.resume = async function (_id: SessionId, options: ResumeOptions = {}) {
    this.resumed.push(options);
    this.alive = true;
  };
  const host = createNiwa({ home: home.path });
  const instance = {
    id: harness, kind: harnessKind("environment-fixture"), machine: machineId("local-test"), home: home.path,
    sides: { control: { start: true, resume: true, send: true, interrupt: true, ask: true, structuredOutput: true, launch: { model: true, effort: [], modes: [] } } },
  };
  host.use(
    sessions({ harnesses: [{ instance, control }], sandbox: sandbox({ adapter: unconfined() }), environmentContext: { systemProviders: ["iso-fixture"] } }),
    plugin("iso-fixture", api => {
      api.offer(SESSION_ENVIRONMENT_CONTEXT, {
        id: "shared",
        sections: () => [
          { id: "sys", channel: "systemAppend", tier: "constant", text: "Shared constant system" },
          { id: "note", channel: "turnContext", tier: "volatile", text: "Shared volatile note" },
        ],
      });
    }),
  );
  try {
    await host.serve();
    const s1 = await host.call(sessionStart, { harness, cwd: home.path, prompt: "task one" });
    const s2 = await host.call(sessionStart, { harness, cwd: home.path, prompt: "task two" });
    expect(s1.ref).not.toBe(s2.ref);
    expect(plainText(control.started[0]!.prompt)).toContain("Shared volatile note");
    expect(plainText(control.started[1]!.prompt)).toContain("Shared volatile note");
    expect(control.started[0]!.systemAppend).toBe("Shared constant system");
    expect(control.started[1]!.systemAppend).toBe("Shared constant system");

    const rows1 = readContextHashRows(home.path, s1.ref);
    const rows2 = readContextHashRows(home.path, s2.ref);
    expect(rows1.find(r => r.section_id === "iso-fixture:shared:note")?.sha256).toBe(sha256("Shared volatile note"));
    expect(rows2.find(r => r.section_id === "iso-fixture:shared:note")?.sha256).toBe(sha256("Shared volatile note"));
    expect(rows1.find(r => r.section_id === "niwa.environment")?.sha256).not.toBe(
      rows2.find(r => r.section_id === "niwa.environment")?.sha256,
    );
  } finally {
    await host.close();
    await home.cleanup();
  }
});

test("hash persistence failure rolls back accepted transition atomically on send, start, and ready", async () => {
  // 1. session.send fault injection: journal must NOT commit accepted without hash rows.
  {
    const home = await tempHome();
    let host: Host | undefined;
    const serve = async (control: Control) => {
      host = createNiwa({ home: home.path });
      const instance = {
        id: harness, kind: harnessKind("environment-fixture"), machine: machineId("local-test"), home: home.path,
        sides: { control: { start: true, resume: true, send: true, interrupt: true, ask: true, structuredOutput: true, launch: { model: true, effort: [], modes: [] } } },
      };
      host.use(
        sessions({ harnesses: [{ instance, control }], sandbox: sandbox({ adapter: unconfined() }), environmentContext: {} }),
        plugin("atomic-send-fixture", api => {
          api.offer(SESSION_ENVIRONMENT_CONTEXT, {
            id: "state",
            sections: () => [{ id: "note", channel: "turnContext", tier: "volatile", text: "Atomic note" }],
          });
        }),
      );
      await host.serve();
      return host;
    };
    try {
      const first = new Control();
      const initial = await serve(first);
      const started = await initial.call(sessionStart, { harness, cwd: home.path, prompt: "" });

      // Inject a SQLite trigger that aborts any insert into session_context_hashes.
      const faultDb = new Database(join(home.path, "journal.db"));
      faultDb.exec(`
        CREATE TRIGGER fail_context_hash_insert
        BEFORE INSERT ON session_context_hashes
        BEGIN
          SELECT RAISE(ABORT, 'injected context hash fault');
        END;
      `);
      faultDb.close();

      await expect(initial.call(sessionSend, { session: started.ref, message: "first real turn" }))
        .rejects.toThrow("injected context hash fault");
      // The harness accepted the send, so the fault happened strictly at hash commit time.
      expect(first.messages).toHaveLength(1);
      expect(readContextHashRows(home.path, started.ref)).toEqual([]);

      const inputRows = await initial.records.read({ types: [SessionEnvironmentInput] });
      const states = inputRows.map(row => SessionEnvironmentInput.schema.parse(row.data).state);
      expect(states).toContain("dispatching");
      expect(states).not.toContain("accepted");

      // After removing the trigger and restarting, cold resume must see the uncommitted
      // transition and require reconciliation instead of silently re-sending unchanged context.
      const cleanDb = new Database(join(home.path, "journal.db"));
      cleanDb.exec("DROP TRIGGER fail_context_hash_insert;");
      cleanDb.close();
      await initial.close();

      const second = new Control();
      const restarted = await serve(second);
      await expect(restarted.call(sessionResume, { session: started.ref, prompt: "after restart" }))
        .rejects.toThrow("reconcile");
      expect(second.resumed).toEqual([]);
    } finally {
      await host?.close();
      await home.cleanup();
    }
  }

  // 2. session.start fault injection: accepted and session_context_hashes roll back together.
  {
    const home = await tempHome();
    const control = new Control();
    const host = createNiwa({ home: home.path });
    const instance = {
      id: harness, kind: harnessKind("environment-fixture"), machine: machineId("local-test"), home: home.path,
      sides: { control: { start: true, resume: true, send: true, interrupt: true, ask: true, structuredOutput: true, launch: { model: true, effort: [], modes: [] } } },
    };
    host.use(
      sessions({ harnesses: [{ instance, control }], sandbox: sandbox({ adapter: unconfined() }), environmentContext: {} }),
      plugin("atomic-start-fixture", api => {
        api.offer(SESSION_ENVIRONMENT_CONTEXT, {
          id: "state",
          sections: () => [{ id: "note", channel: "turnContext", tier: "volatile", text: "Atomic start note" }],
        });
      }),
    );
    try {
      await host.serve();
      const faultDb = new Database(join(home.path, "journal.db"));
      faultDb.exec(`
        CREATE TRIGGER fail_start_hash_insert
        BEFORE INSERT ON session_context_hashes
        BEGIN
          SELECT RAISE(ABORT, 'injected start hash fault');
        END;
      `);
      faultDb.close();

      await expect(host.call(sessionStart, { harness, cwd: home.path, prompt: "start turn" }))
        .rejects.toThrow("injected start hash fault");
      expect(readContextHashRows(home.path)).toEqual([]);
      const inputRows = await host.records.read({ types: [SessionEnvironmentInput] });
      expect(inputRows.map(row => SessionEnvironmentInput.schema.parse(row.data).state)).not.toContain("accepted");
      const readyRows = await host.records.read({ types: [SessionEnvironmentReady] });
      expect(readyRows).toEqual([]);
    } finally {
      await host.close();
      await home.cleanup();
    }
  }

  // 3. ready() fault injection: SessionEnvironmentReady and hash upsert roll back together.
  {
    const home = await tempHome();
    const refA = sessionRef(sessionId(harness, "ready-fault-session"));
    const preparedPlans = new Map<string, PreparedContext>();
    const control: SessionControl = {
      contextChannels: { turnContext: true, emptyStart: true, systemAppend: { start: true, coldResume: true } },
      async start() { throw new Error("unused"); },
      async resume() {},
      async send() { return { status: "started", turn: 1 }; },
      async interrupt() {},
      async ask() { throw new Error("unused"); },
      async *life() {},
      async state() { return "idle"; },
    };
    const prepAction = actionRef("ready-fault.prepare", {
      description: "Prepare context for ready fault test",
      input: z.object({ op: z.string() }),
      output: z.object({ revision: z.string() }),
    });
    const acceptAction = actionRef("ready-fault.accept", {
      description: "Accept prepared context without session id",
      input: z.object({ op: z.string(), revision: z.string() }),
      output: z.object({ ok: z.boolean() }),
    });
    const bindAction = actionRef("ready-fault.bind", {
      description: "Bind accepted revision to session",
      input: z.object({ revision: z.string() }),
      output: z.object({ ok: z.boolean() }),
    });
    const host = createNiwa({ home: home.path });
    host.use(
      plugin("ready-fault-provider", api => {
        api.offer(SESSION_ENVIRONMENT_CONTEXT, {
          id: "state",
          sections: () => [{ id: "note", channel: "turnContext", tier: "volatile", text: "Ready fault note" }],
        });
      }),
      plugin("sessions", api => {
        api.declare(SessionEnvironmentPrepared, SessionEnvironmentReady, SessionEnvironmentInput, SessionBoxManifest);
        api.db.migrate(SESSIONS_MIGRATIONS);
        const lc = launchContext(api, {});
        api.action(action(prepAction, {
          recovery: "repeat",
          effect: "record",
          run: async (input, ctx) => {
            const plan = await lc.prepare({ ...ctx, operationId: input.op }, {
              mark: `mark-${input.op}`, harness, control, stage: "start", cwd: home.path, disabled: [],
            });
            preparedPlans.set(plan!.revision, plan!);
            return { revision: plan!.revision };
          },
        }));
        api.action(action(acceptAction, {
          recovery: "repeat",
          effect: "record",
          run: async (input, ctx) => {
            const plan = preparedPlans.get(input.revision);
            await lc.first(ctx, plan, input.op, true, async () => ({ ok: true }), r => r.ok);
            return { ok: true };
          },
        }));
        api.action(action(bindAction, {
          recovery: "repeat",
          effect: "record",
          run: async (input, ctx) => {
            await lc.ready(ctx, refA, preparedPlans.get(input.revision));
            return { ok: true };
          },
        }));
      }),
    );
    try {
      await host.serve();
      await host.call(prepAction, { op: "rf-rev-1" });
      await host.call(acceptAction, { op: "rf-acc-1", revision: "rf-rev-1" });
      expect(readContextHashRows(home.path, refA)).toEqual([]);

      const faultDb = new Database(join(home.path, "journal.db"));
      faultDb.exec(`
        CREATE TRIGGER fail_ready_hash_insert
        BEFORE INSERT ON session_context_hashes
        BEGIN
          SELECT RAISE(ABORT, 'injected ready hash fault');
        END;
      `);
      faultDb.close();

      await expect(host.call(bindAction, { revision: "rf-rev-1" })).rejects.toThrow("injected ready hash fault");
      expect(readContextHashRows(home.path, refA)).toEqual([]);
      expect(await host.records.read({ types: [SessionEnvironmentReady] })).toEqual([]);

      // After clearing the fault, retrying ready() commits both ready and hashes atomically.
      const cleanDb = new Database(join(home.path, "journal.db"));
      cleanDb.exec("DROP TRIGGER fail_ready_hash_insert;");
      cleanDb.close();

      await host.call(bindAction, { revision: "rf-rev-1" });
      expect(await host.records.read({ types: [SessionEnvironmentReady] })).toHaveLength(1);
      expect(readContextHashRows(home.path, refA).find(r => r.section_id === "ready-fault-provider:state:note")?.sha256)
        .toBe(sha256("Ready fault note"));
    } finally {
      await host.close();
      await home.cleanup();
    }
  }
});
