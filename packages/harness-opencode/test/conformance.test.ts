// The OpenCode reading side passes the conformance suite directly over its Bun SQLite fixtures.

import { expect, test } from "bun:test";

import { harnessKind, machineId, readingConformance } from "@niwa-labs/harness";
import type { ConformanceSides, Harness } from "@niwa-labs/harness";

import { FIXTURE_HARNESS, fixtureHomeOf, writeOpencodeFixtures } from "./fixtures/opencode-fixtures.ts";
import { OpenCodeReading } from "../src/reading.ts";

function open(dir: string): ConformanceSides {
  const home = fixtureHomeOf(dir);
  const instance: Harness = {
    id: FIXTURE_HARNESS,
    kind: harnessKind("opencode"),
    machine: machineId("machine-1"),
    home,
    sides: { reading: { list: true, read: true, watch: false } },
  };
  return {
    instance,
    reading: new OpenCodeReading({ harness: FIXTURE_HARNESS, home }),
  };
}

test("opencode passes the reading conformance suite", async () => {
  const report = await readingConformance("opencode", open, writeOpencodeFixtures)();
  expect(
    report.results
      .filter((result) => !result.passed)
      .map((result) => `${result.name}: ${result.detail ?? ""}`),
  ).toEqual([]);
  expect(report.results.length).toBeGreaterThan(40);
});
