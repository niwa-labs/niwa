import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_KEEP_RELEASES, keepCountFromEnv, pruneReleases } from "./install-client.ts";

describe("install-client release retention", () => {
  test("keepCountFromEnv parses positive integers and falls back on invalid values", () => {
    expect(keepCountFromEnv({})).toBe(DEFAULT_KEEP_RELEASES);
    expect(keepCountFromEnv({ NIWA_CLIENT_KEEP: "4" })).toBe(4);
    expect(keepCountFromEnv({ NIWA_CLIENT_KEEP: "1" })).toBe(1);
    expect(keepCountFromEnv({ NIWA_CLIENT_KEEP: "0" })).toBe(DEFAULT_KEEP_RELEASES);
    expect(keepCountFromEnv({ NIWA_CLIENT_KEEP: "-2" })).toBe(DEFAULT_KEEP_RELEASES);
    expect(keepCountFromEnv({ NIWA_CLIENT_KEEP: "abc" })).toBe(DEFAULT_KEEP_RELEASES);
  });

  test("pruneReleases keeps the active release plus newest rollbacks and leaves non-release entries untouched", () => {
    const store = mkdtempSync(join(tmpdir(), "niwa-prune-test-"));
    try {
      const names = ["release-old1", "release-old2", "release-prev", "release-active"];
      names.forEach((name, idx) => {
        const dir = join(store, name);
        mkdirSync(dir);
        const at = new Date(1_700_000_000_000 + idx * 10_000);
        utimesSync(dir, at, at);
      });
      // Non-release sibling folder and file must never be removed.
      mkdirSync(join(store, "custom-notes"));
      writeFileSync(join(store, "release-file-not-dir"), "keep");

      const removed = pruneReleases(store, "release-active", 2);
      expect(removed.sort()).toEqual(["release-old1", "release-old2"]);
      expect(readdirSync(store).sort()).toEqual([
        "custom-notes",
        "release-active",
        "release-file-not-dir",
        "release-prev",
      ]);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });

  test("pruneReleases always retains the active release even if its mtime is older than siblings", () => {
    const store = mkdtempSync(join(tmpdir(), "niwa-prune-rollback-"));
    try {
      const oldest = join(store, "release-rollback");
      const mid = join(store, "release-mid");
      const newest = join(store, "release-newest");
      for (const dir of [oldest, mid, newest]) mkdirSync(dir);
      utimesSync(oldest, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
      utimesSync(mid, new Date(1_700_000_010_000), new Date(1_700_000_010_000));
      utimesSync(newest, new Date(1_700_000_020_000), new Date(1_700_000_020_000));

      const removed = pruneReleases(store, "release-rollback", 2);
      expect(removed).toEqual(["release-mid"]);
      expect(readdirSync(store).sort()).toEqual(["release-newest", "release-rollback"]);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });

  test("pruneReleases ignores non-release active names", () => {
    const store = mkdtempSync(join(tmpdir(), "niwa-prune-nonrel-"));
    try {
      mkdirSync(join(store, "release-a"));
      mkdirSync(join(store, "release-b"));
      mkdirSync(join(store, "release-c"));
      expect(pruneReleases(store, "checkout", 1)).toEqual([]);
      expect(readdirSync(store).sort()).toEqual(["release-a", "release-b", "release-c"]);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });
});
