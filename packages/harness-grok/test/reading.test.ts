import { describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { harnessId, machineId, readingConformance } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { GROK_HARNESS, GrokReading, grokKind, grokSides, writeGrokFixtures } from "../src/index.ts";

describe("GrokReading", () => {
  test("passes Niwa readingConformance suite", async () => {
    const harness = harnessId(GROK_HARNESS);
    const machine = machineId("m-1");
    const report = await readingConformance(
      "grok",
      (home) => ({
        instance: {
          id: harness,
          kind: grokKind.kind,
          machine,
          home,
          sides: grokSides,
        },
        reading: new GrokReading(harness, { home }),
      }),
      writeGrokFixtures,
    )();
    const failed = report.results.filter((r) => !r.passed);
    expect(failed.map((r) => `${r.name}: ${r.detail ?? ""}`)).toEqual([]);
    expect(report.passed).toBe(true);
  });

  test("filters sessions by cwd, natives, and since, and reanchors when rewritten", async () => {
    const home = await tempDir("grok-reading-test");
    const harness = harnessId("grok-read");
    try {
      const cwdA = join(home, "proj-a");
      const cwdB = join(home, "proj-b");
      await mkdir(cwdA, { recursive: true });
      await mkdir(cwdB, { recursive: true });

      const dirA = join(home, "sessions", encodeURIComponent(cwdA), "sess-a");
      const dirB = join(home, "sessions", encodeURIComponent(cwdB), "sess-b");
      await mkdir(dirA, { recursive: true });
      await mkdir(dirB, { recursive: true });

      await writeFile(
        join(dirA, "summary.json"),
        JSON.stringify({
          info: { id: "sess-a", cwd: cwdA },
          created_at: "2026-11-29T00:00:00Z",
          updated_at: "2026-11-30T00:00:00Z",
          generated_title: "Project A work",
          current_model_id: "grok-4.6",
        }),
      );
      await writeFile(
        join(dirA, "updates.jsonl"),
        `${JSON.stringify({
          timestamp: 1794443700,
          method: "session/update",
          params: {
            sessionId: "sess-a",
            update: {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: "<system-reminder>note</system-reminder> Hello A" },
            },
          },
        })}\n`,
      );
      await writeFile(
        join(dirB, "summary.json"),
        JSON.stringify({
          info: { id: "sess-b", cwd: cwdB },
          created_at: "2026-11-20T00:00:00Z",
          updated_at: "2026-11-21T00:00:00Z",
          generated_title: "Project B work",
          current_model_id: "grok-4.5",
        }),
      );

      const reading = new GrokReading(harness, { home });

      const byCwd = [];
      for await (const info of reading.list({ cwd: cwdA })) byCwd.push(info);
      expect(byCwd).toHaveLength(1);
      expect(byCwd[0]?.title).toBe("Project A work");

      const byNative = [];
      for await (const info of reading.list({ natives: ["sess-b"] })) byNative.push(info);
      expect(byNative).toHaveLength(1);
      expect(byNative[0]?.id.native).toBe("sess-b" as (typeof byNative)[0]["id"]["native"]);

      const records = [];
      for await (const rec of reading.read(byCwd[0]!.id)) records.push(rec);
      expect(records).toHaveLength(1);
      expect(records[0]?.kind).toBe("user");
      if (records[0]?.kind === "user") {
        expect(records[0].inserted).toHaveLength(1);
      }

      // Rewrite updates.jsonl completely and ensure reading from old locator reanchors.
      await writeFile(
        join(dirA, "updates.jsonl"),
        `${JSON.stringify({
          timestamp: 1794443999,
          method: "session/update",
          params: {
            sessionId: "sess-a",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Rewritten" },
            },
          },
        })}\n`,
      );
      const afterRewrite = [];
      for await (const rec of reading.read(byCwd[0]!.id, records[0]!.locator)) afterRewrite.push(rec);
      expect(afterRewrite).toHaveLength(1);
      expect(afterRewrite[0]?.reanchored).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("maps plan updates to checklists, marks Grok bookkeeping updates as metadata, and keeps unfamiliar updates visible", async () => {
    const home = await tempDir("grok-reading-meta");
    const harness = harnessId("grok-read");
    try {
      const cwd = join(home, "proj");
      const dir = join(home, "sessions", encodeURIComponent(cwd), "sess-meta");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "summary.json"), JSON.stringify({ info: { id: "sess-meta", cwd } }));
      const lines = [
        {
          timestamp: 1794443700,
          method: "session/update",
          params: {
            sessionId: "sess-meta",
            update: {
              sessionUpdate: "plan",
              entries: [
                { content: "Inspect", status: "completed" },
                { content: "Implement", status: "in_progress" },
                { content: "Verify", status: "pending" },
                { content: "Skip", status: "cancelled" },
              ],
            },
          },
        },
        ...["background_tasks", "task_backgrounded", "task_completed", "session_recap", "image_dropped", "compaction_checkpoint"].map(
          (sessionUpdate, idx) => ({
            timestamp: 1794443701 + idx,
            method: "_x.ai/session/update",
            params: { sessionId: "sess-meta", update: { sessionUpdate } },
          }),
        ),
        {
          timestamp: 1794443710,
          method: "_x.ai/session/update",
          params: { sessionId: "sess-meta", update: { sessionUpdate: "brand_new_unfamiliar_event" } },
        },
      ];
      await writeFile(join(dir, "updates.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

      const reading = new GrokReading(harness, { home });
      const records = [];
      for await (const rec of reading.read({ harness, native: "sess-meta" as never })) records.push(rec);
      expect(records.map((r) => (r.kind === "unknown" && r.metadata ? "metadata" : r.kind))).toEqual([
        "checklist",
        "metadata",
        "metadata",
        "metadata",
        "metadata",
        "metadata",
        "metadata",
        "unknown",
      ]);
      expect(records[0]).toMatchObject({
        kind: "checklist",
        items: [
          { text: "Inspect", state: "done" },
          { text: "Implement", state: "active" },
          { text: "Verify", state: "pending" },
        ],
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
