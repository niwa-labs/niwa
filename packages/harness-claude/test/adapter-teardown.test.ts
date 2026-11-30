import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { spawnAgent, stopProcessGroup } from "@niwa-labs/sandbox";

const adapterEntry = fileURLToPath(new URL("../src/code/acp/adapter.ts", import.meta.url));

test("Claude ACP adapter exits promptly on stdin EOF instead of leaking as an orphan", async () => {
  const child = await spawnAgent({
    harness: "claude-code",
    program: process.execPath,
    args: [adapterEntry],
    detached: true,
  });
  try {
    // Give the adapter a moment to finish top-level import and start listening on stdin.
    await Bun.sleep(250);
    expect(child.exitCode).toBeNull();

    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    // Simulate parent death by closing stdin without sending SIGTERM.
    child.stdin.end();

    const outcome = await Promise.race([
      closed,
      Bun.sleep(3_000).then(() => "timed-out" as const),
    ]);
    expect(outcome).not.toBe("timed-out");
  } finally {
    await stopProcessGroup(child, { graceMs: 500 });
  }
});
