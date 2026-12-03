import { expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { harnessId, promptFromText, sessionId } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { claudeCodeControl } from "../src/code/control.ts";
import { ClaudeSdkControl } from "../src/sdk/control.ts";
import { StartupDiagnostics } from "../src/startup-diagnostics.ts";

const PRIVATE = "synthetic-token-env-and-conversation";

test("StartupDiagnostics classifies split stderr chunks and ignores arbitrary private text", () => {
  const diagnostics = new StartupDiagnostics();
  diagnostics.stderr("operation not ");
  diagnostics.stderr(`permitted: ${PRIVATE}`);
  diagnostics.error(`unknown flag ${PRIVATE}`);
  const summary = diagnostics.describe("Claude SDK query failed before system/init");
  expect(summary).toBe("Claude SDK query failed before system/init: permission denied, unsupported command-line option");
  expect(summary).not.toContain(PRIVATE);
});

for (const kind of ["claudeCodeControl", "ClaudeSdkControl"] as const) {
  test(`${kind} start and cold resume report a safe diagnosis when the configured executable exits early`, async () => {
    const dir = await tempDir("claude-startup");
    const home = join(dir, ".claude");
    const executable = join(dir, "fake-claude");
    await mkdir(home);
    await writeFile(executable, `#!/bin/sh\nprintf '%s\\n' 'operation not permitted: ${PRIVATE}' >&2\nexit 19\n`, { mode: 0o755 });
    const harness = harnessId("claude-startup");
    const control = kind === "claudeCodeControl"
      ? claudeCodeControl({ harness, home, executable, callTimeoutMs: 5_000 })
      : new ClaudeSdkControl({ harness, home, executable, startTimeoutMs: 5_000 });
    try {
      const startFailure = await control.start({
        cwd: dir,
        env: { HOME: dir },
        prompt: promptFromText(PRIVATE),
      }).catch((error: unknown) => error);
      expect(startFailure).toBeInstanceOf(Error);
      const startMessage = String(startFailure);
      expect(startMessage).not.toContain(PRIVATE);
      expect(startMessage).toContain("permission denied");
      expect(startMessage).toContain("before system/init");
      expect(startMessage).toContain("exit 19");

      // Promptless cold resume against a broken binary fails immediately with the same safe diagnostics.
      const resumeFailure = await control.resume(sessionId(harness, "cold-broken"), {
        cwd: dir,
        env: { HOME: dir },
      }).catch((error: unknown) => error);
      expect(resumeFailure).toBeInstanceOf(Error);
      const resumeMessage = String(resumeFailure);
      expect(resumeMessage).not.toContain(PRIVATE);
      expect(resumeMessage).toContain("permission denied");
      expect(resumeMessage).toContain("before system/init");
      expect(resumeMessage).toContain("exit 19");
    } finally {
      await control.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
