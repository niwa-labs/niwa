import { describe, expect, test } from "bun:test";
import { nativeAskResult } from "../../src/code/native-ask-result.ts";
import { parseAnswerJson, promptUuid } from "../../src/code/receipts.ts";

const id = "session";
const question = { type: "user", uuid: "prompt", sessionId: id, parentUuid: null };
const attachment = { type: "attachment", uuid: "attachment", sessionId: id, parentUuid: "prompt" };
const answer = {
  type: "assistant",
  uuid: "answer",
  sessionId: id,
  parentUuid: "attachment",
  message: { stop_reason: "end_turn", content: [{ type: "text", text: '{"ok":true}' }] },
};
const log = (...records: unknown[]) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";

describe("native question recovery", () => {
  test("uses a stable UUID for a receipt key", () => {
    expect(promptUuid("operation#0")).toBe(promptUuid("operation#0"));
    expect(promptUuid("operation#0")).not.toBe(promptUuid("operation#1"));
    expect(promptUuid("operation#0")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  test("finds a classic assistant end_turn answer through the native parent chain", () => {
    expect(nativeAskResult(log(question, attachment, answer), id, "prompt")).toEqual({
      stopReason: "end_turn",
      answer: '{"ok":true}',
    });
  });

  test("finds a structured_output attachment written as a sibling of the StructuredOutput tool_result (Claude Code 2.1.321)", () => {
    const toolUse = {
      type: "assistant",
      uuid: "asst-tool",
      sessionId: id,
      parentUuid: "prompt",
      message: {
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "toolu_1", name: "StructuredOutput", input: { word: "ok" } }],
      },
    };
    const structured = {
      type: "attachment",
      uuid: "att-struct",
      sessionId: id,
      parentUuid: "asst-tool",
      attachment: { type: "structured_output", data: { word: "ok" }, toolUseID: "toolu_1" },
    };
    const toolResult = {
      type: "user",
      uuid: "user-tr",
      sessionId: id,
      parentUuid: "asst-tool",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
    };
    // Both orders (attachment then tool_result, or tool_result then attachment) resolve cleanly.
    expect(nativeAskResult(log(question, toolUse, structured, toolResult), id, "prompt")).toEqual({
      stopReason: "end_turn",
      answer: '{"word":"ok"}',
    });
    expect(nativeAskResult(log(question, toolUse, toolResult, structured), id, "prompt")).toEqual({
      stopReason: "end_turn",
      answer: '{"word":"ok"}',
    });
    expect(parseAnswerJson(nativeAskResult(log(question, toolUse, structured, toolResult), id, "prompt")?.answer)).toEqual({
      word: "ok",
    });
  });

  test("finds a structured_output attachment chained after the tool_result carrier", () => {
    const toolUse = {
      type: "assistant",
      uuid: "asst-tool",
      sessionId: id,
      parentUuid: "prompt",
      message: {
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "toolu_2", name: "StructuredOutput", input: { count: 0 } }],
      },
    };
    const toolResult = {
      type: "user",
      uuid: "user-tr",
      sessionId: id,
      parentUuid: "asst-tool",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "ok" }] },
    };
    const structured = {
      type: "attachment",
      uuid: "att-struct",
      sessionId: id,
      parentUuid: "user-tr",
      attachment: { type: "structured_output", data: false, toolUseID: "toolu_2" },
    };
    const followUp = {
      type: "user",
      uuid: "next-user",
      sessionId: id,
      parentUuid: "att-struct",
      message: { role: "user", content: "next turn" },
    };
    expect(nativeAskResult(log(question, toolUse, toolResult, structured, followUp), id, "prompt")).toEqual({
      stopReason: "end_turn",
      answer: "false",
    });
    expect(parseAnswerJson(nativeAskResult(log(question, toolUse, toolResult, structured, followUp), id, "prompt")?.answer)).toBe(false);
  });

  test("rejects ambiguous, branched, errored, or duplicate structured_output transcripts", () => {
    const toolUse = {
      type: "assistant",
      uuid: "asst-tool",
      sessionId: id,
      parentUuid: "prompt",
      message: { stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_1", name: "StructuredOutput", input: {} }] },
    };
    const structured = {
      type: "attachment",
      uuid: "att-struct",
      sessionId: id,
      parentUuid: "asst-tool",
      attachment: { type: "structured_output", data: { ok: true }, toolUseID: "toolu_1" },
    };
    const erroredToolResult = {
      type: "user",
      uuid: "user-tr",
      sessionId: id,
      parentUuid: "asst-tool",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: true, content: "bad" }] },
    };
    const nonToolResultSibling = {
      type: "assistant",
      uuid: "asst-branch",
      sessionId: id,
      parentUuid: "asst-tool",
      message: { stop_reason: "end_turn", content: [{ type: "text", text: '{"ok":false}' }] },
    };
    const secondStructured = {
      type: "attachment",
      uuid: "att-struct-2",
      sessionId: id,
      parentUuid: "asst-tool",
      attachment: { type: "structured_output", data: { ok: false }, toolUseID: "toolu_1" },
    };
    const missingData = {
      type: "attachment",
      uuid: "att-empty",
      sessionId: id,
      parentUuid: "asst-tool",
      attachment: { type: "structured_output", toolUseID: "toolu_1" },
    };

    expect(nativeAskResult(log(question, toolUse, structured, erroredToolResult), id, "prompt")).toBeUndefined();
    expect(nativeAskResult(log(question, toolUse, structured, nonToolResultSibling), id, "prompt")).toBeUndefined();
    expect(nativeAskResult(log(question, toolUse, structured, secondStructured), id, "prompt")).toBeUndefined();
    expect(nativeAskResult(log(question, toolUse, missingData), id, "prompt")).toBeUndefined();
  });

  test("ignores a subsequent string or text-block user turn descended from the answer", () => {
    const followUpString = { type: "user", uuid: "next-user", sessionId: id, parentUuid: "answer", message: { role: "user", content: "follow up" } };
    const followUpAnswer = { type: "assistant", uuid: "next-answer", sessionId: id, parentUuid: "next-user", message: { stop_reason: "end_turn", content: [{ type: "text", text: '{"ok":false}' }] } };
    expect(nativeAskResult(log(question, attachment, answer, followUpString, followUpAnswer), id, "prompt")).toEqual({
      stopReason: "end_turn",
      answer: '{"ok":true}',
    });
  });

  test("keeps missing, incomplete, branched and wrong-session logs unknown", () => {
    expect(nativeAskResult(log(question, attachment), id, "prompt")).toBeUndefined();
    expect(nativeAskResult(log(question, attachment, answer) + "{", id, "prompt")).toBeUndefined();
    expect(nativeAskResult(log(question, question, attachment, answer), id, "prompt")).toBeUndefined();
    expect(nativeAskResult(log(question, attachment, { ...attachment, uuid: "other" }, answer), id, "prompt")).toBeUndefined();
    expect(nativeAskResult(log(question, attachment, answer), "other", "prompt")).toBeUndefined();
    expect(nativeAskResult(log(question, attachment, { ...answer, message: { ...answer.message, stop_reason: "tool_use" } }), id, "prompt")).toBeUndefined();
    expect(nativeAskResult(log(question, attachment, { ...answer, sessionId: "other" }), id, "prompt")).toBeUndefined();
    expect(nativeAskResult(log(question, attachment, answer), id, "missing")).toBeUndefined();
  });
});

test("JSON parsing handles plain and fenced JSON", () => {
  expect(parseAnswerJson('{"a":1}')).toEqual({ a: 1 });
  expect(parseAnswerJson('Here:\n```json\n{"a":2}\n```')).toEqual({ a: 2 });
  expect(parseAnswerJson("no json")).toBeUndefined();
});
