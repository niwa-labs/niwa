/**
 * Tests for the Ncode 0.4.2 / MiniMax Code 0.8.3 ACP protocol contract:
 * 1. Canonical model IDs (`<providerId>/<modelId>[#<variant>]`) + legacy `m:...` input compat
 * 2. `session/set_model` RPC (lazy & materialized sessions, `{ models, configOptions }`, `config_option_update`, `-32601` fallback)
 * 3. `models` (`currentModelId` + `availableModels`) and `_meta["minimax-code/model"]` alongside `_meta["minimax-code/context"]`
 * 4. Short `modelId[#variant]` resolution & multi-provider ambiguity error
 * 5. `thinkingEffort` aliases (`thinkingEffort`, `effort`, `thought_level`), hidden non-thinking option, and lazy-session buffered effort rules
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { harnessId, modelName, promptFromText, type LifeEvent } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import {
  MODEL_CONTEXT_META,
  MODEL_META,
  NONE_THINKING_VARIANT,
  THINKING_EFFORT_CONFIG_ALIASES,
  formatCanonicalModelId,
  isThinkingEffortConfigId,
  isThinkingEffortSuppressed,
  ncodeControl,
  ncodeModelOptionValue,
  normalizeModelVariant,
  parseModelSelector,
  parseSessionModelCatalog,
  parseSessionModels,
  resolveModelSelection,
  shouldPreserveBufferedEffort,
  type NcodeModelMeta,
  type NcodeSessionControl,
} from "../src/index.ts";

let dir = "";
let control: NcodeSessionControl | undefined;

afterEach(async () => {
  await control?.dispose();
  control = undefined;
  if (dir !== "") await rm(dir, { recursive: true, force: true });
  dir = "";
});

const FLASH_META: NcodeModelMeta = {
  providerId: "minimax",
  modelId: "MiniMax-M3.1-Flash",
  providerName: "MiniMax",
  variant: "thinking",
  contextLimit: 512000,
  thinking: { mode: "forced_on", defaultEffort: "medium", effortOptions: ["low", "medium", "high"] },
};

const M31_THINKING_META: NcodeModelMeta = {
  providerId: "minimax",
  modelId: "MiniMax-M3.1",
  providerName: "MiniMax",
  variant: "thinking",
  contextLimit: 256000,
  thinking: { mode: "switchable", defaultEffort: "medium", effortOptions: ["low", "medium", "high"] },
};

const M31_NONE_META: NcodeModelMeta = {
  providerId: "minimax",
  modelId: "MiniMax-M3.1",
  providerName: "MiniMax",
  variant: "",
  contextLimit: 256000,
  thinking: { mode: "switchable", defaultEffort: "medium", effortOptions: [] },
};

const FORCED_OFF_META: NcodeModelMeta = {
  providerId: "minimax",
  modelId: "MiniMax-Plain",
  providerName: "MiniMax",
  variant: "",
  contextLimit: 128000,
  thinking: { mode: "forced_off", effortOptions: [] },
};

describe("Ncode 0.4.2 / MiniMax Code 0.8.3 ACP contract", () => {
  test("canonical model IDs, variant normalization, and input parsing/validation", () => {
    expect(formatCanonicalModelId("minimax", "MiniMax-M3.1-Flash", "thinking", false)).toBe(
      "minimax/MiniMax-M3.1-Flash",
    );
    expect(formatCanonicalModelId("minimax", "MiniMax-M3.1", "thinking", true)).toBe(
      "minimax/MiniMax-M3.1#thinking",
    );
    expect(formatCanonicalModelId("minimax", "MiniMax-M3.1", "", true)).toBe(
      `minimax/MiniMax-M3.1#${NONE_THINKING_VARIANT}`,
    );
    expect(normalizeModelVariant("")).toBe("");
    expect(normalizeModelVariant("none-thinking")).toBe("");
    expect(normalizeModelVariant("thinking")).toBe("thinking");

    // Legacy m:... inputs decode cleanly to canonical IDs
    expect(parseModelSelector("m:minimax:MiniMax-M3.1-Flash:u")).toEqual({
      ok: true,
      selector: {
        providerId: "minimax",
        modelId: "MiniMax-M3.1-Flash",
        variant: undefined,
        legacy: true,
        canonical: "minimax/MiniMax-M3.1-Flash",
      },
    });
    expect(parseModelSelector("m:minimax:MiniMax-M3.1:v:")).toEqual({
      ok: true,
      selector: {
        providerId: "minimax",
        modelId: "MiniMax-M3.1",
        variant: "",
        legacy: true,
        canonical: "minimax/MiniMax-M3.1#none-thinking",
      },
    });
    expect(parseModelSelector("m:minimax:MiniMax-M3.1:v:thinking")).toEqual({
      ok: true,
      selector: {
        providerId: "minimax",
        modelId: "MiniMax-M3.1",
        variant: "thinking",
        legacy: true,
        canonical: "minimax/MiniMax-M3.1#thinking",
      },
    });

    // Invalid inputs rejected cleanly
    for (const bad of ["", "   ", "/MiniMax-M3.1", "minimax/", "minimax/MiniMax-M3.1#", "m:broken", "m:a::u", "m:a:b:x", "m:%ZZ:b:u"]) {
      expect(parseModelSelector(bad).ok).toBe(false);
    }
  });

  test("parses models and enriched _meta['minimax-code/model'] + _meta['minimax-code/context'] across lifecycle responses", () => {
    const lifecycleResponse = {
      sessionId: "sess_042",
      models: {
        currentModelId: "minimax/MiniMax-M3.1-Flash",
        availableModels: [
          {
            modelId: "minimax/MiniMax-M3.1-Flash",
            name: "MiniMax-M3.1-Flash",
            description: "MiniMax · efforts: low/medium/high",
            _meta: { [MODEL_META]: FLASH_META },
          },
          {
            modelId: "minimax/MiniMax-M3.1#thinking",
            name: "MiniMax-M3.1 · thinking",
            description: "MiniMax · efforts: low/medium/high",
            _meta: { [MODEL_META]: M31_THINKING_META },
          },
          {
            modelId: "minimax/MiniMax-M3.1#none-thinking",
            name: "MiniMax-M3.1",
            description: "MiniMax",
            _meta: { [MODEL_META]: M31_NONE_META },
          },
        ],
      },
      configOptions: [
        {
          type: "select",
          id: "model",
          name: "Model",
          currentValue: "minimax/MiniMax-M3.1-Flash",
          options: [
            {
              value: "minimax/MiniMax-M3.1-Flash",
              name: "MiniMax-M3.1-Flash",
              description: "MiniMax · efforts: low/medium/high",
              _meta: {
                [MODEL_META]: FLASH_META,
                [MODEL_CONTEXT_META]: { maxTokens: 512000 },
              },
            },
          ],
        },
      ],
    };

    const parsedModels = parseSessionModels(lifecycleResponse);
    expect(parsedModels?.currentModelId).toBe("minimax/MiniMax-M3.1-Flash");
    expect(parsedModels?.availableModels).toHaveLength(3);
    expect(parsedModels?.availableModels[0]?._meta?.[MODEL_META]).toEqual(FLASH_META);

    const catalog = parseSessionModelCatalog(lifecycleResponse);
    expect(catalog).toHaveLength(3);
    expect(catalog[0]?.meta).toEqual(FLASH_META);
    expect(catalog[0]?.contextMeta).toEqual({ maxTokens: 512000 });

    // Folded single-variant model matches both canonical, explicit #thinking, legacy m:...:v:thinking, and short ID
    expect(ncodeModelOptionValue("minimax/MiniMax-M3.1-Flash", catalog)).toBe("minimax/MiniMax-M3.1-Flash");
    expect(ncodeModelOptionValue("minimax/MiniMax-M3.1-Flash#thinking", catalog)).toBe("minimax/MiniMax-M3.1-Flash");
    expect(ncodeModelOptionValue("m:minimax:MiniMax-M3.1-Flash:v:thinking", catalog)).toBe("minimax/MiniMax-M3.1-Flash");
    expect(ncodeModelOptionValue("MiniMax-M3.1-Flash", catalog)).toBe("minimax/MiniMax-M3.1-Flash");

    // Multi-variant model sends bare IDs as-is so the server picks its default variant (§4.3),
    // while explicit variants and legacy :v: inputs resolve to the matching canonical variant.
    expect(ncodeModelOptionValue("minimax/MiniMax-M3.1", catalog)).toBe("minimax/MiniMax-M3.1");
    expect(ncodeModelOptionValue("MiniMax-M3.1", catalog)).toBe("MiniMax-M3.1");
    expect(ncodeModelOptionValue("m:minimax:MiniMax-M3.1:u", catalog)).toBe("minimax/MiniMax-M3.1");
    expect(ncodeModelOptionValue("minimax/MiniMax-M3.1#thinking", catalog)).toBe("minimax/MiniMax-M3.1#thinking");
    expect(ncodeModelOptionValue("minimax/MiniMax-M3.1#none-thinking", catalog)).toBe("minimax/MiniMax-M3.1#none-thinking");
    expect(ncodeModelOptionValue("m:minimax:MiniMax-M3.1:v:", catalog)).toBe("minimax/MiniMax-M3.1#none-thinking");

    // Ambiguous short ID across providers fails cleanly with exact diagnostic
    const multiProvider = [
      ...catalog,
      {
        value: "openrouter/MiniMax-M3.1-Flash",
        name: "MiniMax-M3.1-Flash",
        meta: { providerId: "openrouter", modelId: "MiniMax-M3.1-Flash", variant: "thinking" },
      },
    ];
    expect(resolveModelSelection("MiniMax-M3.1-Flash", multiProvider)).toEqual({
      ok: false,
      ambiguous: true,
      error: "Ambiguous model selection 'MiniMax-M3.1-Flash'; specify a provider (minimax/MiniMax-M3.1-Flash, openrouter/MiniMax-M3.1-Flash).",
    });
  });

  test("thinkingEffort aliases, suppression on non-thinking/forced_off, and lazy buffered effort preservation", () => {
    expect(THINKING_EFFORT_CONFIG_ALIASES).toEqual(["thinkingEffort", "effort", "thought_level"]);
    expect(isThinkingEffortConfigId("thinkingEffort")).toBe(true);
    expect(isThinkingEffortConfigId("effort")).toBe(true);
    expect(isThinkingEffortConfigId("thought_level")).toBe(true);
    expect(isThinkingEffortConfigId("model")).toBe(false);

    expect(isThinkingEffortSuppressed([], FORCED_OFF_META, false)).toBe(true);
    expect(isThinkingEffortSuppressed([], M31_NONE_META, true)).toBe(true);
    expect(isThinkingEffortSuppressed([{ id: "model", currentValue: "minimax/MiniMax-Plain" }], undefined, false)).toBe(true);
    expect(
      isThinkingEffortSuppressed(
        [
          { id: "model", currentValue: "minimax/MiniMax-M3.1-Flash" },
          { id: "thought_level", currentValue: "medium" },
        ],
        FLASH_META,
        false,
      ),
    ).toBe(false);

    // Same (providerId, modelId), thinking variant, effort allowed -> preserve
    expect(shouldPreserveBufferedEffort(M31_THINKING_META, M31_THINKING_META, "high")).toBe(true);
    // Disallowed effort on new variant -> reset
    expect(
      shouldPreserveBufferedEffort(
        M31_THINKING_META,
        { ...M31_THINKING_META, thinking: { mode: "switchable", effortOptions: ["low", "medium"] } },
        "high",
      ),
    ).toBe(false);
    // Switching to non-thinking variant -> reset
    expect(shouldPreserveBufferedEffort(M31_THINKING_META, M31_NONE_META, "high")).toBe(false);
    // Switching to another model -> reset
    expect(shouldPreserveBufferedEffort(M31_THINKING_META, FLASH_META, "high")).toBe(false);
  });

  test("session/set_model works on lazy sessions, handles config_option_update, preserves/resets buffered effort, and falls back on -32601", async () => {
    dir = await tempDir("ncode-042");
    const script = `#!/usr/bin/env bun
const decoder = new TextDecoder();
const { appendFileSync, existsSync } = await import("node:fs");
const log = (name, value) => appendFileSync(${JSON.stringify(dir)} + "/" + name, JSON.stringify(value) + "\\n");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const SESSION_ID = "mvs_042_lazy_001";
const CATALOG = [
  {
    modelId: "minimax/MiniMax-M3.1-Flash",
    name: "MiniMax-M3.1-Flash",
    description: "MiniMax · efforts: low/medium/high",
    _meta: { "minimax-code/model": ${JSON.stringify(FLASH_META)} },
  },
  {
    modelId: "minimax/MiniMax-M3.1#thinking",
    name: "MiniMax-M3.1 · thinking",
    description: "MiniMax · efforts: low/medium/high",
    _meta: { "minimax-code/model": ${JSON.stringify(M31_THINKING_META)} },
  },
  {
    modelId: "minimax/MiniMax-M3.1#none-thinking",
    name: "MiniMax-M3.1",
    description: "MiniMax",
    _meta: { "minimax-code/model": ${JSON.stringify(M31_NONE_META)} },
  },
];
let currentModel = "minimax/MiniMax-M3.1#thinking";
let currentEffort = "medium";

function configOptionsFor(modelId) {
  const opts = [
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: modelId,
      options: CATALOG.map((m) => ({
        value: m.modelId,
        name: m.name,
        description: m.description,
        _meta: { ...m._meta, "minimax-code/context": { limit: m._meta["minimax-code/model"].contextLimit } },
      })),
    },
  ];
  if (modelId !== "minimax/MiniMax-M3.1#none-thinking") {
    opts.push({
      type: "select",
      id: "thinkingEffort",
      name: "Thinking effort",
      category: "thought_level",
      currentValue: currentEffort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    });
  }
  return opts;
}

let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk);
  let at = buffer.indexOf("\\n");
  while (at !== -1) {
    const msg = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    at = buffer.indexOf("\\n");

    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          _meta: {
            "minimax-code/extensions": {
              version: 1,
              methods: ["mcode/session/turn_status", "session/history"],
              notifications: [],
            },
          },
        },
      });
    } else if (msg.method === "session/new" || msg.method === "session/load") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: SESSION_ID,
          models: { currentModelId: currentModel, availableModels: CATALOG },
          configOptions: configOptionsFor(currentModel),
        },
      });
    } else if (msg.method === "session/set_model") {
      log("rpc.log", { method: msg.method, params: msg.params });
      if (existsSync(${JSON.stringify(join(dir, "no-set-model"))})) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
        continue;
      }
      currentModel = msg.params.modelId === "minimax/MiniMax-M3.1" ? "minimax/MiniMax-M3.1#none-thinking" : msg.params.modelId;
      const configOptions = configOptionsFor(currentModel);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: SESSION_ID,
          update: { sessionUpdate: "config_option_update", configOptions },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          models: { currentModelId: currentModel, availableModels: CATALOG },
          configOptions,
        },
      });
    } else if (msg.method === "session/set_config_option") {
      log("rpc.log", { method: msg.method, params: msg.params });
      if (msg.params.configId === "model") currentModel = msg.params.value;
      if (msg.params.configId === "thinkingEffort" || msg.params.configId === "effort" || msg.params.configId === "thought_level") {
        currentEffort = msg.params.value;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptionsFor(currentModel) } });
    } else if (msg.method === "mcode/session/turn_status") {
      send({ jsonrpc: "2.0", id: msg.id, result: { activeTurn: null, latestActivity: null, queue: { pendingCount: 0, paused: false } } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
}
`;
    const binary = join(dir, "ncode");
    await writeFile(binary, script);
    await chmod(binary, 0o755);
    control = ncodeControl({ harness: harnessId("ncode-042"), binary, mode: "full" });

    // Start lazy session (empty prompt) with M3.1 thinking + effort "high"
    const { session } = await control.start({
      prompt: promptFromText(""),
      cwd: dir,
      model: "m:minimax:MiniMax-M3.1:v:thinking",
      effort: "high",
    });

    expect(control.modelsOf(session)?.currentModelId).toBe("minimax/MiniMax-M3.1#thinking");
    expect(control.modelsOf(session)?.availableModels).toHaveLength(3);

    const seenModels: string[] = [];
    const life = control.life(session);
    const reader = (async () => {
      for await (const event of life) {
        if (event.kind === "model") seenModels.push(event.model);
      }
    })();

    // Switch via bare multi-variant ID: client sends bare "minimax/MiniMax-M3.1" (not forced #thinking),
    // and adopts the server's chosen default variant from the reply ("minimax/MiniMax-M3.1#none-thinking").
    const bareSwitched = await control.setModel(session, "minimax/MiniMax-M3.1");
    expect(bareSwitched.models?.currentModelId).toBe("minimax/MiniMax-M3.1#none-thinking");
    expect(bareSwitched.configOptions?.some((o) => o.id === "thinkingEffort")).toBe(false);
    expect(control.modelsOf(session)?.currentModelId).toBe("minimax/MiniMax-M3.1#none-thinking");

    // Switch on lazy session via legacy m:... string -> resolves canonical, hides thinkingEffort, resets buffered effort
    const switched = await control.setModel(session, "m:minimax:MiniMax-M3.1:v:");
    expect(switched.models?.currentModelId).toBe("minimax/MiniMax-M3.1#none-thinking");
    expect(switched.configOptions?.some((o) => o.id === "thinkingEffort")).toBe(false);
    expect(control.modelsOf(session)?.currentModelId).toBe("minimax/MiniMax-M3.1#none-thinking");

    // Cold resume without explicit effort should NOT send stale "high" effort (it was reset when switching to non-thinking)
    await control.stop(session);
    await reader;
    // Deduped model events: initial thinking + switched none-thinking (NOT duplicated by config_option_update + set_model reply)
    expect(seenModels).toEqual([
      modelName("minimax/MiniMax-M3.1#thinking"),
      modelName("minimax/MiniMax-M3.1#none-thinking"),
    ]);

    await control.resume(session, { cwd: dir });
    // Now test -32601 fallback when an older agent lacks session/set_model
    await writeFile(join(dir, "no-set-model"), "");
    const fallbackReply = await control.setModel(session, "MiniMax-M3.1-Flash");
    expect(fallbackReply.configOptions?.find((o) => o.id === "model")).toMatchObject({
      currentValue: "minimax/MiniMax-M3.1-Flash",
    });

    const rpcs = (await readFile(join(dir, "rpc.log"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> });

    // Start used session/set_model with canonical ID (decoded from legacy m:...)
    expect(rpcs[1]).toEqual({
      method: "session/set_model",
      params: { sessionId: "mvs_042_lazy_001", modelId: "minimax/MiniMax-M3.1#thinking" },
    });
    // Bare multi-variant selection sent bare ID verbatim so server chose its default variant
    expect(rpcs[3]).toEqual({
      method: "session/set_model",
      params: { sessionId: "mvs_042_lazy_001", modelId: "minimax/MiniMax-M3.1" },
    });
    // Only 1 thinkingEffort call total (from start; none on cold resume after switching to non-thinking!)
    expect(rpcs.filter((r) => r.method === "session/set_config_option" && r.params["configId"] === "thinkingEffort")).toHaveLength(1);
    // Fallback sent session/set_config_option(configId="model") with resolved canonical ID
    expect(rpcs.at(-1)).toEqual({
      method: "session/set_config_option",
      params: { sessionId: "mvs_042_lazy_001", configId: "model", value: "minimax/MiniMax-M3.1-Flash" },
    });
  });
});
