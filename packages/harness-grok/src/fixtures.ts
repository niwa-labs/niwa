/**
 * Synthetic Grok Build session fixtures for Niwa's `readingConformance` suite.
 */

import { appendFile, chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { harnessId, sessionId } from "@niwa-labs/harness";
import type { FixtureResult, FixtureWriter } from "@niwa-labs/harness";

/** The harness id the conformance fixtures are written for. */
export const GROK_HARNESS = "grok";

const GROK_HARNESS_ID = harnessId(GROK_HARNESS);

export const writeGrokFixtures: FixtureWriter = async (home, scenario): Promise<FixtureResult> => {
  const cwd = "/tmp/grok-conformance";
  const native = `019a0000-0000-7000-8000-00000000000${scenario.length}`;
  const sessionDir = join(home, "sessions", encodeURIComponent(cwd), native);
  await mkdir(sessionDir, { recursive: true });

  const summaryPath = join(sessionDir, "summary.json");
  const updatesPath = join(sessionDir, "updates.jsonl");

  await writeFile(
    summaryPath,
    JSON.stringify(
      {
        info: { id: native, cwd },
        created_at: "2026-11-30T00:00:00Z",
        updated_at: "2026-11-30T00:01:00Z",
        generated_title: `Fixture ${scenario}`,
        current_model_id: "grok-4.6",
      },
      null,
      2,
    ),
  );

  const line = (ts: number, method: string, update: Record<string, unknown>) =>
    JSON.stringify({ timestamp: ts, method, params: { sessionId: native, update } });

  const baseLines = [
    line(1794443700, "session/update", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "Hello Grok" },
    }),
    line(1794443701, "session/update", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Thinking through the request." },
    }),
    line(1794443702, "session/update", {
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "read_file",
      rawInput: { path: "README.md" },
    }),
    line(1794443703, "session/update", {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      title: "read_file",
      status: "completed",
      rawOutput: { content: "# README" },
    }),
    line(1794443704, "session/update", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Done." },
    }),
  ];

  let childNative: string | undefined;
  let summaryText: string | undefined;
  let finish: (() => Promise<void>) | undefined;

  if (scenario === "nested") {
    childNative = "019a0000-0000-7000-8000-cccccccccccc";
    baseLines.push(
      line(1794443705, "_x.ai/session/update", {
        sessionUpdate: "subagent_spawned",
        subagent_id: "sub-1",
        child_session_id: childNative,
        description: "helper",
      }),
    );
  } else if (scenario === "compaction") {
    summaryText = "Compacted earlier turns into a concise summary.";
    baseLines.push(
      line(1794443705, "_x.ai/session/update", {
        sessionUpdate: "auto_compact_completed",
        tokens_before: 120000,
        tokens_after: 18000,
        summary_preview: summaryText,
      }),
    );
  } else if (scenario === "broken") {
    baseLines.push(
      line(1794443705, "_x.ai/session/update", {
        sessionUpdate: "future_unfamiliar_event",
        payload: { version: 99 },
      }),
    );
  }

  if (scenario === "running") {
    const finalLine = line(1794443705, "session/update", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Finished streaming." },
    });
    const half = finalLine.slice(0, Math.floor(finalLine.length / 2));
    const rest = finalLine.slice(half.length);
    await writeFile(updatesPath, `${baseLines.join("\n")}\n${half}`);
    finish = async () => {
      await appendFile(updatesPath, `${rest}\n`);
    };
  } else {
    await writeFile(updatesPath, `${baseLines.join("\n")}\n`);
  }

  return {
    session: sessionId(GROK_HARNESS_ID, native),
    ...(childNative === undefined ? {} : { child: sessionId(GROK_HARNESS_ID, childNative) }),
    ...(summaryText === undefined ? {} : { summary: summaryText }),
    ...(finish === undefined ? {} : { finish }),
    makeUnreadable: async () => {
      await chmod(updatesPath, 0o000);
    },
    remove: async () => {
      await chmod(updatesPath, 0o600).catch(() => undefined);
      await rm(sessionDir, { recursive: true, force: true });
    },
  };
};
