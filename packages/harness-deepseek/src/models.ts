/**
 * Model discovery helpers for DeepSeek Harness (`@niwa-labs/harness-deepseek`).
 *
 * Combines:
 * - Live models captured from ACP `configOptions` (category `"model"`), preserving exact opaque
 *   ACP values (`JSON.stringify([provider, model])` or plain ids)
 * - Composed profile configuration from `dsh --profile acp --dump-config` (or `$DSH_HOME/profiles/acp/cordis.patch.yml`)
 * - Official DeepSeek Harness built-in catalog fallback (`deepseek-flash`, `deepseek-v4-pro`)
 *
 * Never reads or returns API keys, credentials, or auth headers.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { HarnessModel } from "@niwa-labs/harness";

const OFFICIAL_CONTEXT_WINDOW = 1_048_576;
const OFFICIAL_PROVIDER = "deepseek-official";
const ACCOUNT_PROVIDER = "deepseek-account";

interface OfficialModelSpec {
  readonly id: string;
  readonly name: string;
  readonly contextWindow: number;
}

/** Official DeepSeek Harness catalog from `@deepseek-ai/dsh-llm-deepseek` (`models.ts`). */
export const DEEPSEEK_OFFICIAL_MODELS: readonly OfficialModelSpec[] = [
  { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", contextWindow: OFFICIAL_CONTEXT_WINDOW },
  { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", contextWindow: OFFICIAL_CONTEXT_WINDOW },
];

const OFFICIAL_BY_ID = new Map(DEEPSEEK_OFFICIAL_MODELS.map((m) => [m.id, m]));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

/** Format an opaque ACP model selector value matching `dsh-acp`'s `JSON.stringify([provider, model])`. */
export function deepseekModelValue(provider: string, model: string): string {
  return JSON.stringify([provider, model]);
}

/** Parse an opaque ACP model selector (`JSON.stringify([provider, model])`) if it has tuple shape. */
export function parseDeepSeekModelTuple(
  value: string,
): { readonly provider: string; readonly model: string } | undefined {
  if (!value.startsWith("[")) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      parsed[0].trim() !== "" &&
      parsed[1].trim() !== ""
    ) {
      return { provider: parsed[0].trim(), model: parsed[1].trim() };
    }
  } catch {
    // Plain non-tuple model id.
  }
  return undefined;
}

function applyDefaultMark(
  models: HarnessModel[],
  configuredDefault?: string,
  fallbackDefault?: string,
  appendMissingConfigured = false,
): HarnessModel[] {
  const findMatch = (target: string | undefined): number => {
    const clean = nonEmptyString(target);
    if (clean === undefined) return -1;
    const exact = models.findIndex((m) => m.id === clean);
    if (exact !== -1) return exact;
    const tupleMatches = models
      .map((m, idx) => (parseDeepSeekModelTuple(m.id)?.model === clean ? idx : -1))
      .filter((idx) => idx !== -1);
    if (tupleMatches.length === 1) return tupleMatches[0]!;
    return -1;
  };

  const out = models.map(({ default: _prev, ...rest }) => ({ ...rest }));
  let defaultIdx = findMatch(configuredDefault);
  if (defaultIdx === -1 && configuredDefault !== undefined && appendMissingConfigured) {
    const clean = nonEmptyString(configuredDefault);
    if (clean !== undefined) {
      const tuple = parseDeepSeekModelTuple(clean);
      const known = OFFICIAL_BY_ID.get(tuple?.model ?? clean);
      out.push({
        id: clean,
        ...(known !== undefined ? { name: known.name, contextWindow: known.contextWindow } : {}),
        provider: tuple?.provider ?? OFFICIAL_PROVIDER,
      });
      defaultIdx = out.length - 1;
    }
  }
  if (defaultIdx === -1) {
    defaultIdx = findMatch(fallbackDefault);
  }
  if (defaultIdx === -1 && out.length > 0 && configuredDefault === undefined && fallbackDefault === undefined) {
    defaultIdx = 0;
  }

  return out.map((model, idx) => (idx === defaultIdx ? { ...model, default: true } : model));
}

/**
 * Extract `HarnessModel[]` from ACP `configOptions` (category `"model"` or id `"model"`),
 * supporting both grouped provider options and flat option lists.
 */
export function mapDeepSeekConfigOptionsModels(
  configOptions: unknown,
  configuredDefault?: string,
): HarnessModel[] {
  if (!Array.isArray(configOptions)) return [];
  const option = configOptions.find(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && (entry["category"] === "model" || entry["id"] === "model"),
  );
  if (option === undefined) return [];

  const currentValue = nonEmptyString(option["currentValue"]);
  const rawOptions = option["options"];
  if (!Array.isArray(rawOptions)) return [];

  const seen = new Set<string>();
  const models: HarnessModel[] = [];

  const pushChoice = (choice: Record<string, unknown>, groupId?: string): void => {
    const value = nonEmptyString(choice["value"]);
    if (value === undefined || seen.has(value)) return;
    seen.add(value);

    const tuple = parseDeepSeekModelTuple(value);
    const known = OFFICIAL_BY_ID.get(tuple?.model ?? value);
    const provider = tuple?.provider ?? nonEmptyString(groupId) ?? "deepseek";
    const name = nonEmptyString(choice["name"]) ?? known?.name ?? tuple?.model;
    models.push({
      id: value,
      ...(name === undefined ? {} : { name }),
      provider,
      ...(known === undefined ? {} : { contextWindow: known.contextWindow }),
    });
  };

  for (const entry of rawOptions) {
    if (!isRecord(entry)) continue;
    if (Array.isArray(entry["options"])) {
      const groupId = nonEmptyString(entry["group"]);
      for (const inner of entry["options"]) {
        if (isRecord(inner)) pushChoice(inner, groupId);
      }
      continue;
    }
    pushChoice(entry);
  }

  if (models.length === 0) return [];
  return applyDefaultMark(models, configuredDefault, currentValue, false);
}

function parseCordisYaml(yamlText: string): unknown {
  // `dsh --dump-config` emits `!!js` custom YAML tags that standard YAML parsers reject.
  const sanitized = yamlText.replace(/!!js\s+/g, "");
  return Bun.YAML.parse(sanitized);
}

function collectModelsFromPluginEntries(entries: readonly unknown[]): {
  readonly models: HarnessModel[];
  readonly defaultValue?: string;
} {
  const models: HarnessModel[] = [];
  const seen = new Set<string>();
  let agentDefault: string | undefined;
  let acpDefault: string | undefined;

  const pushModel = (provider: string, modelId: string, name?: string, contextWindow?: number): void => {
    const id = deepseekModelValue(provider, modelId);
    if (seen.has(id)) return;
    seen.add(id);
    const known = OFFICIAL_BY_ID.get(modelId);
    const resolvedName = name ?? known?.name;
    const resolvedContext = contextWindow ?? known?.contextWindow;
    models.push({
      id,
      ...(resolvedName === undefined ? {} : { name: resolvedName }),
      provider,
      ...(resolvedContext === undefined ? {} : { contextWindow: resolvedContext }),
    });
  };

  for (const rawEntry of entries) {
    if (!isRecord(rawEntry)) continue;
    if (rawEntry["disabled"] === true) continue;
    const pluginName = nonEmptyString(rawEntry["name"]) ?? "";
    const pluginId = nonEmptyString(rawEntry["id"]) ?? "";
    const cfg = isRecord(rawEntry["config"]) ? rawEntry["config"] : undefined;

    if (pluginName === "@deepseek-ai/dsh-agent-default-model" || pluginId === "agent-default-model") {
      const provider = nonEmptyString(cfg?.["provider"]);
      const model = nonEmptyString(cfg?.["model"]);
      if (provider !== undefined && model !== undefined) {
        agentDefault = deepseekModelValue(provider, model);
      }
      continue;
    }

    if (pluginName === "@deepseek-ai/dsh-acp" || pluginId === "acp") {
      const provider = nonEmptyString(cfg?.["provider"]);
      const model = nonEmptyString(cfg?.["model"]);
      if (provider !== undefined && model !== undefined) {
        acpDefault = deepseekModelValue(provider, model);
      }
      continue;
    }

    if (pluginName === "@deepseek-ai/dsh-llm-deepseek-api-key" || pluginId === "llm-deepseek") {
      const configuredModels = cfg?.["models"];
      if (Array.isArray(configuredModels) && configuredModels.length > 0) {
        for (const item of configuredModels) {
          if (!isRecord(item)) continue;
          const modelId = nonEmptyString(item["id"]);
          if (modelId === undefined) continue;
          pushModel(
            OFFICIAL_PROVIDER,
            modelId,
            nonEmptyString(item["name"]),
            positiveInt(item["contextWindow"]),
          );
        }
      } else {
        for (const spec of DEEPSEEK_OFFICIAL_MODELS) {
          pushModel(OFFICIAL_PROVIDER, spec.id, spec.name, spec.contextWindow);
        }
      }
      continue;
    }

    if (pluginName === "@deepseek-ai/dsh-llm-deepseek-account" || pluginId === "llm-deepseek-account") {
      for (const spec of DEEPSEEK_OFFICIAL_MODELS) {
        pushModel(ACCOUNT_PROVIDER, spec.id, spec.name, spec.contextWindow);
      }
      const overrides = cfg?.["modelOverrides"];
      if (isRecord(overrides)) {
        for (const [modelId, rawOverride] of Object.entries(overrides)) {
          const cleanId = modelId.trim();
          if (cleanId === "") continue;
          const override = isRecord(rawOverride) ? rawOverride : undefined;
          pushModel(
            ACCOUNT_PROVIDER,
            cleanId,
            nonEmptyString(override?.["name"]),
            positiveInt(override?.["contextWindow"]),
          );
        }
      }
      continue;
    }
  }

  return { models, defaultValue: agentDefault ?? acpDefault };
}

/** Parse `dsh --profile acp --dump-config` YAML output into `HarnessModel[]`. */
export function parseDeepSeekDumpConfig(
  yamlText: string,
  configuredDefault?: string,
): HarnessModel[] {
  try {
    const parsed = parseCordisYaml(yamlText);
    if (!Array.isArray(parsed)) return [];
    const { models, defaultValue } = collectModelsFromPluginEntries(parsed);
    if (models.length === 0) return [];
    return applyDefaultMark(models, configuredDefault, defaultValue, true);
  } catch {
    return [];
  }
}

/**
 * Fallback DeepSeek catalog combining `$DSH_HOME/profiles/acp/cordis.patch.yml` (if present),
 * official DeepSeek Harness models (`deepseek-flash`, `deepseek-v4-pro`), and configured default.
 */
export function readDeepSeekFallbackModels(
  home: string,
  configuredDefault?: string,
): HarnessModel[] {
  const patchPath = join(home, "profiles", "acp", "cordis.patch.yml");
  let patchDefault: string | undefined;
  const models: HarnessModel[] = [];
  const seen = new Set<string>();

  if (existsSync(patchPath)) {
    try {
      const parsed = parseCordisYaml(readFileSync(patchPath, "utf8"));
      if (Array.isArray(parsed)) {
        const extracted = collectModelsFromPluginEntries(parsed);
        patchDefault = extracted.defaultValue;
        for (const model of extracted.models) {
          if (!seen.has(model.id)) {
            seen.add(model.id);
            models.push(model);
          }
        }
      }
    } catch {
      // Ignore malformed patch files and fall back cleanly to official models.
    }
  }

  for (const spec of DEEPSEEK_OFFICIAL_MODELS) {
    const id = deepseekModelValue(OFFICIAL_PROVIDER, spec.id);
    if (!seen.has(id)) {
      seen.add(id);
      models.push({
        id,
        name: spec.name,
        provider: OFFICIAL_PROVIDER,
        contextWindow: spec.contextWindow,
      });
    }
  }

  return applyDefaultMark(
    models,
    configuredDefault,
    patchDefault ?? deepseekModelValue(OFFICIAL_PROVIDER, DEEPSEEK_OFFICIAL_MODELS[0]!.id),
    true,
  );
}
