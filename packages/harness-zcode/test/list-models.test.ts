import { expect, test } from "bun:test";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Unavailable, harnessId, promptFromText } from "@niwa-labs/harness";
import {
  ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV,
  resolveZcodeBuiltinConfigPath,
  zcodeControl,
} from "../src/index.ts";

async function makeTempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function writeExecutable(path: string, content: string): Promise<void> {
  await writeFile(path, content, "utf8");
  await chmod(path, 0o755);
}

test("zcodeControl.listModels combines enabled provider_config.json providers, highest-semver zcode-builtin.json templates/providers, and never leaks API keys", async () => {
  const dir = await makeTempDir("niwa-zcode-models");
  const home = join(dir, "zcode-home");
  await mkdir(join(home, "v2"), { recursive: true });

  // Write two versioned runtime dirs + 0.0.0-dev; 4.2.0 must win.
  const oldBuiltinDir = join(home, "v2", "runtime", "provider", "darwin-aarch64", "3.19.0", "endpoint-aaa");
  const devBuiltinDir = join(home, "v2", "runtime", "provider", "darwin-aarch64", "0.0.0-dev", "endpoint-bbb");
  const newBuiltinDir = join(home, "v2", "runtime", "provider", "darwin-aarch64", "4.2.0", "endpoint-ccc");
  await mkdir(oldBuiltinDir, { recursive: true });
  await mkdir(devBuiltinDir, { recursive: true });
  await mkdir(newBuiltinDir, { recursive: true });

  await writeFile(join(oldBuiltinDir, "zcode-builtin.json"), JSON.stringify({ schemaVersion: 1, config: {} }), "utf8");
  await writeFile(join(devBuiltinDir, "zcode-builtin.json"), JSON.stringify({ schemaVersion: 1, config: {} }), "utf8");

  await writeFile(
    join(newBuiltinDir, "zcode-builtin.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          templateRules: [
            {
              templateId: "minimax",
              config: {
                access: { type: "api-key", apiKey: "BUILTIN_SECRET_NEVER_LEAK" },
                builtinModelIds: ["MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-M3", "MiniMax-M2.5"],
              },
            },
          ],
          providerRules: [
            {
              providerId: "account:zai-individual-coding-plan",
              config: {
                builtinModelIds: ["GLM-5.4", "GLM-5.3"],
              },
            },
          ],
        },
        modelConfigRules: {
          templateModelRules: [
            { templateId: "minimax", modelId: "MiniMax-M4", config: { enabled: true, properties: { contextWindow: 400000 } } },
            { templateId: "minimax", modelId: "MiniMax-M3.1-Flash", config: { enabled: true } },
            { templateId: "minimax", modelId: "MiniMax-M3", config: { enabled: false } },
            { templateId: "minimax", modelId: "MiniMax-M2.5", config: { enabled: false } },
          ],
          modelRules: [
            {
              modelMatch: "(?:.*/)?glm.*",
              config: {
                properties: { contextWindow: 1000000 },
                optionSpecs: { reasoningLevel: { options: ["low", "high", "max"] } },
              },
            },
          ],
        },
      },
    }),
    "utf8",
  );

  await writeFile(
    join(home, "v2", "provider_config.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerOrder: ["disabled-proxy", "niwa-zai-coding-plan", "minimax"],
        providerConfigRules: {
          providerRules: [
            {
              providerId: "disabled-proxy",
              enabled: false,
              config: {
                access: { type: "api-key", apiKey: "DISABLED_API_KEY_SECRET" },
                personalModelIds: ["should-not-appear"],
              },
            },
            {
              providerId: "niwa-zai-coding-plan",
              enabled: true,
              config: {
                access: { type: "api-key", apiKey: "LIVE_API_KEY_SECRET_12345" },
                personalModelIds: ["GLM-5.4", "GLM-5.3-Flash"],
                modelOrder: ["GLM-5.4", "GLM-5.3-Flash"],
              },
            },
            {
              providerId: "minimax",
              templateId: "minimax",
              config: {
                access: { type: "api-key", apiKey: "MINIMAX_SECRET_KEY_999" },
                personalModelIds: [],
                modelOrder: ["MiniMax-M3.1-Flash", "MiniMax-M3", "MiniMax-M4"],
              },
            },
          ],
        },
        modelConfigRules: {
          providerModelRules: [
            // Re-enable MiniMax-M3 on personal provider despite template default enabled: false.
            { providerId: "minimax", modelId: "MiniMax-M3", config: { enabled: true, properties: { contextWindow: 512000 } } },
          ],
          manualProviderModelRules: [
            { providerId: "niwa-zai-coding-plan", modelId: "GLM-Custom", config: { enabled: true, properties: { displayName: "GLM Custom" } } },
          ],
        },
      },
    }),
    "utf8",
  );

  expect(resolveZcodeBuiltinConfigPath(home, {})).toBe(join(newBuiltinDir, "zcode-builtin.json"));

  const control = zcodeControl({
    harness: harnessId("zcode-cfg"),
    home,
    model: "niwa-zai-coding-plan/GLM-5.4",
    env: {},
  });

  try {
    const models = await control.listModels();
    expect(models).toEqual([
      { id: "niwa-zai-coding-plan/GLM-5.4", provider: "niwa-zai-coding-plan", contextWindow: 1_000_000, reasoning: true, default: true },
      { id: "niwa-zai-coding-plan/GLM-5.3-Flash", provider: "niwa-zai-coding-plan", contextWindow: 1_000_000, reasoning: true },
      { id: "niwa-zai-coding-plan/GLM-Custom", name: "GLM Custom", provider: "niwa-zai-coding-plan", contextWindow: 1_000_000, reasoning: true },
      { id: "minimax/MiniMax-M3.1-Flash", provider: "minimax" },
      { id: "minimax/MiniMax-M3", provider: "minimax", contextWindow: 512_000 },
      { id: "minimax/MiniMax-M4", provider: "minimax", contextWindow: 400_000 },
      { id: "account:zai-individual-coding-plan/GLM-5.4", provider: "account:zai-individual-coding-plan", contextWindow: 1_000_000, reasoning: true },
      { id: "account:zai-individual-coding-plan/GLM-5.3", provider: "account:zai-individual-coding-plan", contextWindow: 1_000_000, reasoning: true },
    ]);

    const serialized = JSON.stringify(models);
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("should-not-appear");
    expect(serialized).not.toContain("MiniMax-M2.5");
  } finally {
    await control.dispose();
  }

  await expect(control.listModels()).rejects.toBeInstanceOf(Unavailable);
  await rm(dir, { recursive: true, force: true });
});

test("zcodeControl.listModels honors ZCODE_BUILTIN_PROVIDER_CONFIG_FILE from control env and handles missing/corrupt files", async () => {
  const dir = await makeTempDir("niwa-zcode-env");
  const home = join(dir, "zcode-home");
  await mkdir(join(home, "v2"), { recursive: true });
  await writeFile(join(home, "v2", "provider_config.json"), "{ not valid json", "utf8");

  const overrideBuiltin = join(dir, "custom-builtin.json");
  await writeFile(
    overrideBuiltin,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "account:custom-plan",
              config: { builtinModelIds: ["GLM-5.4"] },
            },
          ],
        },
      },
    }),
    "utf8",
  );

  const control = zcodeControl({
    harness: harnessId("zcode-env"),
    home,
    model: "custom/my-model",
    env: { [ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV]: overrideBuiltin },
  });

  try {
    const models = await control.listModels();
    expect(models).toEqual([
      { id: "account:custom-plan/GLM-5.4", provider: "account:custom-plan" },
      { id: "custom/my-model", provider: "custom", default: true },
    ]);
  } finally {
    await control.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("zcodeControl.listModels prefers live availableModels from server responses and caches them after session close", async () => {
  const dir = await makeTempDir("niwa-zcode-live");
  const home = join(dir, "zcode-home");
  await mkdir(home, { recursive: true });
  const fakeBin = join(dir, "fake-zcode");

  await writeExecutable(
    fakeBin,
    `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "runtime/capabilities") {
    console.log(JSON.stringify({ id: msg.id, result: { ok: true } }));
  } else if (msg.method === "session/create") {
    console.log(JSON.stringify({
      id: msg.id,
      result: {
        session: { sessionId: "sess_live_1", model: { providerId: "niwa-zai-coding-plan", modelId: "GLM-5.4" } },
        availableModels: [
          { providerId: "niwa-zai-coding-plan", modelId: "GLM-5.4", name: "GLM 5.4 Live", contextWindow: 1000000, reasoning: true },
          { providerId: "niwa-zai-coding-plan", modelId: "GLM-5.3", name: "GLM 5.3 Live", contextWindow: 1000000, reasoning: true },
        ],
      },
    }));
  } else if (msg.method === "session/subscribe") {
    console.log(JSON.stringify({ id: msg.id, result: { ok: true } }));
  }
}
`,
  );

  const control = zcodeControl({
    harness: harnessId("zcode-live"),
    home,
    binary: fakeBin,
    model: "niwa-zai-coding-plan/GLM-5.4",
    env: {},
  });

  try {
    const started = await control.start({ cwd: dir, prompt: promptFromText("") });
    const live = await control.listModels();
    expect(live).toEqual([
      { id: "niwa-zai-coding-plan/GLM-5.4", name: "GLM 5.4 Live", provider: "niwa-zai-coding-plan", contextWindow: 1_000_000, reasoning: true, default: true },
      { id: "niwa-zai-coding-plan/GLM-5.3", name: "GLM 5.3 Live", provider: "niwa-zai-coding-plan", contextWindow: 1_000_000, reasoning: true },
    ]);

    await control.close(started.session);
    expect(await control.listModels()).toEqual(live);
  } finally {
    await control.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
