import { expect, test } from "bun:test";

import { SessionCompacted } from "@niwa-labs/sessions/records";

import { compactionSeedOf } from "../src/index.ts";

test("compactionSeedOf returns the latest non-empty summary and skips boundary-only compactions", () => {
  const session = SessionCompacted.schema.parse({ session: "claude s1" }).session;
  const other = SessionCompacted.schema.parse({ session: "claude s2" }).session;

  // Boundary-only compactions yield undefined so agent falls back to transcript brief.
  expect(
    compactionSeedOf(
      [
        SessionCompacted.schema.parse({ session, trigger: "auto" }),
        SessionCompacted.schema.parse({ session, summary: "   ", trigger: "manual" }),
      ],
      session,
    ),
  ).toBeUndefined();

  // A newer boundary-only compaction does not mask an earlier compaction with a summary.
  expect(
    compactionSeedOf(
      [
        SessionCompacted.schema.parse({ session, summary: "First summary", trigger: "auto" }),
        SessionCompacted.schema.parse({ session: other, summary: "Other session summary" }),
        SessionCompacted.schema.parse({ session, trigger: "overflow", tokensBefore: 120_000, tokensAfter: 20_000 }),
      ],
      session,
    ),
  ).toBe("First summary");

  // When multiple compactions have summaries, the latest one wins.
  expect(
    compactionSeedOf(
      [
        SessionCompacted.schema.parse({ session, summary: "Older summary" }),
        SessionCompacted.schema.parse({ session, summary: "Latest summary", tokensBefore: 90_000, tokensAfter: 15_000 }),
      ],
      session,
    ),
  ).toBe("Latest summary");
});
