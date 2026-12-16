import { expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Unavailable, harnessId } from "@niwa-labs/harness";
import { ncodeControl } from "../src/index.ts";

async function makeTempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

test("ncodeControl.listModels isolates per-profile config.yaml (default vs astrum) and falls back to ncode built-ins", async () => {
  const dir = await makeTempDir("niwa-ncode-profiles");
  const ncodeRoot = join(dir, ".ncode");
  const defaultProfileDir = join(ncodeRoot, "profiles", "default");
  const astrumProfileDir = join(ncodeRoot, "profiles", "astrum");
  const freshProfileDir = join(ncodeRoot, "profiles", "fresh");
  await mkdir(defaultProfileDir, { recursive: true });
  await mkdir(astrumProfileDir, { recursive: true });
  await mkdir(freshProfileDir, { recursive: true });

  await writeFile(
    join(defaultProfileDir, "config.yaml"),
    `defaultModel: minimax/MiniMax-M3.1-Flash
provider:
  minimax:
    model_order:
      - MiniMax-M3.1-Flash
      - DeepSeek-Flash
    models:
      MiniMax-M3.1-Flash:
        name: M3.1-Flash
        reasoning: true
        limit:
          context: 512000
      DeepSeek-Flash:
        name: DeepSeek-Flash-1214
        reasoning: true
        limit:
          context: 400000
`,
    "utf8",
  );

  await writeFile(
    join(astrumProfileDir, "config.yaml"),
    `defaultModel: minimax/MiniMax-M4
provider:
  minimax:
    model_order:
      - MiniMax-M4
      - DeepSeek-Flash
    models:
      MiniMax-M4:
        name: M4
        reasoning: true
        limit:
          context: 400000
      DeepSeek-Flash:
        name: DeepSeek-Flash
        reasoning: true
        limit:
          context: 400000
custom_provider:
  astrum_gateway:
    models:
      astrum-coder:
        name: Astrum Coder
        limit:
          context: 256000
`,
    "utf8",
  );

  const defaultCtrl = ncodeControl({ harness: harnessId("ncode"), ncodeHome: ncodeRoot, profile: "default" });
  const astrumCtrl = ncodeControl({ harness: harnessId("ncode-astrum"), ncodeHome: ncodeRoot, profile: "astrum" });
  const freshCtrl = ncodeControl({ harness: harnessId("ncode-fresh"), ncodeHome: ncodeRoot, profile: "fresh" });

  try {
    expect(await defaultCtrl.listModels()).toEqual([
      { id: "minimax/MiniMax-M3.1-Flash", name: "M3.1-Flash", provider: "minimax", contextWindow: 512_000, reasoning: true, default: true },
      { id: "minimax/DeepSeek-Flash", name: "DeepSeek-Flash-1214", provider: "minimax", contextWindow: 400_000, reasoning: true },
    ]);

    expect(await astrumCtrl.listModels()).toEqual([
      { id: "minimax/MiniMax-M4", name: "M4", provider: "minimax", contextWindow: 400_000, reasoning: true, default: true },
      { id: "minimax/DeepSeek-Flash", name: "DeepSeek-Flash", provider: "minimax", contextWindow: 400_000, reasoning: true },
      { id: "custom_provider:astrum_gateway/astrum-coder", name: "Astrum Coder", provider: "custom_provider:astrum_gateway", contextWindow: 256_000 },
    ]);

    const freshModels = await freshCtrl.listModels();
    expect(freshModels.map((m) => m.id)).toEqual([
      "minimax/MiniMax-M4",
      "minimax/DeepSeek-Flash",
      "minimax/MiniMax-M3.1-Flash",
      "minimax/MiniMax-M3",
    ]);
    expect(freshModels.find((m) => m.default)?.id).toBe("minimax/MiniMax-M3.1-Flash");
  } finally {
    await defaultCtrl.dispose();
    await astrumCtrl.dispose();
    await freshCtrl.dispose();
  }

  await expect(astrumCtrl.listModels()).rejects.toBeInstanceOf(Unavailable);
  await rm(dir, { recursive: true, force: true });
});
