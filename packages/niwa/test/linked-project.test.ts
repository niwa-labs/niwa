import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("linked project admission and kernel confinement under an isolated home", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "niwa-linked-")));
  try {
    // homedir() is process-wide. Never put a fixture in the developer's Codex home.
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/linked-project.ts")], {
      cwd: home, env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
      stderr: "pipe", stdout: "inherit",
    });
    const error = await new Response(child.stderr).text();
    expect(await child.exited, error).toBe(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
