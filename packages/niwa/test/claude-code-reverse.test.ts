/**
 * Reverse requests of Claude Code through the Claude Agent SDK.
 *
 * A scripted `SdkQuery` invokes `options.canUseTool(...)` for tool permissions and
 * `AskUserQuestion` calls, emits `system/init` and `result`, and wires `AbortController` signals
 * for tool cancellation and turn interrupts. Some tests hand the control side a handler and look
 * at what it is given and how its answer is returned; the others run the whole way, through the
 * sessions module and the requests module, to the one who started the session. The live tests at
 * the end run the real Claude Code.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import type { Options as SdkOptions, PermissionResult, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import { createNiwa } from "@niwa-labs/host";
import { OptionIdSchema, owner } from "@niwa-labs/core";
import type { ActionName, Answer, StoredRecord } from "@niwa-labs/core";
import type { Host } from "@niwa-labs/host";
import { harnessId, harnessKind, machineId, promptFromText, sessionId } from "@niwa-labs/harness";
import type { Harness, ReverseHandler, ReverseRequest, SessionControl, SessionId } from "@niwa-labs/harness";
import { CLAUDE_CODE_LAUNCH, claudeCodeControl } from "@niwa-labs/harness-claude";
import type { ClaudeCodeSessionControl, SdkQuery } from "@niwa-labs/harness-claude";
import { requests } from "@niwa-labs/requests";
import { sessions } from "@niwa-labs/sessions";
import { eventually, tempDir, tempHome, live } from "@niwa-labs/testing";

let dir = "";
let control: ClaudeCodeSessionControl | undefined;
const closers: Array<() => Promise<void>> = [];

beforeEach(async () => {
  dir = await tempDir("claude-reverse");
});

afterEach(async () => {
  await control?.dispose();
  control = undefined;
  for (const close of closers.splice(0)) await close();
  await rm(dir, { recursive: true, force: true });
});

const id = (text: string) => OptionIdSchema.parse(text);
const picks = (...texts: string[]): Answer => ({ ids: texts.map(id) });

/** One `canUseTool` call the scripted `SdkQuery` makes during its first turn. */
interface Step {
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly toolUseId: string;
  readonly title?: string;
  readonly description?: string;
  readonly blockedPath?: string;
  /** Default `true`. When `false`, fires `canUseTool` and ends the turn before waiting for its answer. */
  readonly awaitResult?: boolean;
  /** When `true`, aborts the tool call's `AbortController` right after invoking `canUseTool`. */
  readonly cancelAfterStart?: boolean;
  /** When `true`, keeps the turn open until `interrupt()` is called. */
  readonly waitCancel?: boolean;
}

const permissionStep = (toolUseId: string, tool: string, title: string, input: Record<string, unknown>, extra: Partial<Step> = {}): Step => ({
  tool,
  input,
  toolUseId,
  title,
  ...extra,
});

const questionsStep = (toolUseId: string, asked: unknown[], extra: Partial<Step> = {}): Step => ({
  tool: "AskUserQuestion",
  input: { questions: asked },
  toolUseId,
  ...extra,
});

interface ServedReverseQuery {
  readonly options: SdkOptions;
}

/**
 * A minimal scripted `SdkQuery` for reverse-request tests: emits `system/init`, replays `script`
 * via `options.canUseTool(...)` with per-call `AbortController`s, and emits `result`.
 */
function fakeReverseQuery(script: readonly Step[]): {
  readonly query: SdkQuery;
  readonly results: Array<PermissionResult | null>;
  readonly served: ServedReverseQuery[];
} {
  const results: Array<PermissionResult | null> = [];
  const served: ServedReverseQuery[] = [];

  const query: SdkQuery = ({ prompt, options: sdk }) => {
    served.push({ options: sdk });
    const nativeSessionId = sdk.resume ?? "fake-session";
    const activeToolAborts = new Set<AbortController>();
    let cancelWake: (() => void) | undefined;
    let interrupted = false;
    let closed = false;

    async function* messages(): AsyncGenerator<SDKMessage> {
      const input = prompt[Symbol.asyncIterator]();
      let named = false;
      for (;;) {
        const next = await input.next();
        if (next.done === true || closed) return;
        interrupted = false;

        if (!named) {
          named = true;
          yield {
            type: "system",
            subtype: "init",
            session_id: nativeSessionId,
            model: sdk.model ?? "fake",
          } as unknown as SDKMessage;
        }

        for (const step of script) {
          if (closed || interrupted) break;
          const canUseTool = sdk.canUseTool;
          if (canUseTool === undefined) continue;

          const toolAbort = new AbortController();
          activeToolAborts.add(toolAbort);
          const call = canUseTool(step.tool, step.input, {
            signal: toolAbort.signal,
            toolUseID: step.toolUseId,
            requestId: `req-${step.toolUseId}`,
            ...(step.title === undefined ? {} : { title: step.title }),
            ...(step.description === undefined ? {} : { description: step.description }),
            ...(step.blockedPath === undefined ? {} : { blockedPath: step.blockedPath }),
          }).finally(() => {
            activeToolAborts.delete(toolAbort);
          });

          if (step.awaitResult === false) {
            void call.then((result) => results.push(result));
            // Let the reverse handler start synchronously before the turn ends.
            await Promise.resolve();
            continue;
          }

          if (step.cancelAfterStart) {
            await Promise.resolve();
            toolAbort.abort();
          }

          if (step.waitCancel) {
            const outcome = await Promise.race([
              call.then((result) => ({ kind: "result" as const, result })),
              new Promise<{ kind: "cancel" }>((resolve) => {
                cancelWake = () => resolve({ kind: "cancel" });
              }),
            ]);
            if (outcome.kind === "result") {
              results.push(outcome.result);
            } else {
              results.push(await call);
            }
            break;
          }

          results.push(await call);
        }

        if (interrupted && script.some((step) => step.waitCancel)) {
          yield {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            errors: ["interrupted"],
            session_id: nativeSessionId,
          } as unknown as SDKMessage;
        } else {
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            result: "ok",
            session_id: nativeSessionId,
          } as unknown as SDKMessage;
        }
      }
    }

    const stream = messages();
    return {
      [Symbol.asyncIterator]: () => stream,
      interrupt: async () => {
        interrupted = true;
        for (const controller of activeToolAborts) controller.abort();
        cancelWake?.();
      },
      close: () => {
        closed = true;
        for (const controller of activeToolAborts) controller.abort();
        cancelWake?.();
      },
    };
  };

  return { query, results, served };
}

/** A handler that keeps what it was given, and answers with what the test says. */
function handler(answer: (request: ReverseRequest, nth: number) => Promise<Answer> | Answer): { handler: ReverseHandler; seen: ReverseRequest[] } {
  const seen: ReverseRequest[] = [];
  return {
    seen,
    handler: async (_session, request) => {
      seen.push(request);
      return await answer(request, seen.length);
    },
  };
}

async function startedWith(
  reverse: ReverseHandler | undefined,
  script: readonly Step[],
): Promise<{ side: ClaudeCodeSessionControl; session: SessionId; results: Array<PermissionResult | null>; served: ServedReverseQuery[] }> {
  const fake = fakeReverseQuery(script);
  const side = claudeCodeControl({ harness: "fake", query: fake.query });
  control = side;
  const { session } = await side.start({ prompt: promptFromText("go"), cwd: dir, ...(reverse === undefined ? {} : { reverse }) });
  return { side, session, results: fake.results, served: fake.served };
}

test("a permission request is a question with the tool and what it acts on, and only the once-only options of the agent", async () => {
  const { handler: given, seen } = handler(() => picks("allow"));
  const { results } = await startedWith(given, [permissionStep("tu-1", "Bash", "`ls`", { command: "ls" })]);
  await eventually(() => results.length === 1);

  const question = seen[0]?.question;
  expect(question).toMatchObject({
    kind: "permission",
    title: "`ls`",
    subject: { tool: "Bash", kind: "execute", target: '{"command":"ls"}' },
  });
  expect(question?.kind === "permission" && question.options.map((option) => [String(option.id), option.flavor])).toEqual([
    ["allow", "allow_once"],
    ["reject", "reject_once"],
  ]);
  expect(seen[0]?.raw.method).toBe("canUseTool");
  expect(results[0]).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
});

test("a path the agent announced is what the permission acts on", async () => {
  const { handler: given, seen } = handler(() => picks("reject"));
  const { results } = await startedWith(given, [
    permissionStep("tu-1", "Write", "Write /tmp/a.txt", { file_path: "/tmp/a.txt", content: "x" }),
  ]);
  await eventually(() => results.length === 1);
  expect(seen[0]?.question).toMatchObject({ subject: { tool: "Write", kind: "edit", target: "/tmp/a.txt" } });
  expect(results[0]).toEqual({ behavior: "deny", message: "the user refused the tool" });
});

test("a cancelled answer is a cancelled outcome", async () => {
  const { handler: given } = handler(() => ({ cancelled: true }));
  const { results } = await startedWith(given, [permissionStep("tu-1", "Bash", "`ls`", { command: "ls" })]);
  await eventually(() => results.length === 1);
  expect(results[0]).toEqual({ behavior: "deny", message: "the request was not answered" });
});

test("a handler that fails answers cancelled: the turn does not hang", async () => {
  const { handler: given } = handler(() => {
    throw new Error("boom");
  });
  const { results } = await startedWith(given, [permissionStep("tu-1", "Bash", "`ls`", { command: "ls" })]);
  await eventually(() => results.length === 1);
  expect(results[0]).toEqual({ behavior: "deny", message: "the request was not answered" });
});

test("an interrupt aborts what the agent waits for, and the request is answered cancelled", async () => {
  let aborted: AbortSignal | undefined;
  const { handler: given } = handler((request) => {
    aborted = request.signal;
    return new Promise<Answer>((resolve) => request.signal.addEventListener("abort", () => resolve({ cancelled: true })));
  });
  const { side, session, results } = await startedWith(given, [
    permissionStep("tu-1", "Bash", "`sleep 99`", { command: "sleep 99" }, { waitCancel: true }),
  ]);
  await eventually(() => aborted !== undefined);
  expect(aborted?.aborted).toBe(false);

  await side.interrupt(session);
  expect(aborted?.aborted).toBe(true);
  await eventually(() => results.length === 1);
  expect(results[0]).toEqual({ behavior: "deny", message: "the request was not answered" });
});

test("the end of the turn aborts what the agent was still waiting for", async () => {
  let aborted: AbortSignal | undefined;
  const { handler: given } = handler((request) => {
    aborted = request.signal;
    return new Promise<Answer>((resolve) => request.signal.addEventListener("abort", () => resolve({ cancelled: true })));
  });
  // The agent does not wait for the answer: it ends the turn with the request open.
  const { results } = await startedWith(given, [
    permissionStep("tu-1", "Bash", "`ls`", { command: "ls" }, { awaitResult: false }),
  ]);
  await eventually(() => aborted?.aborted === true);
  await eventually(() => results.length === 1);
  expect(results[0]).toEqual({ behavior: "deny", message: "the request was not answered" });
});

test("the questions of an AskUserQuestion call go one by one; labels, a comma-joined multi-select and a free text come back as answers", async () => {
  const { handler: given, seen } = handler((request) => {
    const question = request.question;
    if (question.kind === "choice") return picks("option-2");
    if (question.kind === "multi") return picks("option-1", "option-3");
    return { text: "never" };
  });
  const asked = [
    { question: "Which library?", header: "Library", multiSelect: false, options: [{ label: "date-fns", description: "small" }, { label: "dayjs", description: "tiny" }] },
    { question: "Which features?", header: "Features", multiSelect: true, options: [{ label: "tz", description: "" }, { label: "locale", description: "" }, { label: "plugins", description: "" }] },
  ];
  const { results } = await startedWith(given, [questionsStep("tu-q", asked)]);
  await eventually(() => results.length === 1);

  expect(seen.map((request) => [request.question.kind, request.question.title, request.question.kind !== "permission" && request.question.kind !== "text" && request.question.kind !== "form" && request.question.allowOther])).toEqual([
    ["choice", "Which library?", true],
    ["multi", "Which features?", true],
  ]);
  expect(seen[0]?.raw.method).toBe("canUseTool");
  expect(results[0]).toEqual({
    behavior: "allow",
    updatedInput: { questions: asked, answers: { "Which library?": "dayjs", "Which features?": "tz, plugins" } },
  });
});

test("a question answered with other words returns the words", async () => {
  const { handler: given } = handler(() => ({ text: "luxon" }));
  const asked = [{ question: "Which library?", header: "Library", multiSelect: false, options: [{ label: "date-fns" }, { label: "dayjs" }] }];
  const { results } = await startedWith(given, [questionsStep("tu-q", asked)]);
  await eventually(() => results.length === 1);
  expect(results[0]).toEqual({
    behavior: "allow",
    updatedInput: { questions: asked, answers: { "Which library?": "luxon" } },
  });
});

test("a question nobody answers ends the call: the tool is told it was cancelled", async () => {
  const { handler: given } = handler(() => ({ cancelled: true }));
  const { results } = await startedWith(given, [
    questionsStep("tu-q", [
      { question: "One?", header: "One", multiSelect: false, options: [{ label: "a" }, { label: "b" }] },
      { question: "Two?", header: "Two", multiSelect: false, options: [{ label: "a" }, { label: "b" }] },
    ]),
  ]);
  await eventually(() => results.length === 1);
  expect(results[0]).toEqual({ behavior: "deny", message: "the questions were not answered" });
});

test("the agent's cancel of a tool call aborts its questions", async () => {
  let aborted: AbortSignal | undefined;
  const { handler: given } = handler((request) => {
    aborted = request.signal;
    return new Promise<Answer>((resolve) => request.signal.addEventListener("abort", () => resolve({ cancelled: true })));
  });
  const { results } = await startedWith(given, [
    questionsStep("tu-q", [{ question: "One?", header: "One", multiSelect: false, options: [{ label: "a" }, { label: "b" }] }], { cancelAfterStart: true }),
  ]);
  await eventually(() => aborted?.aborted === true);
  await eventually(() => results.length === 1);
  expect(results[0]).toEqual({ behavior: "deny", message: "the questions were not answered" });
});

test("a session with a place for its reverse requests keeps AskUserQuestion; one without disables it", async () => {
  const withReverse = await startedWith(handler(() => picks("allow")).handler, []);
  expect(withReverse.served[0]?.options.canUseTool).toBeDefined();
  expect(withReverse.served[0]?.options.disallowedTools ?? []).not.toContain("AskUserQuestion");
  await control?.dispose();
  control = undefined;

  const withoutReverse = await startedWith(undefined, []);
  expect(withoutReverse.served[0]?.options.disallowedTools).toContain("AskUserQuestion");
});

// -- the whole way: sessions, requests, and the one who started the session ---------------------

const HARNESS = "claude-fake";

const installation: Harness = {
  id: harnessId(HARNESS),
  kind: harnessKind("claude-code"),
  machine: machineId("machine-1"),
  home: "/tmp/fake-home",
  sides: { control: { start: true, resume: true, send: true, interrupt: true, ask: true, structuredOutput: false, launch: CLAUDE_CODE_LAUNCH, tools: { niwaOnly: true, allow: true } } },
};

async function stack(
  script: readonly Step[],
): Promise<{ niwa: Host; records: StoredRecord[]; side: SessionControl; results: Array<PermissionResult | null> }> {
  const fake = fakeReverseQuery(script);
  const side = claudeCodeControl({ harness: HARNESS, query: fake.query });
  control = side;
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  niwa.use(requests({ bind: () => owner }));
  niwa.use(sessions({ harnesses: [{ instance: installation, control: side }] }));
  await niwa.serve();
  const records: StoredRecord[] = [];
  void (async () => {
    for await (const record of niwa.records.since()) records.push(record);
  })();
  closers.push(async () => {
    await niwa.close();
    await home.cleanup();
  });
  return { niwa, records, side, results: fake.results };
}

const call = <O>(niwa: Host, name: string, input: unknown): Promise<O> => niwa.call(name as ActionName, input) as Promise<O>;

interface OpenRequest {
  id: string;
  question: string;
  to: { kind: string };
  input: { kind: string; title: string; options?: Array<{ id: string; label: string; flavor: string }> };
}

async function reverseRequests(niwa: Host): Promise<OpenRequest[]> {
  const { requests: all } = await call<{ requests: OpenRequest[] }>(niwa, "request.open", { includeInput: true });
  return all.filter((entry) => entry.question === "session.reverse");
}

async function nextRequest(niwa: Host, timeoutMs = 10_000): Promise<OpenRequest> {
  let found: OpenRequest | undefined;
  await eventually(async () => {
    found = (await reverseRequests(niwa))[0];
    return found !== undefined;
  }, timeoutMs);
  if (found === undefined) throw new Error("no request");
  return found;
}

test("a permission of a claude session is a request to the starter, and the answer goes back natively", async () => {
  const { niwa, records, results } = await stack([permissionStep("tu-1", "Bash", "`ls`", { command: "ls" })]);
  await call(niwa, "session.start", { harness: HARNESS, prompt: "go", cwd: dir });

  const request = await nextRequest(niwa);
  expect(request.to).toEqual({ kind: "owner" });
  expect(request.input).toMatchObject({ kind: "permission", title: "`ls`" });
  expect(request.input.options?.map((option) => option.flavor)).toEqual(["allow_once", "reject_once", "allow_always"]);

  await call(niwa, "request.answer", { id: request.id, answer: { ids: ["allow"] } });
  await eventually(() => results.length === 1);
  expect(results[0]).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
  await eventually(() => records.some((record) => record.type === "session.reverse.answered"));
});

test("reject goes back as the agent's reject", async () => {
  const { niwa, results } = await stack([permissionStep("tu-1", "Bash", "`rm x`", { command: "rm x" })]);
  await call(niwa, "session.start", { harness: HARNESS, prompt: "go", cwd: dir });
  const request = await nextRequest(niwa);
  await call(niwa, "request.answer", { id: request.id, answer: { ids: ["reject"] } });
  await eventually(() => results.length === 1);
  expect(results[0]).toEqual({ behavior: "deny", message: "the user refused the tool" });
});

test("allow always: niwa answers the next matching permission with the agent's allow once, and never asks again", async () => {
  const same = { command: "ls" };
  const { niwa, records, results } = await stack([
    permissionStep("tu-1", "Bash", "`ls`", same),
    permissionStep("tu-2", "Bash", "`ls`", same),
  ]);
  await call(niwa, "session.start", { harness: HARNESS, prompt: "go", cwd: dir });

  const request = await nextRequest(niwa);
  await call(niwa, "request.answer", { id: request.id, answer: { ids: ["niwa.allow_always"] } });
  await eventually(() => results.length === 2);

  // Both replies are the agent's once-only allow: its own allow_always was never chosen.
  expect(results).toEqual([
    { behavior: "allow", updatedInput: same },
    { behavior: "allow", updatedInput: same },
  ]);
  expect(records.filter((record) => record.type === "request.created").length).toBe(1);
  expect(records.filter((record) => record.type === "session.reverse.answered").map((record) => (record.data as { by: string }).by)).toEqual(["starter", "remembered"]);
});

test("a tool the grant covers is allowed with no request", async () => {
  const { niwa, records, results } = await stack([permissionStep("tu-1", "Bash", "`ls`", { command: "ls" })]);
  await call(niwa, "session.start", { harness: HARNESS, prompt: "go", cwd: dir, visible: { actions: ["tool:Bash"] } });
  await eventually(() => results.length === 1);
  expect(results[0]).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
  expect(records.filter((record) => record.type === "request.created")).toEqual([]);
  expect(records.find((record) => record.type === "session.reverse.answered")?.data).toMatchObject({ by: "grant" });
});

test("an AskUserQuestion of a claude session is a request per question to the starter", async () => {
  const asked = [
    { question: "Which library?", header: "Library", multiSelect: false, options: [{ label: "date-fns", description: "small" }, { label: "dayjs", description: "tiny" }] },
    { question: "Which features?", header: "Features", multiSelect: true, options: [{ label: "tz" }, { label: "locale" }] },
  ];
  const { niwa, results } = await stack([questionsStep("tu-q", asked)]);
  await call(niwa, "session.start", { harness: HARNESS, prompt: "go", cwd: dir });

  const first = await nextRequest(niwa);
  expect(first.input).toMatchObject({ kind: "choice", title: "Which library?" });
  await call(niwa, "request.answer", { id: first.id, answer: { ids: ["option-1"] } });

  let second: OpenRequest | undefined;
  await eventually(async () => {
    second = (await reverseRequests(niwa))[0];
    return second !== undefined && second.id !== first.id;
  });
  expect(second?.input).toMatchObject({ kind: "multi", title: "Which features?" });
  await call(niwa, "request.answer", { id: second?.id, answer: { ids: ["option-1", "option-2"] } });

  await eventually(() => results.length === 1);
  expect(results[0]).toEqual({
    behavior: "allow",
    updatedInput: { questions: asked, answers: { "Which library?": "date-fns", "Which features?": "tz, locale" } },
  });
});

test("when the agent cancels the turn, niwa's request is cancelled and closed", async () => {
  const { niwa, records, side, results } = await stack([
    permissionStep("tu-1", "Bash", "`sleep 99`", { command: "sleep 99" }, { waitCancel: true }),
  ]);
  const { session } = await call<{ session: string }>(niwa, "session.start", { harness: HARNESS, prompt: "go", cwd: dir });
  await nextRequest(niwa);

  await call(niwa, "session.interrupt", { session });
  await eventually(async () => (await reverseRequests(niwa)).length === 0);
  await eventually(() => records.some((record) => record.type === "request.cancelled"));
  await eventually(() => records.some((record) => record.type === "session.reverse.answered"));
  expect(records.find((record) => record.type === "session.reverse.answered")?.data).toMatchObject({ by: "cancelled", answer: { cancelled: true } });
  expect(results[0]).toEqual({ behavior: "deny", message: "the request was not answered" });
  expect(await side.state(sessionId(harnessId(HARNESS), "fake-session"))).toBe("idle");
});

// -- live --------------------------------------------------------------------------------------

test.skipIf(!live || Bun.which("claude") === null)(
  "the real claude asks for permission in mode ask, and the answer given through request.answer lets it write",
  async () => {
    const home = await tempHome();
    const side = claudeCodeControl({ harness: HARNESS, model: "haiku", turnTimeoutMs: 120_000 });
    const niwa = createNiwa({ home: home.path });
    niwa.use(requests({ bind: () => owner }));
    niwa.use(sessions({ harnesses: [{ instance: installation, control: side }] }));
    await niwa.serve();
    try {
      const cwd = join(dir, "work");
      await mkdir(cwd, { recursive: true });
      await call(niwa, "session.start", {
        harness: HARNESS,
        model: "haiku",
        mode: "ask",
        cwd,
        prompt: "Use the Write tool to create the file note.txt in the current directory with the text hello. Then reply done.",
      });
      const request = await nextRequest(niwa, 120_000);
      expect(request.input.kind).toBe("permission");
      const allow = request.input.options?.find((option) => option.flavor === "allow_once");
      expect(allow).toBeDefined();
      await call(niwa, "request.answer", { id: request.id, answer: { ids: [allow?.id] } });
      await eventually(async () => (await Bun.file(join(cwd, "note.txt")).exists()), 120_000, "the file was not written after the permission was allowed");
    } finally {
      await side.dispose();
      await niwa.close();
      await home.cleanup();
    }
  },
  240_000,
);

test.skipIf(!live || Bun.which("claude") === null)(
  "the real claude keeps AskUserQuestion, and the answer given through request.answer comes back to it",
  async () => {
    const home = await tempHome();
    const side = claudeCodeControl({ harness: HARNESS, model: "haiku", turnTimeoutMs: 120_000 });
    const niwa = createNiwa({ home: home.path });
    niwa.use(requests({ bind: () => owner }));
    niwa.use(sessions({ harnesses: [{ instance: installation, control: side }] }));
    await niwa.serve();
    try {
      const cwd = join(dir, "work");
      await mkdir(cwd, { recursive: true });
      const { session } = await call<{ session: string }>(niwa, "session.start", {
        harness: HARNESS,
        model: "haiku",
        mode: "full",
        cwd,
        prompt:
          "Call the AskUserQuestion tool once to ask which colour I like, with the options red and blue. When you have my answer, reply with only the colour I chose, in lower case.",
      });
      const request = await nextRequest(niwa, 120_000);
      expect(request.input.kind).toBe("choice");
      const blue = request.input.options?.find((option) => option.label.toLowerCase() === "blue");
      expect(blue).toBeDefined();
      await call(niwa, "request.answer", { id: request.id, answer: { ids: [blue?.id] } });
      // The turn goes on with the answer; a question asked after it is answered once the turn is over.
      const told = await side.ask(sessionId(harnessId(HARNESS), session.split(" ")[1] ?? ""), {
        schema: z.object({ colour: z.string() }),
        prompt: promptFromText("Which colour did I choose in my answer to your question? Reply with the JSON only."),
      });
      expect(told.value.colour.toLowerCase()).toBe("blue");
    } finally {
      await side.dispose();
      await niwa.close();
      await home.cleanup();
    }
  },
  240_000,
);
