/**
 * Model discovery helpers shared by MiniMax Code (`mcode`) and Ncode (`ncode`).
 *
 * Combines live ACP session catalogs (`models.availableModels` / `configOptions[id="model"]`),
 * read-only `<home>/config.yaml` provider definitions (`provider` and `custom_provider`), and
 * built-in MiniMax catalog fallbacks without spawning processes or mutating files on disk.
 * Never reads or returns API keys, tokens, or request headers.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { HarnessModel } from "@niwa-labs/harness";

import { parseModelSelector } from "./protocol.ts";
import type { AdvertisedModelOption } from "./protocol.ts";

const CUSTOM_PROVIDER_PREFIX = "custom_provider:";
const DEFAULT_BUILTIN_MODEL_ID = "minimax/MiniMax-M3.1-Flash";

/** Built-in MiniMax models for upstream `mcode` when no synced snapshot is present on disk. */
export const MCODE_BUILTIN_MODELS: readonly HarnessModel[] = [
  { id: "minimax/MiniMax-M4", name: "M4", provider: "minimax", contextWindow: 400_000, reasoning: true },
  { id: "minimax/MiniMax-M3.1-Flash", name: "M3.1-Flash", provider: "minimax", contextWindow: 512_000, reasoning: true },
  { id: "minimax/MiniMax-M3", name: "MiniMax-M3", provider: "minimax", contextWindow: 512_000, reasoning: true },
];

/** Built-in MiniMax models for `ncode` when no synced snapshot is present on disk. */
export const NCODE_BUILTIN_MODELS: readonly HarnessModel[] = [
  { id: "minimax/MiniMax-M4", name: "M4", provider: "minimax", contextWindow: 400_000, reasoning: true },
  { id: "minimax/DeepSeek-Flash", name: "DeepSeek-Flash", provider: "minimax", contextWindow: 400_000, reasoning: true },
  { id: "minimax/MiniMax-M3.1-Flash", name: "M3.1-Flash", provider: "minimax", contextWindow: 512_000, reasoning: true },
  { id: "minimax/MiniMax-M3", name: "MiniMax-M3", provider: "minimax", contextWindow: 512_000, reasoning: true },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** Normalize a MiniMax/Ncode selector into its base canonical `<provider>/<model>` or `<model>` id without `#variant`. */
function baseModelIdOf(raw: string | undefined): { readonly id: string; readonly provider?: string } | undefined {
  const trimmed = nonEmptyString(raw);
  if (trimmed === undefined) return undefined;
  const parsed = parseModelSelector(trimmed);
  if (parsed.ok) {
    const provider = parsed.selector.providerId || undefined;
    const id = provider !== undefined ? `${provider}/${parsed.selector.modelId}` : parsed.selector.modelId;
    return { id, ...(provider === undefined ? {} : { provider }) };
  }
  const hash = trimmed.indexOf("#");
  const base = hash === -1 ? trimmed : trimmed.slice(0, hash);
  if (base === "") return undefined;
  const slash = base.indexOf("/");
  const provider = slash > 0 ? base.slice(0, slash) : undefined;
  return { id: base, ...(provider === undefined ? {} : { provider }) };
}

function applyDefaultMark(
  models: HarnessModel[],
  preferredDefault?: string,
  fallbackDefault?: string,
): HarnessModel[] {
  const matchTarget = (raw: string | undefined): number => {
    const target = baseModelIdOf(raw);
    if (target === undefined) return -1;
    const exact = models.findIndex((m) => m.id === target.id);
    if (exact !== -1) return exact;
    if (target.provider === undefined) {
      const suffix = `/${target.id}`;
      const matches = models
        .map((m, idx) => (m.id.endsWith(suffix) ? idx : -1))
        .filter((idx) => idx !== -1);
      if (matches.length === 1) return matches[0]!;
    }
    return -1;
  };

  let defaultIdx = matchTarget(preferredDefault);
  if (defaultIdx === -1 && preferredDefault === undefined) {
    defaultIdx = matchTarget(fallbackDefault);
  } else if (defaultIdx === -1 && preferredDefault !== undefined) {
    const fallbackIdx = matchTarget(fallbackDefault);
    if (fallbackIdx !== -1) defaultIdx = fallbackIdx;
  }

  return models.map((model, idx) => {
    const { default: _prev, ...rest } = model;
    return idx === defaultIdx ? { ...rest, default: true } : rest;
  });
}

/** Convert an ACP session's advertised model catalog into deduplicated `HarnessModel[]`. */
export function mapAdvertisedMinimaxModels(
  catalog: readonly AdvertisedModelOption[],
  configuredDefault?: string,
  currentModelId?: string,
): HarnessModel[] {
  const byId = new Map<string, HarnessModel>();
  const order: string[] = [];

  for (const option of catalog) {
    const fromMeta = option.meta;
    const parsed = baseModelIdOf(option.value);
    const provider =
      nonEmptyString(fromMeta?.providerId) ?? parsed?.provider;
    const rawModelId = nonEmptyString(fromMeta?.modelId);
    const id =
      provider !== undefined && rawModelId !== undefined
        ? `${provider}/${rawModelId}`
        : parsed?.id;
    if (id === undefined) continue;

    const name = nonEmptyString(option.name);
    const contextWindow = positiveInt(fromMeta?.contextLimit);
    const thinking = fromMeta?.thinking;
    const hasReasoning =
      thinking !== undefined
        ? thinking.mode !== "disabled" && (thinking.mode !== undefined || (thinking.effortOptions?.length ?? 0) > 0)
        : fromMeta?.variant !== undefined
          ? fromMeta.variant !== "" && fromMeta.variant !== "none-thinking"
          : undefined;

    const existing = byId.get(id);
    if (existing === undefined) {
      order.push(id);
      byId.set(id, {
        id,
        ...(name === undefined ? {} : { name }),
        ...(provider === undefined ? {} : { provider }),
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(hasReasoning === undefined ? {} : { reasoning: hasReasoning }),
      });
    } else {
      byId.set(id, {
        ...existing,
        ...(existing.name === undefined && name !== undefined ? { name } : {}),
        ...(existing.contextWindow === undefined && contextWindow !== undefined ? { contextWindow } : {}),
        ...(hasReasoning === true ? { reasoning: true } : {}),
      });
    }
  }

  const models = order.map((id) => byId.get(id)!);
  return applyDefaultMark(models, configuredDefault, currentModelId);
}

function collectProviderModels(
  providerId: string,
  rawProvider: Record<string, unknown>,
  target: Map<string, HarnessModel>,
  order: string[],
): boolean {
  if (rawProvider["enabled"] === false) return false;
  const rawModels = rawProvider["models"];
  if (!isRecord(rawModels)) return false;

  const modelKeys = Object.keys(rawModels);
  if (modelKeys.length === 0) return false;

  const orderedKeys: string[] = [];
  const seenKeys = new Set<string>();
  const rawOrder = rawProvider["model_order"];
  if (Array.isArray(rawOrder)) {
    for (const item of rawOrder) {
      if (typeof item === "string" && Object.hasOwn(rawModels, item) && !seenKeys.has(item)) {
        seenKeys.add(item);
        orderedKeys.push(item);
      }
    }
  }
  for (const key of modelKeys) {
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      orderedKeys.push(key);
    }
  }

  let addedAny = false;
  for (const modelKey of orderedKeys) {
    const modelId = modelKey.trim();
    if (modelId === "") continue;
    const entry = rawModels[modelKey];
    const id = modelId.startsWith(`${providerId}/`) ? modelId : `${providerId}/${modelId}`;
    if (target.has(id)) continue;

    let name: string | undefined;
    let contextWindow: number | undefined;
    let reasoning: boolean | undefined;

    if (isRecord(entry)) {
      if (entry["enabled"] === false) continue;
      name = nonEmptyString(entry["name"]);
      const limit = isRecord(entry["limit"]) ? entry["limit"] : undefined;
      contextWindow = positiveInt(limit?.["context"]);
      if (typeof entry["reasoning"] === "boolean") {
        reasoning = entry["reasoning"];
      } else if (isRecord(entry["thinking"]) || isRecord(entry["thinking_config"])) {
        reasoning = true;
      }
    }

    order.push(id);
    target.set(id, {
      id,
      ...(name === undefined ? {} : { name }),
      provider: providerId,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(reasoning === undefined ? {} : { reasoning }),
    });
    addedAny = true;
  }

  return addedAny;
}

/**
 * Read configured and custom providers/models from `<home>/config.yaml` (read-only, zero side
 * effects) and combine with built-in MiniMax models when no synced `minimax` catalog exists.
 */
export function readMinimaxConfigModels(
  home: string,
  options: {
    readonly defaultModel?: string;
    readonly builtinModels?: readonly HarnessModel[];
  } = {},
): HarnessModel[] {
  const builtinModels = options.builtinModels ?? MCODE_BUILTIN_MODELS;
  const configPath = join(home, "config.yaml");
  const byId = new Map<string, HarnessModel>();
  const order: string[] = [];

  let configDefaultModel: string | undefined;
  let minimaxLoaded = false;
  let minimaxExplicitlyDisabled = false;

  if (existsSync(configPath)) {
    try {
      const text = readFileSync(configPath, "utf8");
      const parsed = Bun.YAML.parse(text);
      if (isRecord(parsed)) {
        configDefaultModel = nonEmptyString(parsed["defaultModel"]);

        const providers = parsed["provider"];
        if (isRecord(providers)) {
          for (const [providerKey, rawProvider] of Object.entries(providers)) {
            const providerId = providerKey.trim();
            if (providerId === "" || !isRecord(rawProvider)) continue;
            if (providerId === "minimax" && rawProvider["enabled"] === false) {
              minimaxExplicitlyDisabled = true;
              continue;
            }
            const added = collectProviderModels(providerId, rawProvider, byId, order);
            if (providerId === "minimax" && added) minimaxLoaded = true;
          }
        }

        const customProviders = parsed["custom_provider"];
        if (isRecord(customProviders)) {
          for (const [customKey, rawProvider] of Object.entries(customProviders)) {
            const trimmedKey = customKey.trim();
            if (trimmedKey === "" || !isRecord(rawProvider)) continue;
            const providerId = trimmedKey.startsWith(CUSTOM_PROVIDER_PREFIX)
              ? trimmedKey
              : `${CUSTOM_PROVIDER_PREFIX}${trimmedKey}`;
            collectProviderModels(providerId, rawProvider, byId, order);
          }
        }
      }
    } catch {
      // Unreadable or malformed config.yaml falls back cleanly to built-in models.
    }
  }

  if (!minimaxLoaded && !minimaxExplicitlyDisabled) {
    for (const model of builtinModels) {
      if (!byId.has(model.id)) {
        order.push(model.id);
        byId.set(model.id, { ...model });
      }
    }
  }

  const configuredDefault = nonEmptyString(options.defaultModel);
  const effectiveDefault = configuredDefault ?? configDefaultModel;

  const models = order.map((id) => byId.get(id)!);
  if (effectiveDefault !== undefined) {
    const parsedDefault = baseModelIdOf(effectiveDefault);
    if (
      parsedDefault !== undefined &&
      !models.some((m) => m.id === parsedDefault.id || (parsedDefault.provider === undefined && m.id.endsWith(`/${parsedDefault.id}`)))
    ) {
      models.push({
        id: parsedDefault.id,
        ...(parsedDefault.provider === undefined ? {} : { provider: parsedDefault.provider }),
      });
    }
  }

  return applyDefaultMark(models, effectiveDefault, DEFAULT_BUILTIN_MODEL_ID);
}
