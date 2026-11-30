import { describe, expect, test } from "bun:test";
import { nativeAskResult } from "../../src/code/acp/native-ask-result.ts";
import { parseAnswerJson, promptUuid, receiptMeta } from "../../src/code/acp/receipts.ts";

import { finalSegmentOf } from "../../src/code/acp/answer-segment.ts";

const id = "session";
const question = { type: "user", uuid: "prompt", sessionId: id, parentUuid: null };
const attachment = { type: "attachment", uuid: "attachment", sessionId: id, parentUuid: "prompt" };
const answer = { type: "assistant", uuid: "answer", sessionId: id, parentUuid: "attachment", message: { stop_reason: "end_turn", content: [{ type: "text", text: '{"ok":true}' }] } };
const log = (...records: unknown[]) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";

describe("native question recovery", () => {
  test("uses a stable UUID in the ACP metadata", () => {
    expect(promptUuid("operation#0")).toBe(promptUuid("operation#0"));
    expect(promptUuid("operation#0")).not.toBe(promptUuid("operation#1"));
    expect(receiptMeta("operation#0").niwa.promptUuid).toBe(promptUuid("operation#0"));
  });

  test("finds an answer through the native parent chain", () => {
    expect(nativeAskResult(log(question, attachment, answer), id, "prompt")).toEqual({ stopReason: "end_turn", answer: '{"ok":true}' });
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

test("final answer segments and JSON parsing remain available", () => {
  expect(finalSegmentOf("before after ", [0, 6])).toBe("after");
  expect(parseAnswerJson('{"a":1}')).toEqual({ a: 1 });
  expect(parseAnswerJson('Here:\n```json\n{"a":2}\n```')).toEqual({ a: 2 });
  expect(parseAnswerJson("no json")).toBeUndefined();
});
