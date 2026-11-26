import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";

import { answerText } from "@niwa-labs/acp";

import {
  AnswerSegments,
  contentText,
  finalSegmentOf,
  installPromptReceipts,
  parseAnswerJson,
  readReceipt,
  receiptMeta,
  writeReceipt,
} from "../../src/code/acp/receipts.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "niwa-receipts-"));
  dirs.push(dir);
  return join(dir, "niwa-receipts");
}

interface Notification {
  readonly sessionId: string;
  readonly update: { readonly sessionUpdate: string; readonly content?: unknown };
}

/** An ACP agent that streams the given updates and then answers the prompt as told. */
function fakeAgentClass(script: {
  readonly updates: readonly Notification["update"][];
  readonly stopReason?: string;
  readonly throws?: Error;
}) {
  const sent: Notification[] = [];
  class Agent {
    client = {
      async sessionUpdate(notification: Notification): Promise<void> {
        sent.push(notification);
      },
    };

    async prompt(params: { readonly sessionId: string; readonly _meta?: unknown }): Promise<{ stopReason: string }> {
      for (const update of script.updates) await this.client.sessionUpdate({ sessionId: params.sessionId, update });
      if (script.throws !== undefined) throw script.throws;
      return { stopReason: script.stopReason ?? "end_turn" };
    }
  }
  return { Agent, sent };
}

const text = (value: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } });
const tool = { sessionUpdate: "tool_call", toolCallId: "t1" };

test("a prompt with a receipt key leaves the stop reason and the final answer segment", async () => {
  const dir = tempDir();
  const { Agent, sent } = fakeAgentClass({ updates: [text("Let me look."), tool, text('{"answer":'), text('"done"}')] });
  installPromptReceipts(Agent, () => dir, () => 42);

  const answered = await new Agent().prompt({ sessionId: "s-1", _meta: receiptMeta("op/call-1.step-2#0") });

  expect(answered).toEqual({ stopReason: "end_turn" });
  expect(sent).toHaveLength(4);
  expect(readReceipt(dir, "op/call-1.step-2#0", "s-1")).toEqual({
    version: 1,
    key: "op/call-1.step-2#0",
    sessionId: "s-1",
    stopReason: "end_turn",
    answer: '{"answer":"done"}',
    at: 42,
  });
});

test("a prompt without a receipt key, or one that throws, leaves no receipt", async () => {
  const dir = tempDir();
  const plain = fakeAgentClass({ updates: [text("hello")] });
  installPromptReceipts(plain.Agent, () => dir);
  await new plain.Agent().prompt({ sessionId: "s-1" });

  const failing = fakeAgentClass({ updates: [text('{"answer":"x"}')], throws: new Error("connection lost") });
  installPromptReceipts(failing.Agent, () => dir);
  await expect(new failing.Agent().prompt({ sessionId: "s-1", _meta: receiptMeta("k") })).rejects.toThrow("connection lost");

  expect(() => readdirSync(dir)).toThrow();
});

test("a turn that the agent ended otherwise keeps its stop reason", async () => {
  const dir = tempDir();
  const { Agent } = fakeAgentClass({ updates: [text("partial")], stopReason: "cancelled" });
  installPromptReceipts(Agent, () => dir);
  await new Agent().prompt({ sessionId: "s-1", _meta: receiptMeta("k") });
  expect(readReceipt(dir, "k", "s-1")?.stopReason).toBe("cancelled");
});

test("a receipt is read only for its own key and session, and only when it parses", () => {
  const dir = tempDir();
  writeReceipt(dir, { version: 1, key: "k", sessionId: "s-1", stopReason: "end_turn", answer: "{}", at: 1 });
  expect(readReceipt(dir, "k", "s-2")).toBeUndefined();
  expect(readReceipt(dir, "other", "s-1")).toBeUndefined();
  const [file] = readdirSync(dir);
  writeFileSync(join(dir, file!), "{not json");
  expect(readReceipt(dir, "k", "s-1")).toBeUndefined();
});

test("the final segment is the text after the last tool call, or before it when the turn ended on one", () => {
  const segments = new AnswerSegments();
  segments.text("before ");
  segments.tool();
  segments.text(" after ");
  expect(segments.final()).toBe("after");
  segments.tool();
  expect(segments.final()).toBe("after");
  expect(finalSegmentOf("only", [0])).toBe("only");
});

test("an answer is read as JSON or as JSON in a fenced block", () => {
  expect(parseAnswerJson('{"a":1}')).toEqual({ a: 1 });
  expect(parseAnswerJson('Here:\n```json\n{"a":2}\n```')).toEqual({ a: 2 });
  expect(parseAnswerJson("no json")).toBeUndefined();
});

test("the adapter reads text from content as the host does", () => {
  const blocks = [
    { type: "text", text: "word" },
    { type: "image", data: "x", mimeType: "image/png" },
    { type: "resource_link", uri: "file:///a", name: "a" },
  ] as const;
  for (const block of blocks) expect(contentText(block)).toBe(answerText(block as never));
  expect(contentText(undefined)).toBe("");
});

test("the writing side imports nothing but Node, so a boxed adapter can load it", async () => {
  const source = await Bun.file(new URL("../../src/code/acp/receipt-writer.ts", import.meta.url)).text();
  const imports = [...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
  expect(imports.every((name) => name?.startsWith("node:"))).toBe(true);
});
