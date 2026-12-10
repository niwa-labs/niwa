import { expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { controlConformance, readingConformance } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { AGY_CAPABILITIES, AGY_HARNESS, FAKE_AGY, agy, writeAgyFixtures } from "../src/index.ts";

test("Antigravity reading conforms over native transcript fixtures", async () => {
  const report = await readingConformance("agy", (home) => {
    const { instance, reading } = agy({ id: AGY_HARNESS, home });
    return { instance, reading: reading! };
  }, writeAgyFixtures)();
  expect(report.results.filter(({ passed }) => !passed)).toEqual([]);
  expect(report.passed).toBe(true);
});

test("Antigravity control conforms against its ACP dialect", async () => {
  const root = await tempDir("agy-conformance");
  const binary = join(root, "agy");
  const log = join(root, "wire");
  await writeFile(binary, FAKE_AGY.replaceAll("@LOG@", log).replaceAll("@STOP@", join(root, "stop")), { mode: 0o755 });
  const { instance, control } = agy({ binary, home: join(root, "state") });
  if (!control) throw new Error("the kind has no control side");
  try {
    const report = await controlConformance("agy", {
      instance,
      control: { ...control, start: (plan) => control.start({ cwd: root, ...plan }) },
      declared: AGY_CAPABILITIES,
      dispatched: async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).length,
    })();
    expect(report.results.filter(({ passed }) => !passed)).toEqual([]);
    expect(report.passed).toBe(true);
  } finally {
    await (control as ReturnType<typeof import("../src/control.ts").agyControl>).dispose();
    await rm(root, { recursive: true, force: true });
  }
});
