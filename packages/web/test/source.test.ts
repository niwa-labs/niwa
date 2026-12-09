import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";
import type { StoredRecord } from "@niwa-labs/core";
import type { NiwaApi } from "@niwa-labs/client";

import { runSource, workflowSource } from "../src/source.ts";

const dirs: string[] = [];

function tempScript(name: string, content: string): { path: string; hash: string } {
  const dir = mkdtempSync(join(tmpdir(), "niwa-web-source-"));
  dirs.push(dir);
  const path = join(dir, name);
  writeFileSync(path, content, "utf8");
  const hash = createHash("sha256").update(content).digest("hex");
  return { path, hash };
}

function fakeApi(record?: Partial<StoredRecord>, workflowEntity?: unknown): NiwaApi {
  return {
    records: {
      read: async () => (record ? [record as StoredRecord] : []),
    },
    call: async (name: string) => {
      if (name === "workflow.get" && workflowEntity !== undefined) return workflowEntity;
      throw new Error(`unexpected action ${name}`);
    },
  } as unknown as NiwaApi;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("runSource returns verified source when workflow.run.started is emitted by host or workflow handler", async () => {
  const script = tempScript("demo.ts", "export default workflow({}, async () => 'ok');\n");
  for (const actor of [
    { kind: "host" } satisfies StoredRecord["actor"],
    { kind: "handler", handler: "workflow/run" } satisfies StoredRecord["actor"],
  ]) {
    const api = fakeApi({
      seq: 42 as StoredRecord["seq"],
      type: "workflow.run.started" as StoredRecord["type"],
      actor,
      data: { file: script.path, hash: script.hash },
    });
    expect(await runSource(api, 42)).toBe("export default workflow({}, async () => 'ok');\n");
  }
});

test("runSource refuses untrusted client actors and hash mismatches", async () => {
  const script = tempScript("demo.ts", "export default 1;\n");
  const clientApi = fakeApi({
    seq: 7 as StoredRecord["seq"],
    type: "workflow.run.started" as StoredRecord["type"],
    actor: { kind: "client", id: "untrusted" } as StoredRecord["actor"],
    data: { file: script.path, hash: script.hash },
  });
  expect(await runSource(clientApi, 7)).toBeUndefined();

  const mismatchApi = fakeApi({
    seq: 8 as StoredRecord["seq"],
    type: "workflow.run.started" as StoredRecord["type"],
    actor: { kind: "host" },
    data: { file: script.path, hash: "0".repeat(64) },
  });
  expect(await runSource(mismatchApi, 8)).toBeUndefined();
});

test("workflowSource returns stored code for latest or explicit version", async () => {
  const v1 = tempScript("v1.ts", "export const v = 1;\n");
  const v2 = tempScript("v2.ts", "export const v = 2;\n");
  const api = fakeApi(undefined, {
    id: "wf-abc123",
    versions: [
      { version: "a".repeat(64), file: v1.path, stored: v1.path },
      { version: "b".repeat(64), file: v2.path, stored: v2.path },
    ],
  });
  expect(await workflowSource(api, "wf-abc123")).toBe("export const v = 2;\n");
  expect(await workflowSource(api, "wf-abc123", "a".repeat(64))).toBe("export const v = 1;\n");
  expect(await workflowSource(api, "wf-abc123", "c".repeat(64))).toBeUndefined();
});

test("runSource verifies single-file closure hashes and stored multi-file workflow closures", async () => {
  const single = tempScript("solo.ts", "export default workflow({}, async () => 1);\n");
  const singleClosureHash = createHash("sha256")
    .update("solo.ts\0")
    .update("export default workflow({}, async () => 1);\n")
    .update("\0")
    .digest("hex");
  const singleApi = fakeApi({
    seq: 11 as StoredRecord["seq"],
    type: "workflow.run.started" as StoredRecord["type"],
    actor: { kind: "host" },
    data: { file: single.path, hash: singleClosureHash },
  });
  expect(await runSource(singleApi, 11)).toBe("export default workflow({}, async () => 1);\n");

  // Multi-file stored closure with sibling `<hash>.json` manifest
  const root = mkdtempSync(join(tmpdir(), "niwa-web-closure-"));
  dirs.push(root);
  const entryText = "import { helper } from './lib/h.ts';\nexport default helper;\n";
  const helperText = "export const helper = 42;\n";
  const closureHash = createHash("sha256")
    .update("entry.ts\0").update(entryText).update("\0")
    .update("lib/h.ts\0").update(helperText).update("\0")
    .digest("hex");
  const versionDir = join(root, closureHash);
  mkdirSync(join(versionDir, "lib"), { recursive: true });
  const entryFile = join(versionDir, "entry.ts");
  writeFileSync(entryFile, entryText, "utf8");
  writeFileSync(join(versionDir, "lib", "h.ts"), helperText, "utf8");
  writeFileSync(
    `${versionDir}.json`,
    JSON.stringify({
      entry: "entry.ts",
      files: {
        "entry.ts": createHash("sha256").update(entryText).digest("hex"),
        "lib/h.ts": createHash("sha256").update(helperText).digest("hex"),
      },
    }),
    "utf8",
  );
  const multiApi = fakeApi({
    seq: 12 as StoredRecord["seq"],
    type: "workflow.run.started" as StoredRecord["type"],
    actor: { kind: "host" },
    data: { file: entryFile, hash: closureHash },
  });
  expect(await runSource(multiApi, 12)).toBe(entryText);
});
