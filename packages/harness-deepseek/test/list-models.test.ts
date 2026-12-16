import { expect, test } from "bun:test";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Unavailable, harnessId, promptFromText } from "@niwa-labs/harness";
import {
  deepseekControl,
  deepseekModelValue,
  mapDeepSeekConfigOptionsModels,
  parseDeepSeekDumpConfig,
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

test("mapDeepSeekConfigOptionsModels maps grouped and flat ACP model configOptions cleanly", () => {
  const grouped = [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: deepseekModelValue("deepseek-account", "deepseek-flash"),
      options: [
        {
          group: "deepseek-account",
          name: "DeepSeek Account",
          options: [
            { value: deepseekModelValue("deepseek-account", "deepseek-flash"), name: "DeepSeek-V4.1-Flash" },
            { value: deepseekModelValue("deepseek-account", "deepseek-v4-pro"), name: "DeepSeek-V4-Pro" },
          ],
        },
        {
          group: "deepseek-official",
          name: "DeepSeek API",
          options: [
            { value: deepseekModelValue("deepseek-official", "deepseek-v4-pro"), name: "DeepSeek-V4-Pro" },
          ],
        },
      ],
    },
  ];

  expect(mapDeepSeekConfigOptionsModels(grouped)).toEqual([
    {
      id: deepseekModelValue("deepseek-account", "deepseek-flash"),
      name: "DeepSeek-V4.1-Flash",
      provider: "deepseek-account",
      contextWindow: 1_048_576,
      default: true,
    },
    {
      id: deepseekModelValue("deepseek-account", "deepseek-v4-pro"),
      name: "DeepSeek-V4-Pro",
      provider: "deepseek-account",
      contextWindow: 1_048_576,
    },
    {
      id: deepseekModelValue("deepseek-official", "deepseek-v4-pro"),
      name: "DeepSeek-V4-Pro",
      provider: "deepseek-official",
      contextWindow: 1_048_576,
    },
  ]);

  // Flat options also work.
  const flat = [
    {
      id: "model",
      category: "model",
      currentValue: "deepseek-v4-pro",
      options: [
        { value: "deepseek-flash", name: "Flash" },
        { value: "deepseek-v4-pro", name: "Pro" },
      ],
    },
  ];
  expect(mapDeepSeekConfigOptionsModels(flat, "deepseek-flash")).toEqual([
    { id: "deepseek-flash", name: "Flash", provider: "deepseek", contextWindow: 1_048_576, default: true },
    { id: "deepseek-v4-pro", name: "Pro", provider: "deepseek", contextWindow: 1_048_576 },
  ]);
});

test("parseDeepSeekDumpConfig strips !!js tags, skips disabled plugins, and discovers official + account + custom models", () => {
  const dump = `
- id: plugin-manager
  name: '@deepseek-ai/dsh-plugin-manager'
  disabled: !!js '!ctx.get(''profileContext'')'
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: deepseek-official
    model: deepseek-flash
- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
- id: llm-deepseek-account
  name: '@deepseek-ai/dsh-llm-deepseek-account'
  config:
    modelOverrides:
      deepseek-custom-beta:
        name: DeepSeek Custom Beta
        contextWindow: 524288
- id: disabled-route
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  disabled: true
  config:
    models:
      - id: hidden-model
`;

  expect(parseDeepSeekDumpConfig(dump)).toEqual([
    {
      id: deepseekModelValue("deepseek-official", "deepseek-flash"),
      name: "DeepSeek-V4.1-Flash",
      provider: "deepseek-official",
      contextWindow: 1_048_576,
      default: true,
    },
    {
      id: deepseekModelValue("deepseek-official", "deepseek-v4-pro"),
      name: "DeepSeek-V4-Pro",
      provider: "deepseek-official",
      contextWindow: 1_048_576,
    },
    {
      id: deepseekModelValue("deepseek-account", "deepseek-flash"),
      name: "DeepSeek-V4.1-Flash",
      provider: "deepseek-account",
      contextWindow: 1_048_576,
    },
    {
      id: deepseekModelValue("deepseek-account", "deepseek-v4-pro"),
      name: "DeepSeek-V4-Pro",
      provider: "deepseek-account",
      contextWindow: 1_048_576,
    },
    {
      id: deepseekModelValue("deepseek-account", "deepseek-custom-beta"),
      name: "DeepSeek Custom Beta",
      provider: "deepseek-account",
      contextWindow: 524_288,
    },
  ]);
});

test("deepseekControl.listModels runs --dump-config with caching/coalescing, and prefers live ACP configOptions once a session opens", async () => {
  const dir = await makeTempDir("niwa-deepseek-models");
  const home = join(dir, "dsh-home");
  await mkdir(home, { recursive: true });
  const counterFile = join(dir, "dump-calls.txt");
  const fakeBin = join(dir, "fake-dsh");

  await writeExecutable(
    fakeBin,
    `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--dump-config")) {
  appendFileSync(${JSON.stringify(counterFile)}, "dump\\n");
  await Bun.sleep(20);
  console.log(\`
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: deepseek-official
    model: deepseek-flash
- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
\`);
  process.exit(0);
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
      },
    }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "dsh-live-1",
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: JSON.stringify(["deepseek-account", "deepseek-v4-pro"]),
            options: [
              {
                group: "deepseek-account",
                name: "DeepSeek Account",
                options: [
                  { value: JSON.stringify(["deepseek-account", "deepseek-v4-pro"]), name: "DeepSeek-V4-Pro Live" },
                  { value: JSON.stringify(["deepseek-account", "deepseek-flash"]), name: "DeepSeek-V4.1-Flash Live" },
                ],
              },
            ],
          },
        ],
      },
    }));
  } else if (msg.method === "session/close") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    process.exit(0);
  }
}
`,
  );

  const control = deepseekControl({ id: harnessId("dsh-live"), home, binary: { path: fakeBin }, model: undefined });
  try {
    const [a, b] = await Promise.all([control.listModels(), control.listModels()]);
    expect(a).toEqual(b);
    expect(a.map((m) => m.id)).toEqual([
      deepseekModelValue("deepseek-official", "deepseek-flash"),
      deepseekModelValue("deepseek-official", "deepseek-v4-pro"),
    ]);
    expect(a.find((m) => m.default)?.id).toBe(deepseekModelValue("deepseek-official", "deepseek-flash"));
    // Coalesced + cached: only 1 dump invocation.
    expect(await control.listModels()).toEqual(a);
    expect((await readFile(counterFile, "utf8")).trim().split("\n").length).toBe(1);

    // Live ACP session configOptions overrides cold dump-config and remains cached after close.
    const started = await control.start({ cwd: dir, prompt: promptFromText("") });
    const live = await control.listModels();
    expect(live).toEqual([
      {
        id: deepseekModelValue("deepseek-account", "deepseek-v4-pro"),
        name: "DeepSeek-V4-Pro Live",
        provider: "deepseek-account",
        contextWindow: 1_048_576,
        default: true,
      },
      {
        id: deepseekModelValue("deepseek-account", "deepseek-flash"),
        name: "DeepSeek-V4.1-Flash Live",
        provider: "deepseek-account",
        contextWindow: 1_048_576,
      },
    ]);

    await control.close(started.session);
    expect(await control.listModels()).toEqual(live);
  } finally {
    await control.dispose();
  }

  await expect(control.listModels()).rejects.toBeInstanceOf(Unavailable);
  await rm(dir, { recursive: true, force: true });
});

test("deepseekControl.listModels falls back to official catalog and configured default when --dump-config fails", async () => {
  const dir = await makeTempDir("niwa-deepseek-fallback");
  const home = join(dir, "dsh-home");
  await mkdir(home, { recursive: true });
  const failingBin = join(dir, "failing-dsh");
  await writeExecutable(failingBin, "#!/usr/bin/env bun\nprocess.exit(1);\n");

  const control = deepseekControl({
    id: harnessId("dsh-fallback"),
    home,
    binary: { path: failingBin },
    model: deepseekModelValue("deepseek-official", "deepseek-v4-pro"),
  });

  try {
    const models = await control.listModels();
    expect(models).toEqual([
      {
        id: deepseekModelValue("deepseek-official", "deepseek-flash"),
        name: "DeepSeek-V4.1-Flash",
        provider: "deepseek-official",
        contextWindow: 1_048_576,
      },
      {
        id: deepseekModelValue("deepseek-official", "deepseek-v4-pro"),
        name: "DeepSeek-V4-Pro",
        provider: "deepseek-official",
        contextWindow: 1_048_576,
        default: true,
      },
    ]);
  } finally {
    await control.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
