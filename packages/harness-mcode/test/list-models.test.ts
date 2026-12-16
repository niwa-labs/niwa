import { expect, test } from "bun:test";
import { chmod, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Unavailable, harnessId, promptFromText } from "@niwa-labs/harness";
import { mcodeControl, readMinimaxConfigModels } from "../src/index.ts";

async function makeTempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function writeExecutable(path: string, content: string): Promise<void> {
  await writeFile(path, content, "utf8");
  await chmod(path, 0o755);
}

test("mcodeControl.listModels reads <home>/config.yaml (providers, custom_provider, model_order, defaults) without creating sessions or leaking secrets", async () => {
  const dir = await makeTempDir("niwa-mcode-models");
  const home = join(dir, "home");
  await mkdir(home, { recursive: true });
  await writeFile(
    join(home, "config.yaml"),
    `defaultModel: minimax/MiniMax-M4
provider:
  minimax:
    name: MiniMax
    options:
      apiKey: sk-super-secret-do-not-leak
    model_order:
      - MiniMax-M4
      - MiniMax-M3.1-Flash
      - MiniMax-M3
    models:
      MiniMax-M3:
        name: M3
        reasoning: true
        limit:
          context: 512000
      MiniMax-M4:
        name: M4
        reasoning: true
        limit:
          context: 400000
      MiniMax-M3.1-Flash:
        name: M3.1-Flash
        reasoning: true
        limit:
          context: 512000
      Disabled-Model:
        enabled: false
        name: Hidden
  disabled_provider:
    enabled: false
    models:
      Should-Not-Appear:
        name: Nope
custom_provider:
  local_proxy:
    name: Local Proxy
    options:
      apiKey: sk-custom-secret
    models:
      my-model:
        name: My Custom Model
        reasoning: false
        limit:
          context: 128000
`,
    "utf8",
  );

  const control = mcodeControl({ harness: harnessId("mcode-cfg"), home });
  try {
    const models = await control.listModels();
    expect(models).toEqual([
      { id: "minimax/MiniMax-M4", name: "M4", provider: "minimax", contextWindow: 400_000, reasoning: true, default: true },
      { id: "minimax/MiniMax-M3.1-Flash", name: "M3.1-Flash", provider: "minimax", contextWindow: 512_000, reasoning: true },
      { id: "minimax/MiniMax-M3", name: "M3", provider: "minimax", contextWindow: 512_000, reasoning: true },
      { id: "custom_provider:local_proxy/my-model", name: "My Custom Model", provider: "custom_provider:local_proxy", contextWindow: 128_000, reasoning: false },
    ]);
    expect(JSON.stringify(models)).not.toContain("secret");
    // No junk sessions or files created on disk.
    expect(await readdir(home)).toEqual(["config.yaml"]);
  } finally {
    await control.dispose();
  }

  // Disposed control rejects with Unavailable.
  await expect(control.listModels()).rejects.toBeInstanceOf(Unavailable);
  await rm(dir, { recursive: true, force: true });
});

test("mcodeControl.listModels falls back to built-in MiniMax models on missing or malformed config.yaml and honors configured default", async () => {
  const dir = await makeTempDir("niwa-mcode-fallback");
  const missingHome = join(dir, "missing");
  const malformedHome = join(dir, "malformed");
  await mkdir(malformedHome, { recursive: true });
  await writeFile(join(malformedHome, "config.yaml"), "::: [not valid yaml", "utf8");

  const c1 = mcodeControl({ harness: harnessId("mcode-missing"), home: missingHome, model: "minimax/MiniMax-M4" });
  const c2 = mcodeControl({ harness: harnessId("mcode-bad"), home: malformedHome });
  try {
    const m1 = await c1.listModels();
    expect(m1.map((m) => m.id)).toEqual([
      "minimax/MiniMax-M4",
      "minimax/MiniMax-M3.1-Flash",
      "minimax/MiniMax-M3",
    ]);
    expect(m1.find((m) => m.default)?.id).toBe("minimax/MiniMax-M4");

    const m2 = await c2.listModels();
    expect(m2.map((m) => m.id)).toEqual([
      "minimax/MiniMax-M4",
      "minimax/MiniMax-M3.1-Flash",
      "minimax/MiniMax-M3",
    ]);
    expect(m2.find((m) => m.default)?.id).toBe("minimax/MiniMax-M3.1-Flash");

    // Custom configured model outside config.yaml is included and marked default.
    const withCustom = readMinimaxConfigModels(missingHome, { defaultModel: "custom_provider:corp/special-1" });
    expect(withCustom.find((m) => m.id === "custom_provider:corp/special-1")).toEqual({
      id: "custom_provider:corp/special-1",
      provider: "custom_provider:corp",
      default: true,
    });
  } finally {
    await c1.dispose();
    await c2.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("mcodeControl.listModels prefers live ACP session availableModels and retains cache after session close", async () => {
  const dir = await makeTempDir("niwa-mcode-live");
  const home = join(dir, "home");
  await mkdir(home, { recursive: true });
  const fakeBin = join(dir, "fake-mcode");

  await writeExecutable(
    fakeBin,
    `#!/usr/bin/env bun
import { createInterface } from "node:readline";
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
        _meta: { "minimax-code/extensions": { version: 1, methods: [] } },
      },
    }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "mcode-live-1",
        models: {
          currentModelId: "minimax/MiniMax-M4",
          availableModels: [
            {
              modelId: "minimax/MiniMax-M4#thinking",
              name: "MiniMax M4",
              _meta: { "minimax-code/model": { providerId: "minimax", modelId: "MiniMax-M4", variant: "thinking", contextLimit: 1000000, thinking: { mode: "forced_on", effortOptions: ["low", "high"] } } },
            },
            {
              modelId: "minimax/MiniMax-M4#none-thinking",
              name: "MiniMax M4",
              _meta: { "minimax-code/model": { providerId: "minimax", modelId: "MiniMax-M4", variant: "none-thinking", contextLimit: 1000000 } },
            },
            {
              modelId: "minimax/DeepSeek-Flash",
              name: "DeepSeek Flash",
              _meta: { "minimax-code/model": { providerId: "minimax", modelId: "DeepSeek-Flash", contextLimit: 400000, thinking: { mode: "forced_on" } } },
            },
          ],
        },
        configOptions: [],
      },
    }));
  } else if (msg.method === "session/set_config_option") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } }));
  }
}
`,
  );

  const control = mcodeControl({ harness: harnessId("mcode-live"), home, binary: fakeBin });
  try {
    const started = await control.start({ cwd: dir, prompt: promptFromText("") });
    const live = await control.listModels();
    expect(live).toEqual([
      { id: "minimax/MiniMax-M4", name: "MiniMax M4", provider: "minimax", contextWindow: 1_000_000, reasoning: true, default: true },
      { id: "minimax/DeepSeek-Flash", name: "DeepSeek Flash", provider: "minimax", contextWindow: 400_000, reasoning: true },
    ]);

    await control.close(started.session);
    // Live catalog remains cached after session closes.
    expect(await control.listModels()).toEqual(live);
  } finally {
    await control.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
