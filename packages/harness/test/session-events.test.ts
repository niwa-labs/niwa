import { describe, expect, test } from "bun:test";

import {
  LifeEventSchema,
  LocatorSchema,
  ProtocolNameSchema,
  SessionEventSchema,
  SessionRecordSchema,
  StoredSessionEventSchema,
  ToolSummarySchema,
  VariantNameSchema,
  harnessId,
  modelName,
  sessionId,
  toolSummary,
  unknownVariantSigns,
} from "@niwa-labs/harness";
import type { SessionEvent, SessionRecord, StoredSessionEvent } from "@niwa-labs/harness";

// Compile-time proof that every offline SessionRecord / StoredSessionEvent is directly a SessionEvent.
const _recordIsEvent: SessionRecord extends SessionEvent ? true : never = true;
const _storedIsEvent: StoredSessionEvent extends SessionEvent ? true : never = true;
void _recordIsEvent;
void _storedIsEvent;

describe("unified SessionEvent superset", () => {
  test("LifeEventSchema and SessionEventSchema are the same schema and StoredSessionEventSchema matches SessionRecordSchema", () => {
    expect(LifeEventSchema).toBe(SessionEventSchema);
    expect(StoredSessionEventSchema).toBe(SessionRecordSchema);
  });

  test("validates unified compaction and unknown events from both live and offline sources", () => {
    const liveCompaction = SessionEventSchema.parse({
      kind: "compaction",
      at: 1000,
      trigger: "auto",
      tokensBefore: 100_000,
      tokensAfter: 14_000,
    });
    expect(liveCompaction).toEqual({
      kind: "compaction",
      at: 1000,
      trigger: "auto",
      tokensBefore: 100_000,
      tokensAfter: 14_000,
    });

    const offlineCompaction = StoredSessionEventSchema.parse({
      kind: "compaction",
      summary: "Condensed earlier turns",
      locator: LocatorSchema.parse("line:4"),
      at: 1200,
    });
    expect(SessionEventSchema.safeParse(offlineCompaction).success).toBe(true);

    const [liveUnknown, liveActivity] = unknownVariantSigns(
      2000,
      ProtocolNameSchema.parse("test-proto"),
      VariantNameSchema.parse("novel/event"),
      { type: "novel/event", ok: true },
    );
    expect(liveUnknown).toEqual({
      kind: "unknown",
      at: 2000,
      protocol: ProtocolNameSchema.parse("test-proto"),
      variant: VariantNameSchema.parse("novel/event"),
      raw: { type: "novel/event", ok: true },
    });
    expect(liveActivity).toEqual({ kind: "activity", at: 2000, detail: "novel/event" });

    const offlineUnknown = StoredSessionEventSchema.parse({
      kind: "unknown",
      raw: { custom: 1 },
      metadata: true,
      locator: LocatorSchema.parse("line:5"),
    });
    expect(SessionEventSchema.safeParse(offlineUnknown).success).toBe(true);
  });

  test("honestly omits optional tool-call and tool-result fields when a live CLI does not expose them", () => {
    const minimalCall = SessionEventSchema.parse({
      kind: "tool-call",
      at: 500,
      name: "Bash",
      category: "shell",
    });
    expect(minimalCall).toEqual({
      kind: "tool-call",
      at: 500,
      name: "Bash",
      category: "shell",
    });
    expect("callId" in minimalCall).toBe(false);
    expect("target" in minimalCall).toBe(false);
    expect("input" in minimalCall).toBe(false);

    const minimalResult = SessionEventSchema.parse({
      kind: "tool-result",
      at: 510,
      ok: true,
    });
    expect(minimalResult).toEqual({
      kind: "tool-result",
      at: 510,
      ok: true,
    });
    expect("callId" in minimalResult).toBe(false);
    expect("output" in minimalResult).toBe(false);
  });

  test("one handler and toolSummary produce identical counts across live SessionEvents and offline SessionRecords", () => {
    const liveStream: SessionEvent[] = [
      { kind: "model", model: modelName("claude-sonnet-4-6") },
      { kind: "turn-started", turn: 1, at: 10 },
      { kind: "tool-call", at: 11, callId: "c1", name: "Read", category: "read", target: "README.md" },
      { kind: "tool-result", at: 12, callId: "c1", name: "Read", category: "read", ok: true, output: "ok" },
      { kind: "tool-call", at: 13, callId: "c2", name: "Bash", category: "shell", target: "bun test" },
      { kind: "tool-result", at: 14, callId: "c2", name: "Bash", category: "shell", ok: false, output: "exit 1" },
      { kind: "tool-call", at: 15, name: "Read", category: "read", target: "src/index.ts" },
      { kind: "tool-result", at: 16, name: "Read", category: "read", ok: true },
      { kind: "turn-ended", turn: 1, at: 20, outcome: "completed" },
    ];

    const offlineRecords: SessionRecord[] = [
      StoredSessionEventSchema.parse({ kind: "user", text: "check tests", locator: "l1", at: 10 }),
      StoredSessionEventSchema.parse({ kind: "tool-call", callId: "c1", name: "Read", category: "read", target: "README.md", locator: "l2", at: 11 }),
      StoredSessionEventSchema.parse({ kind: "tool-result", callId: "c1", name: "Read", ok: true, output: "ok", locator: "l3", at: 12 }),
      StoredSessionEventSchema.parse({ kind: "tool-call", callId: "c2", name: "Bash", category: "shell", target: "bun test", locator: "l4", at: 13 }),
      StoredSessionEventSchema.parse({ kind: "tool-result", callId: "c2", name: "Bash", ok: false, output: "exit 1", locator: "l5", at: 14 }),
      StoredSessionEventSchema.parse({ kind: "tool-call", callId: "c3", name: "Read", category: "read", target: "src/index.ts", locator: "l6", at: 15 }),
      StoredSessionEventSchema.parse({ kind: "tool-result", callId: "c3", name: "Read", ok: true, locator: "l7", at: 16 }),
      StoredSessionEventSchema.parse({ kind: "nested", child: sessionId(harnessId("claude"), "child-1"), locator: "l8", at: 17 }),
    ];

    // Single post-processing counter accepting SessionEvent works on both live and offline inputs.
    const countCategories = (events: Iterable<SessionEvent>) => {
      const counts: Record<string, number> = {};
      for (const event of events) {
        if (event.kind === "tool-call") counts[event.category] = (counts[event.category] ?? 0) + 1;
      }
      return counts;
    };

    expect(countCategories(liveStream)).toEqual({ read: 2, shell: 1 });
    expect(countCategories(offlineRecords)).toEqual({ read: 2, shell: 1 });

    const liveSummary = toolSummary(liveStream);
    const offlineSummary = toolSummary(offlineRecords);
    expect(ToolSummarySchema.parse(liveSummary)).toEqual({
      total: 3,
      byCategory: { read: 2, shell: 1 },
      byName: { Read: 2, Bash: 1 },
      results: { total: 3, succeeded: 2, failed: 1 },
    });
    expect(offlineSummary).toEqual(liveSummary);
  });

  test("tool-call, tool-result, and assistant events accept optional round and response metadata", () => {
    const call = SessionEventSchema.parse({
      kind: "tool-call",
      at: 100,
      callId: "call-1",
      roundId: "resp-1",
      responseId: "msg_01",
      roundOrdinal: 1,
      name: "Read",
      category: "read",
    });
    expect(call).toMatchObject({ roundId: "resp-1", responseId: "msg_01", roundOrdinal: 1 });

    const result = SessionEventSchema.parse({
      kind: "tool-result",
      at: 110,
      callId: "call-1",
      roundId: "resp-1",
      responseId: "msg_01",
      roundOrdinal: 1,
      ok: true,
    });
    expect(result).toMatchObject({ roundId: "resp-1", responseId: "msg_01", roundOrdinal: 1 });

    const assistant = SessionEventSchema.parse({
      kind: "assistant",
      at: 120,
      text: "Done.",
      roundId: "resp-2",
      responseId: "msg_02",
      roundOrdinal: 2,
      final: true,
    });
    expect(assistant).toMatchObject({ roundId: "resp-2", responseId: "msg_02", roundOrdinal: 2, final: true });

    const stored = StoredSessionEventSchema.parse({
      kind: "tool-call",
      callId: "call-1",
      roundId: "resp-1",
      responseId: "msg_01",
      roundOrdinal: 1,
      name: "Read",
      category: "read",
      locator: "line:1",
    });
    expect(stored).toMatchObject({ roundId: "resp-1", responseId: "msg_01", roundOrdinal: 1 });

    expect(
      SessionEventSchema.safeParse({
        kind: "tool-call",
        name: "Read",
        category: "read",
        roundOrdinal: 0,
      }).success,
    ).toBe(false);
    expect(
      SessionEventSchema.safeParse({
        kind: "tool-result",
        roundId: "",
      }).success,
    ).toBe(false);
  });
});
