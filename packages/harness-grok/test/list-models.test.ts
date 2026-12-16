import { expect, test } from "bun:test";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Unavailable, harnessId, promptFromText } from "@niwa-labs/harness";
import { grokControl, parseGrokModelsOutput } from "../src/index.ts";

async function makeTempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function writeExecutable(path: string, content: string): Promise<void> {
  await writeFile(path, content, "utf8");
  await chmod(path, 0o755);
}

test("parseGrokModelsOutput parses CLI list, default markers, and configured default override", () => {
  const sample = [
    "You are logged in with grok.com.",
    "",
    "Default model: grok-4.6",
    "",
    "Available models:",
    "  * grok-4.6 (default)",
    "  - grok-4.5",
    "  - grok-4.5",
  ].join("\n");

  expect(parseGrokModelsOutput(sample)).toEqual([
    { id: "grok-4.6", provider: "xai", default: true },
    { id: "grok-4.5", provider: "xai" },
  ]);

  expect(parseGrokModelsOutput(sample, "grok-4.5")).toEqual([
    { id: "grok-4.6", provider: "xai" },
    { id: "grok-4.5", provider: "xai", default: true },
  ]);

  expect(parseGrokModelsOutput("No models here\n")).toEqual([]);
});

test("grokControl.listModels runs `<binary> models`, respects env/GROK_HOME, caches, and coalesces concurrent calls", async () => {
  const dir = await makeTempDir("niwa-grok-models");
  const home = join(dir, "grok-home");
  await mkdir(home, { recursive: true });
  const counterFile = join(dir, "calls.txt");
  const envFile = join(dir, "env.json");
  const scriptPath = join(dir, "fake-grok");

  await writeExecutable(
    scriptPath,
    `#!/usr/bin/env bun
import { appendFileSync, writeFileSync } from "node:fs";
if (process.argv[2] === "models") {
  appendFileSync(${JSON.stringify(counterFile)}, "call\\n");
  writeFileSync(${JSON.stringify(envFile)}, JSON.stringify({
    GROK_HOME: process.env.GROK_HOME,
    CUSTOM_FLAG: process.env.CUSTOM_FLAG,
  }));
  await Bun.sleep(25);
  console.log("You are logged in with grok.com.\\n\\nDefault model: grok-4.6\\n\\nAvailable models:\\n  * grok-4.6 (default)\\n  - grok-4.5");
  process.exit(0);
}
process.exit(1);
`,
  );

  const control = grokControl(
    { id: harnessId("grok-test"), home, binary: { path: scriptPath }, model: undefined },
    { env: { CUSTOM_FLAG: "yes" } },
  );

  try {
    const [a, b] = await Promise.all([control.listModels(), control.listModels()]);
    const expected = [
      { id: "grok-4.6", provider: "xai", default: true },
      { id: "grok-4.5", provider: "xai" },
    ];
    expect(a).toEqual(expected);
    expect(b).toEqual(expected);

    // Subsequent call hits the cache without spawning again.
    expect(await control.listModels()).toEqual(expected);
    const calls = (await readFile(counterFile, "utf8")).trim().split("\n");
    expect(calls.length).toBe(1);

    const capturedEnv = JSON.parse(await readFile(envFile, "utf8")) as Record<string, string>;
    expect(capturedEnv.GROK_HOME).toBe(await realpath(home));
    expect(capturedEnv.CUSTOM_FLAG).toBe("yes");
  } finally {
    await control.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("grokControl.listModels prefers live ACP session availableModels and throws Unavailable on errors or disposed state", async () => {
  const dir = await makeTempDir("niwa-grok-live-models");
  const home = join(dir, "grok-home");
  await mkdir(home, { recursive: true });

  // Fake binary serving both ACP stdio and failing `models` subcommand.
  const acpScript = join(dir, "fake-grok-acp");
  await writeExecutable(
    acpScript,
    `#!/usr/bin/env bun
import { createInterface } from "node:readline";
if (process.argv[2] === "models") {
  console.error("cli models failed");
  process.exit(2);
}
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
        _meta: {
          modelState: {
            currentModelId: "grok-4.6",
            availableModels: [
              { modelId: "grok-4.6", name: "Grok 4.6", _meta: { totalContextTokens: 256000, reasoningEfforts: ["low", "high"] } },
              { modelId: "grok-4.5", name: "Grok 4.5", _meta: { totalContextTokens: 128000, reasoningEfforts: [] } },
            ],
          },
        },
      },
    }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "grok-sess-1",
        configOptions: [{ id: "model", category: "model", currentValue: "grok-4.6", options: [{ value: "grok-4.6" }, { value: "grok-4.5" }] }],
      },
    }));
  } else if (msg.method === "session/set_config_option") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: [{ id: "model", category: "model", currentValue: msg.params.value, options: [{ value: "grok-4.6" }, { value: "grok-4.5" }] }],
      },
    }));
  } else if (msg.method === "session/close") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    process.exit(0);
  }
}
`,
  );

  const control = grokControl({ id: harnessId("grok-acp"), home, binary: { path: acpScript }, model: "grok-4.5" });

  try {
    // Before any live session, failing `<binary> models` surfaces Unavailable.
    await expect(control.listModels()).rejects.toBeInstanceOf(Unavailable);

    // Once a live session opens, availableModels from ACP is returned (with configured default marked).
    const started = await control.start({ cwd: dir, prompt: promptFromText("") });
    const liveModels = await control.listModels();
    expect(liveModels).toEqual([
      { id: "grok-4.6", name: "Grok 4.6", provider: "xai", contextWindow: 256000, reasoning: true },
      { id: "grok-4.5", name: "Grok 4.5", provider: "xai", contextWindow: 128000, reasoning: false, default: true },
    ]);

    await control.close(started.session);
    // Cached live models remain available after close within TTL.
    expect(await control.listModels()).toEqual(liveModels);
  } finally {
    await control.dispose();
  }

  // Disposed control rejects with Unavailable.
  await expect(control.listModels()).rejects.toBeInstanceOf(Unavailable);
  await rm(dir, { recursive: true, force: true });
});

test("grokControl.listModels enforces timeout and rejects with Unavailable", async () => {
  const dir = await makeTempDir("niwa-grok-timeout");
  const home = join(dir, "grok-home");
  await mkdir(home, { recursive: true });
  const slowScript = join(dir, "slow-grok");
  await writeExecutable(
    slowScript,
    `#!/usr/bin/env bun
await Bun.sleep(5000);
`,
  );

  const control = grokControl(
    { id: harnessId("grok-slow"), home, binary: { path: slowScript }, model: undefined },
    { callTimeoutMs: 120 },
  );
  try {
    await expect(control.listModels()).rejects.toBeInstanceOf(Unavailable);
  } finally {
    await control.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
