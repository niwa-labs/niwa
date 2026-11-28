import { expect, test } from "bun:test";
import { join } from "node:path";

import { InputNotSent, InputPossiblySent, harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import type { AskOptions, Prompt, ResumeOptions, SessionControl, SessionId, StartOptions } from "@niwa-labs/harness";
import { plugin } from "@niwa-labs/plugin";
import { sandbox, spawnAgent } from "@niwa-labs/sandbox";
import { createNiwa, tempHome, unconfined } from "@niwa-labs/testing";
import { z } from "zod";

import { sessions } from "../src/index.ts";
import {
  SESSION_ENVIRONMENT_CONTEXT, SessionBoxManifest, SessionEnvironmentInput, SessionEnvironmentPrepared,
  sessionAsk, sessionResume, sessionSend, sessionStart,
} from "../src/records-entry.ts";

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
