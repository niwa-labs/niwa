// A transcript as the session page draws it.

import { expect, test } from "bun:test";

import { SessionRecordSchema, type SessionRecord } from "../src/contracts.ts";
import { itemsOf } from "../src/cockpit/transcript.ts";

function rec(record: Record<string, unknown>): SessionRecord {
  return SessionRecordSchema.parse({ locator: "loc", incomplete: false, ...record });
}

test("turns keep their order and say who spoke", () => {
  const items = itemsOf([
    rec({ kind: "user", text: "hi", locator: "1" }),
    rec({ kind: "assistant", text: "hello", model: "m", locator: "2" }),
  ]);
  expect(items).toMatchObject([
    { kind: "turn", role: "user", text: "hi", key: "1" },
    { kind: "turn", role: "assistant", text: "hello", model: "m" },
  ]);
});

test("chat draws a structured text answer with its Markdown and line breaks", () => {
  const answer = "Короткий итог.\n\n- Проверки прошли\n- Отчёт готов";
  const raw = JSON.stringify({ answer });
  const reply = rec({ kind: "assistant", text: raw, model: "GLM-5.4" });
  expect(itemsOf([reply])).toMatchObject([
    { kind: "turn", role: "assistant", text: answer, model: "GLM-5.4" },
  ]);
  expect(reply.kind === "assistant" ? reply.text : undefined).toBe(raw);

  for (const text of [JSON.stringify({ answer, status: "ok" }), '{"answer":["one"]}', '{"answer":""}', '{"answer":', "```json\n" + raw + "\n```"]) {
    expect(itemsOf([rec({ kind: "assistant", text })])).toMatchObject([{ kind: "turn", text }]);
  }
  expect(itemsOf([rec({ kind: "user", text: raw })])).toMatchObject([{ kind: "turn", text: raw }]);
});

test("chat hides marked metadata and injected text, while preserving the messages and tool output", () => {
  const records = [
    { kind: "unknown", metadata: true },
    { kind: "user", text: "startup", inserted: [{ from: 0, to: 7, origin: "harness" }] },
    { kind: "user", text: "before startup after", inserted: [{ from: 7, to: 15, origin: "harness" }] },
    { kind: "user", text: "context", inserted: [{ from: 0, to: 7, origin: "harness" }], images: [{ at: 7, mime: "image/png" }] },
    { kind: "user", text: "# AGENTS.md instructions copied for review" },
    { kind: "tool-call", callId: "c", name: "exec", category: "shell", input: { cmd: "bun test" } },
    { kind: "tool-result", callId: "c", output: "ok" },
    { kind: "assistant", text: "Done" },
    { kind: "unknown" },
  ].map((entry) => rec(entry));
  expect(itemsOf(records)).toMatchObject([
    { kind: "turn", role: "user", text: "before after", key: "loc" },
    { kind: "turn", role: "user", text: "[изображение]" },
    { kind: "turn", role: "user", text: "# AGENTS.md instructions copied for review" },
    { kind: "tool", name: "exec", input: { cmd: "bun test" }, output: "ok" },
    { kind: "turn", role: "assistant", text: "Done" },
    { kind: "note", label: "Неизвестная запись" },
  ]);
});

test("a tool result joins its call by id, wherever it lies after it", () => {
  const records: SessionRecord[] = [
    rec({ kind: "tool-call", callId: "c1", name: "read", category: "read", input: { path: "a" } }),
    rec({ kind: "tool-call", callId: "c2", name: "write", category: "edit", input: {} }),
    rec({ kind: "tool-result", callId: "c2", ok: false, output: "denied" }),
    rec({ kind: "tool-result", callId: "c1", output: "text" }),
  ];
  expect(itemsOf(records)).toMatchObject([
    { kind: "tool", name: "read", input: { path: "a" }, output: "text", state: "done" },
    { kind: "tool", name: "write", output: "denied", state: "failed" },
  ]);
});

test("a call with no result is running, and a result whose call lies before the window stands alone", () => {
  const items = itemsOf([
    rec({ kind: "tool-result", callId: "early", name: "grep", output: "x" }),
    rec({ kind: "tool-call", callId: "late", name: "bash", category: "shell" }),
  ]);
  expect(items).toMatchObject([
    { kind: "tool", name: "grep", state: "done", input: undefined },
    { kind: "tool", name: "bash", state: "running" },
  ]);
});

test("notes name the nested session, keep a sealed thought sealed, and make non-empty compactions collapsible", () => {
  const items = itemsOf([
    rec({ kind: "thinking", text: "secret", redacted: true }),
    rec({ kind: "compaction", summary: "so far" }),
    rec({ kind: "compaction", summary: "" }),
    rec({ kind: "nested", child: { harness: "claude", native: "abc" } }),
    rec({ kind: "unknown" }),
  ]);
  expect(items.map((item) => (item.kind === "note" ? [item.label, item.text, item.collapsible] : item.kind))).toEqual([
    ["Ход мыслей", "Содержимое скрыто агентом.", false],
    ["Сводка контекста", "so far", true],
    ["Сводка контекста", "", false],
    ["Вложенная сессия", "claude/abc", undefined],
    ["Неизвестная запись", "", undefined],
  ]);
});

test("a record without a locator is keyed by its place", () => {
  const withoutLocator = [
    { kind: "user", text: "a", incomplete: false },
    { kind: "user", text: "b", incomplete: false },
  ] as unknown as SessionRecord[];
  expect(itemsOf(withoutLocator).map((item) => item.key)).toEqual(["#0", "#1"]);
});

test("a checklist is drawn as how far it is, and a permission as its tool and outcome", () => {
  const items = itemsOf([
    rec({ kind: "checklist", items: [{ text: "a", state: "done" }, { text: "b", state: "active" }] }),
    rec({ kind: "permission", tool: "Bash", outcome: "denied" }),
  ]);
  expect(items.map((item) => (item.kind === "note" ? [item.label, item.text] : item.kind))).toEqual([
    ["План", "Выполнено 1 из 2"],
    ["Разрешение", "Bash: отклонено"],
  ]);
});
