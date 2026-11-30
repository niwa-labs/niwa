import { describe, expect, test } from "bun:test";

import {
  ADMITTED,
  ControlCapabilitiesSchema,
  DelegationGetResultSchema,
  DelegationMessageResultSchema,
  DelegationStopResultSchema,
  DelegationTranscriptResultSchema,
  HarnessModelSchema,
  KindCapabilitiesSchema,
  LifeEventSchema,
  NO_INSERT,
  NO_READING,
  PromptAttachmentSchema,
  PromptSchema,
  UNSUPPORTED,
  Unsupported,
  VERIFIED,
  excessOf,
  harnessId,
  requireAttachments,
  sidesOf,
} from "../src/index.ts";

const HARNESS = harnessId("caps-harness");

describe("Wave 3A harness contracts", () => {
  test("PromptAttachmentSchema validates path, artifact, and base64 sources", () => {
    const pathAttachment = { kind: "image" as const, source: { path: "/tmp/shot.png" }, name: "shot.png" };
    const artifactAttachment = {
      kind: "file" as const,
      source: {
        artifact: {
          digest: `sha256:${"a".repeat(64)}`,
          size: 128,
          type: "text/plain",
        },
      },
    };
    const base64Attachment = {
      kind: "image" as const,
      source: { base64: "iVBORw0KGgo=", mime: "image/png" },
    };

    expect(PromptAttachmentSchema.parse(pathAttachment)).toEqual(pathAttachment);
    expect(PromptAttachmentSchema.parse(artifactAttachment)).toEqual(artifactAttachment);
    expect(PromptAttachmentSchema.parse(base64Attachment)).toEqual(base64Attachment);
    expect(PromptAttachmentSchema.safeParse({ kind: "video", source: { path: "/tmp/a.mp4" } }).success).toBe(false);
    expect(PromptAttachmentSchema.safeParse({ kind: "image", source: { base64: "abc" } }).success).toBe(false);
    expect(PromptAttachmentSchema.safeParse({ kind: "image", source: { path: "" } }).success).toBe(false);

    expect(
      PromptSchema.parse({
        sections: [{ id: "prompt", tier: "volatile", text: "describe this" }],
        attachments: [pathAttachment, base64Attachment],
      }).attachments,
    ).toEqual([pathAttachment, base64Attachment]);
  });

  test("LifeEventSchema accepts subagent lifecycle events", () => {
    for (const phase of ["started", "updated", "finished"] as const) {
      expect(
        LifeEventSchema.parse({
          kind: "subagent",
          at: 1_700_000_000_000,
          phase,
          childId: "child-1",
          parentCallId: "call-1",
          role: "reviewer",
          status: phase === "finished" ? "completed" : "running",
        }),
      ).toMatchObject({ kind: "subagent", phase, childId: "child-1" });
    }
    expect(LifeEventSchema.safeParse({ kind: "subagent", at: 1, phase: "started", childId: "" }).success).toBe(false);
    expect(LifeEventSchema.safeParse({ kind: "subagent", at: 1, phase: "cancelled", childId: "c1" }).success).toBe(false);
  });

  test("Delegation and HarnessModel schemas validate expected payloads", () => {
    expect(
      DelegationGetResultSchema.parse({
        snapshot: { schemaVersion: 1, rootSessionId: "root-1", members: [{ sessionId: "child-1", status: "running" }] },
      }).snapshot.rootSessionId,
    ).toBe("root-1");
    expect(
      DelegationStopResultSchema.parse({
        receipt: {
          schemaVersion: 1,
          rootSessionId: "root-1",
          targetSessionId: "child-1",
          stoppedSessionIds: ["child-1"],
          failedSessionIds: [],
        },
      }).receipt.stoppedSessionIds,
    ).toEqual(["child-1"]);
    expect(
      DelegationMessageResultSchema.parse({
        targetSessionId: "child-1",
        turnId: "turn-7",
        mode: "steered",
      }).mode,
    ).toBe("steered");
    expect(
      DelegationTranscriptResultSchema.parse({
        targetSessionId: "child-1",
        updates: [{ sessionUpdate: "agent_message_chunk" }],
        hasMore: true,
        nextCursor: "cursor-2",
      }).nextCursor,
    ).toBe("cursor-2");

    expect(
      HarnessModelSchema.parse({
        id: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        provider: "anthropic",
        contextWindow: 200_000,
        reasoning: true,
        default: true,
      }),
    ).toMatchObject({ id: "claude-sonnet-4-6", reasoning: true, default: true });
    expect(HarnessModelSchema.safeParse({ id: "", contextWindow: 0 }).success).toBe(false);
  });

  test("ControlDeclarationSchema, sidesOf, excessOf, and requireAttachments enforce attachment and delegation bounds", () => {
    const declared = KindCapabilitiesSchema.parse({
      reading: NO_READING,
      insert: NO_INSERT,
      control: {
        start: VERIFIED,
        resume: VERIFIED,
        send: VERIFIED,
        interrupt: VERIFIED,
        ask: VERIFIED,
        structuredOutput: UNSUPPORTED,
        launch: { model: VERIFIED, effort: ["low", "high"], modes: ["auto"] },
        tools: { niwaOnly: VERIFIED, allow: UNSUPPORTED },
        attachments: { image: VERIFIED, file: UNSUPPORTED },
        delegation: ADMITTED,
      },
    });
    const sides = sidesOf(declared);
    expect(sides.control?.attachments).toEqual({ image: true, file: false });
    expect(sides.control?.delegation).toBe(true);
    expect(ControlCapabilitiesSchema.parse(sides.control).attachments).toEqual({ image: true, file: false });

    const widened = {
      control: {
        ...sides.control!,
        attachments: { image: true, file: true },
      },
    };
    expect(excessOf(widened, declared, { reading: false, control: true, insert: false })).toEqual([
      "control.attachments.file",
    ]);

    const plainDeclared = KindCapabilitiesSchema.parse({
      reading: NO_READING,
      insert: NO_INSERT,
      control: {
        start: VERIFIED,
        resume: VERIFIED,
        send: VERIFIED,
        interrupt: VERIFIED,
        ask: VERIFIED,
        structuredOutput: UNSUPPORTED,
        launch: { model: UNSUPPORTED, effort: [], modes: ["auto"] },
        tools: { niwaOnly: UNSUPPORTED, allow: UNSUPPORTED },
      },
    });
    expect(sidesOf(plainDeclared).control?.attachments).toBeUndefined();
    expect(sidesOf(plainDeclared).control?.delegation).toBeUndefined();
    expect(
      excessOf(
        { control: { ...sidesOf(plainDeclared).control!, delegation: true } },
        plainDeclared,
        { reading: false, control: true, insert: false },
      ),
    ).toEqual(["control.delegation"]);

    expect(() =>
      requireAttachments(HARNESS, "start", { image: true, file: false }, [{ kind: "image", source: { path: "/a.png" } }]),
    ).not.toThrow();
    expect(() =>
      requireAttachments(HARNESS, "send", { image: true, file: false }, [{ kind: "file", source: { path: "/a.txt" } }]),
    ).toThrow(Unsupported);
    expect(() =>
      requireAttachments(HARNESS, "start", undefined, [{ kind: "image", source: { path: "/a.png" } }]),
    ).toThrow(Unsupported);
  });
});
