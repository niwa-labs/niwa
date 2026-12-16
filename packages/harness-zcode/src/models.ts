/**
 * Model discovery helpers for ZCode (`@niwa-labs/harness-zcode`).
 *
 * Combines:
 * - Live `availableModels` captured from session creation / capabilities when present
 * - `<home>/v2/provider_config.json` (enabled providers only: template inheritance, `personalModelIds`,
 *   `modelOrder`, `providerModelRules`, `manualProviderModelRules`)
 * - `<home>/v2/runtime/provider/<arch>/<version>/endpoint-<hash>/zcode-builtin.json` (or `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`)
 *   for template defaults, model metadata, and builtin providers
 *
 * Security: never reads, logs, or includes any API keys, tokens, headers, or credential fields.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { HarnessModel } from "@niwa-labs/harness";

/** Environment variable pointing directly at a `zcode-builtin.json` file. */
export const ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV = "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const clean = nonEmptyString(item);
    if (clean !== undefined && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

interface ModelRuleOverride {
  readonly enabled?: boolean;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly reasoning?: boolean;
}

interface PatternModelRule {
  readonly pattern: RegExp;
  readonly contextWindow?: number;
  readonly reasoning?: boolean;
}

interface BuiltinTemplateInfo {
  readonly builtinModelIds: readonly string[];
  readonly modelOrder: readonly string[];
}

interface BuiltinProviderInfo {
  readonly providerId: string;
  readonly templateId?: string;
  readonly enabled: boolean;
  readonly builtinModelIds: readonly string[];
  readonly modelOrder: readonly string[];
}

interface ParsedBuiltinConfig {
  readonly templates: ReadonlyMap<string, BuiltinTemplateInfo>;
  readonly templateModelRules: ReadonlyMap<string, ModelRuleOverride>;
  readonly providerRules: readonly BuiltinProviderInfo[];
  readonly builtinProviderModelRules: ReadonlyMap<string, ModelRuleOverride>;
  readonly modelRules: readonly PatternModelRule[];
}

function ruleKey(scopeId: string, modelId: string): string {
  return `${scopeId}\0${modelId}`;
}

function extractRuleOverride(rawConfig: unknown): ModelRuleOverride {
  if (!isRecord(rawConfig)) return {};
  const enabled = typeof rawConfig["enabled"] === "boolean" ? rawConfig["enabled"] : undefined;
  const props = isRecord(rawConfig["properties"]) ? rawConfig["properties"] : undefined;
  const name = nonEmptyString(props?.["displayName"]) ?? nonEmptyString(props?.["name"]) ?? nonEmptyString(rawConfig["displayName"]);
  const contextWindow = positiveInt(props?.["contextWindow"]);
  let reasoning: boolean | undefined;
  if (typeof props?.["reasoning"] === "boolean") {
    reasoning = props["reasoning"];
  } else if (isRecord(rawConfig["optionSpecs"]) && Object.hasOwn(rawConfig["optionSpecs"], "reasoningLevel")) {
    reasoning = true;
  }
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(name === undefined ? {} : { name }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(reasoning === undefined ? {} : { reasoning }),
  };
}

function mergeOverrides(...overrides: ReadonlyArray<ModelRuleOverride | undefined>): ModelRuleOverride {
  let enabled: boolean | undefined;
  let name: string | undefined;
  let contextWindow: number | undefined;
  let reasoning: boolean | undefined;
  for (const override of overrides) {
    if (override === undefined) continue;
    if (override.enabled !== undefined) enabled = override.enabled;
    if (override.name !== undefined) name = override.name;
    if (override.contextWindow !== undefined) contextWindow = override.contextWindow;
    if (override.reasoning !== undefined) reasoning = override.reasoning;
  }
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(name === undefined ? {} : { name }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(reasoning === undefined ? {} : { reasoning }),
  };
}

function parseSemverKey(version: string): { readonly parts: [number, number, number]; readonly stable: boolean } {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(version.trim());
  if (!match) return { parts: [-1, -1, -1], stable: false };
  return {
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    stable: match[4] === undefined,
  };
}

function compareSemverDesc(a: string, b: string): number {
  const pa = parseSemverKey(a);
  const pb = parseSemverKey(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.parts[i]! !== pb.parts[i]!) return pb.parts[i]! - pa.parts[i]!;
  }
  if (pa.stable !== pb.stable) return pa.stable ? -1 : 1;
  return b.localeCompare(a);
}

function currentPlatformArch(): string {
  const arch =
    process.arch === "arm64"
      ? "aarch64"
      : process.arch === "x64"
        ? "x86_64"
        : process.arch;
  return `${process.platform}-${arch}`;
}

/** Locate the active `zcode-builtin.json` from env override or `<home>/v2/runtime/provider/`. */
export function resolveZcodeBuiltinConfigPath(
  home: string,
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const explicit =
    nonEmptyString(env?.[ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV]) ??
    (env === undefined ? nonEmptyString(process.env[ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV]) : undefined);
  if (explicit !== undefined && existsSync(explicit)) {
    return explicit;
  }

  const providerRoot = join(home, "v2", "runtime", "provider");
  if (!existsSync(providerRoot)) return undefined;

  let topDirs: string[];
  try {
    topDirs = readdirSync(providerRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return undefined;
  }

  const preferredArch = currentPlatformArch();
  const archDirs = topDirs
    .filter((name) => name !== "bundled")
    .sort((a, b) => {
      if (a === preferredArch) return -1;
      if (b === preferredArch) return 1;
      return a.localeCompare(b);
    });

  for (const archDir of archDirs) {
    const archPath = join(providerRoot, archDir);
    let versionDirs: string[];
    try {
      versionDirs = readdirSync(archPath, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(compareSemverDesc);
    } catch {
      continue;
    }

    for (const versionDir of versionDirs) {
      const versionPath = join(archPath, versionDir);
      let endpointDirs: string[];
      try {
        endpointDirs = readdirSync(versionPath, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && entry.name.startsWith("endpoint-"))
          .map((entry) => entry.name);
      } catch {
        continue;
      }

      const candidates: Array<{ path: string; mtimeMs: number }> = [];
      for (const endpointDir of endpointDirs) {
        const candidate = join(versionPath, endpointDir, "zcode-builtin.json");
        if (!existsSync(candidate)) continue;
        try {
          candidates.push({ path: candidate, mtimeMs: statSync(candidate).mtimeMs });
        } catch {
          candidates.push({ path: candidate, mtimeMs: 0 });
        }
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return candidates[0]!.path;
      }
    }
  }

  const bundled = join(providerRoot, "bundled", "zcode-builtin.json");
  return existsSync(bundled) ? bundled : undefined;
}

function parseBuiltinConfig(path: string | undefined): ParsedBuiltinConfig {
  const templates = new Map<string, BuiltinTemplateInfo>();
  const templateModelRules = new Map<string, ModelRuleOverride>();
  const providerRules: BuiltinProviderInfo[] = [];
  const builtinProviderModelRules = new Map<string, ModelRuleOverride>();
  const modelRules: PatternModelRule[] = [];

  if (path === undefined || !existsSync(path)) {
    return { templates, templateModelRules, providerRules, builtinProviderModelRules, modelRules };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return { templates, templateModelRules, providerRules, builtinProviderModelRules, modelRules };
  }

  const config = isRecord(parsed) && isRecord(parsed["config"]) ? parsed["config"] : undefined;
  if (config === undefined) {
    return { templates, templateModelRules, providerRules, builtinProviderModelRules, modelRules };
  }

  const providerConfigRules = isRecord(config["providerConfigRules"]) ? config["providerConfigRules"] : undefined;
  const rawTemplates = providerConfigRules?.["templateRules"];
  if (Array.isArray(rawTemplates)) {
    for (const entry of rawTemplates) {
      if (!isRecord(entry)) continue;
      const templateId = nonEmptyString(entry["templateId"]);
      const cfg = isRecord(entry["config"]) ? entry["config"] : undefined;
      if (templateId === undefined || cfg === undefined) continue;
      templates.set(templateId, {
        builtinModelIds: stringList(cfg["builtinModelIds"]),
        modelOrder: stringList(cfg["modelOrder"]),
      });
    }
  }

  const rawProviders = providerConfigRules?.["providerRules"];
  if (Array.isArray(rawProviders)) {
    for (const entry of rawProviders) {
      if (!isRecord(entry)) continue;
      const providerId = nonEmptyString(entry["providerId"]);
      const cfg = isRecord(entry["config"]) ? entry["config"] : undefined;
      if (providerId === undefined) continue;
      const templateId = nonEmptyString(entry["templateId"]);
      providerRules.push({
        providerId,
        ...(templateId === undefined ? {} : { templateId }),
        enabled: entry["enabled"] !== false,
        builtinModelIds: stringList(cfg?.["builtinModelIds"]),
        modelOrder: stringList(cfg?.["modelOrder"]),
      });
    }
  }

  const modelConfigRules = isRecord(config["modelConfigRules"]) ? config["modelConfigRules"] : undefined;
  const rawTemplateModelRules = modelConfigRules?.["templateModelRules"];
  if (Array.isArray(rawTemplateModelRules)) {
    for (const entry of rawTemplateModelRules) {
      if (!isRecord(entry)) continue;
      const templateId = nonEmptyString(entry["templateId"]);
      const modelId = nonEmptyString(entry["modelId"]);
      if (templateId === undefined || modelId === undefined) continue;
      const key = ruleKey(templateId, modelId);
      templateModelRules.set(key, mergeOverrides(templateModelRules.get(key), extractRuleOverride(entry["config"])));
    }
  }

  const rawBuiltinProviderModelRules = modelConfigRules?.["builtinProviderModelRules"];
  if (Array.isArray(rawBuiltinProviderModelRules)) {
    for (const entry of rawBuiltinProviderModelRules) {
      if (!isRecord(entry)) continue;
      const providerId = nonEmptyString(entry["providerId"]);
      const modelId = nonEmptyString(entry["modelId"]);
      if (providerId === undefined || modelId === undefined) continue;
      const key = ruleKey(providerId, modelId);
      builtinProviderModelRules.set(
        key,
        mergeOverrides(builtinProviderModelRules.get(key), extractRuleOverride(entry["config"])),
      );
    }
  }

  const rawModelRules = modelConfigRules?.["modelRules"];
  if (Array.isArray(rawModelRules)) {
    for (const entry of rawModelRules) {
      if (!isRecord(entry)) continue;
      const matchStr = nonEmptyString(entry["modelMatch"]);
      if (matchStr === undefined) continue;
      const extracted = extractRuleOverride(entry["config"]);
      if (extracted.contextWindow === undefined && extracted.reasoning === undefined) continue;
      try {
        modelRules.push({
          pattern: new RegExp(`^(?:${matchStr})$`, "i"),
          ...(extracted.contextWindow === undefined ? {} : { contextWindow: extracted.contextWindow }),
          ...(extracted.reasoning === undefined ? {} : { reasoning: extracted.reasoning }),
        });
      } catch {
        // Ignore invalid regex rules.
      }
    }
  }

  return { templates, templateModelRules, providerRules, builtinProviderModelRules, modelRules };
}

function matchPatternRules(modelId: string, rules: readonly PatternModelRule[]): ModelRuleOverride {
  let contextWindow: number | undefined;
  let reasoning: boolean | undefined;
  for (const rule of rules) {
    if (!rule.pattern.test(modelId)) continue;
    if (rule.contextWindow !== undefined) contextWindow = rule.contextWindow;
    if (rule.reasoning !== undefined) reasoning = rule.reasoning;
  }
  return {
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(reasoning === undefined ? {} : { reasoning }),
  };
}

function orderModelIds(candidates: readonly string[], order: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of candidates) {
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  if (order.length === 0) return unique;
  const candidateSet = new Set(unique);
  const sorted: string[] = [];
  const placed = new Set<string>();
  for (const id of order) {
    if (candidateSet.has(id) && !placed.has(id)) {
      placed.add(id);
      sorted.push(id);
    }
  }
  for (const id of unique) {
    if (!placed.has(id)) {
      placed.add(id);
      sorted.push(id);
    }
  }
  return sorted;
}

function formatZcodeModelId(providerId: string | undefined, modelId: string): string {
  if (providerId === undefined || providerId === "") return modelId;
  return `${providerId}/${modelId}`;
}

function applyDefaultMark(models: HarnessModel[], defaultModel?: string): HarnessModel[] {
  const trimmedDefault = nonEmptyString(defaultModel);
  if (trimmedDefault === undefined) return models;

  let matched = false;
  const out = models.map((model) => {
    const { default: _prev, ...rest } = model;
    if (model.id === trimmedDefault) {
      matched = true;
      return { ...rest, default: true };
    }
    return rest;
  });

  if (!matched) {
    const slash = trimmedDefault.indexOf("/");
    const provider = slash > 0 ? trimmedDefault.slice(0, slash) : undefined;
    out.push({
      id: trimmedDefault,
      ...(provider === undefined ? {} : { provider }),
      default: true,
    });
  }
  return out;
}

/**
 * Extract live `availableModels` from a ZCode server response payload when present
 * (e.g. `availableModels` or `models.availableModels`), ignoring any non-model fields.
 */
export function extractZcodeLiveModels(payload: unknown, defaultModel?: string): HarnessModel[] {
  if (!isRecord(payload)) return [];
  const nestedModels = isRecord(payload["models"]) ? payload["models"] : undefined;
  const rawList = Array.isArray(payload["availableModels"])
    ? payload["availableModels"]
    : Array.isArray(nestedModels?.["availableModels"])
      ? nestedModels["availableModels"]
      : undefined;
  if (rawList === undefined || rawList.length === 0) return [];

  const currentModelId =
    nonEmptyString(nestedModels?.["currentModelId"]) ?? nonEmptyString(payload["currentModelId"]);

  const seen = new Set<string>();
  const models: HarnessModel[] = [];
  for (const entry of rawList) {
    if (!isRecord(entry)) continue;
    const rawId = nonEmptyString(entry["modelId"]) ?? nonEmptyString(entry["id"]);
    if (rawId === undefined) continue;
    const rawProvider = nonEmptyString(entry["providerId"]) ?? nonEmptyString(entry["provider"]);
    const id =
      rawProvider !== undefined && !rawId.startsWith(`${rawProvider}/`)
        ? `${rawProvider}/${rawId}`
        : rawId;
    if (seen.has(id)) continue;
    seen.add(id);

    const slash = id.indexOf("/");
    const provider = rawProvider ?? (slash > 0 ? id.slice(0, slash) : undefined);
    const name = nonEmptyString(entry["name"]) ?? nonEmptyString(entry["displayName"]);
    const contextWindow = positiveInt(entry["contextWindow"]);
    const reasoning = typeof entry["reasoning"] === "boolean" ? entry["reasoning"] : undefined;
    models.push({
      id,
      ...(name === undefined ? {} : { name }),
      ...(provider === undefined ? {} : { provider }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(reasoning === undefined ? {} : { reasoning }),
    });
  }

  const effectiveDefault = nonEmptyString(defaultModel) ?? currentModelId;
  return effectiveDefault === undefined ? models : applyDefaultMark(models, effectiveDefault);
}

/**
 * Read enabled models from `<home>/v2/provider_config.json` and `zcode-builtin.json`
 * without ever reading or returning API keys or credentials.
 */
export function readZcodeConfiguredModels(
  home: string,
  options: {
    readonly defaultModel?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): HarnessModel[] {
  const builtinPath = resolveZcodeBuiltinConfigPath(home, options.env);
  const builtin = parseBuiltinConfig(builtinPath);

  const personalPath = join(home, "v2", "provider_config.json");
  let personalDoc: Record<string, unknown> | undefined;
  if (existsSync(personalPath)) {
    try {
      const parsed = JSON.parse(readFileSync(personalPath, "utf8")) as unknown;
      if (isRecord(parsed) && isRecord(parsed["config"])) {
        personalDoc = parsed["config"];
      }
    } catch {
      // Malformed provider_config.json falls back cleanly to builtin config.
    }
  }

  const providerModelRules = new Map<string, ModelRuleOverride>();
  const manualModelsByProvider = new Map<string, string[]>();

  if (personalDoc !== undefined) {
    const modelConfigRules = isRecord(personalDoc["modelConfigRules"]) ? personalDoc["modelConfigRules"] : undefined;
    const rawProviderModelRules = modelConfigRules?.["providerModelRules"];
    if (Array.isArray(rawProviderModelRules)) {
      for (const entry of rawProviderModelRules) {
        if (!isRecord(entry)) continue;
        const providerId = nonEmptyString(entry["providerId"]);
        const modelId = nonEmptyString(entry["modelId"]);
        if (providerId === undefined || modelId === undefined) continue;
        const key = ruleKey(providerId, modelId);
        providerModelRules.set(key, mergeOverrides(providerModelRules.get(key), extractRuleOverride(entry["config"])));
      }
    }
    const rawManualRules = modelConfigRules?.["manualProviderModelRules"];
    if (Array.isArray(rawManualRules)) {
      for (const entry of rawManualRules) {
        if (!isRecord(entry)) continue;
        const providerId = nonEmptyString(entry["providerId"]);
        const modelId = nonEmptyString(entry["modelId"]);
        if (providerId === undefined || modelId === undefined) continue;
        const list = manualModelsByProvider.get(providerId) ?? [];
        if (!list.includes(modelId)) {
          list.push(modelId);
          manualModelsByProvider.set(providerId, list);
        }
        const key = ruleKey(providerId, modelId);
        providerModelRules.set(key, mergeOverrides(providerModelRules.get(key), extractRuleOverride(entry["config"])));
      }
    }
  }

  const results: HarnessModel[] = [];
  const seenFullIds = new Set<string>();
  const personalProviderIds = new Set<string>();

  const emitModel = (
    providerId: string,
    modelId: string,
    override: ModelRuleOverride,
  ): void => {
    const fullId = formatZcodeModelId(providerId, modelId);
    if (seenFullIds.has(fullId)) return;
    seenFullIds.add(fullId);
    results.push({
      id: fullId,
      ...(override.name === undefined ? {} : { name: override.name }),
      provider: providerId,
      ...(override.contextWindow === undefined ? {} : { contextWindow: override.contextWindow }),
      ...(override.reasoning === undefined ? {} : { reasoning: override.reasoning }),
    });
  };

  // 1. Enabled personal providers from `<home>/v2/provider_config.json`, ordered by `providerOrder`.
  if (personalDoc !== undefined) {
    const providerOrder = stringList(personalDoc["providerOrder"]);
    const providerConfigRules = isRecord(personalDoc["providerConfigRules"])
      ? personalDoc["providerConfigRules"]
      : undefined;
    const rawRules = Array.isArray(providerConfigRules?.["providerRules"])
      ? providerConfigRules["providerRules"].filter(isRecord)
      : [];

    const byId = new Map<string, Record<string, unknown>>();
    const orderedIds: string[] = [];
    for (const rule of rawRules) {
      const providerId = nonEmptyString(rule["providerId"]);
      if (providerId === undefined || byId.has(providerId)) continue;
      byId.set(providerId, rule);
    }
    for (const id of providerOrder) {
      if (byId.has(id)) orderedIds.push(id);
    }
    for (const id of byId.keys()) {
      if (!orderedIds.includes(id)) orderedIds.push(id);
    }

    for (const providerId of orderedIds) {
      const rule = byId.get(providerId)!;
      personalProviderIds.add(providerId);
      if (rule["enabled"] === false) continue;

      const templateId = nonEmptyString(rule["templateId"]);
      const template = templateId === undefined ? undefined : builtin.templates.get(templateId);
      const cfg = isRecord(rule["config"]) ? rule["config"] : undefined;

      const personalModelIds = stringList(cfg?.["personalModelIds"]);
      const personalSet = new Set(personalModelIds);
      const explicitBuiltinIds = stringList(cfg?.["builtinModelIds"]);
      const manualIds = manualModelsByProvider.get(providerId) ?? [];
      const modelOrder = stringList(cfg?.["modelOrder"]);

      const inheritedIds = template?.builtinModelIds ?? [];
      const rawCandidates = [...inheritedIds, ...explicitBuiltinIds, ...personalModelIds, ...manualIds];
      const candidates = rawCandidates.length > 0 ? rawCandidates : modelOrder;
      const orderedModels = orderModelIds(candidates, modelOrder.length > 0 ? modelOrder : (template?.modelOrder ?? []));

      for (const modelId of orderedModels) {
        const patternMeta = matchPatternRules(modelId, builtin.modelRules);
        const templateRule =
          templateId === undefined ? undefined : builtin.templateModelRules.get(ruleKey(templateId, modelId));
        const personalRule = providerModelRules.get(ruleKey(providerId, modelId));
        const merged = mergeOverrides(
          patternMeta,
          personalSet.has(modelId) ? { ...templateRule, enabled: undefined } : templateRule,
          personalRule,
        );
        if (merged.enabled === false) continue;
        emitModel(providerId, modelId, merged);
      }
    }
  }

  // 2. Enabled builtin providers from `zcode-builtin.json` not overridden/disabled in `provider_config.json`.
  for (const builtinProvider of builtin.providerRules) {
    if (personalProviderIds.has(builtinProvider.providerId)) continue;
    if (!builtinProvider.enabled) continue;

    const template =
      builtinProvider.templateId === undefined ? undefined : builtin.templates.get(builtinProvider.templateId);
    const candidates = [
      ...(template?.builtinModelIds ?? []),
      ...builtinProvider.builtinModelIds,
    ];
    const orderedModels = orderModelIds(
      candidates,
      builtinProvider.modelOrder.length > 0 ? builtinProvider.modelOrder : (template?.modelOrder ?? []),
    );

    for (const modelId of orderedModels) {
      const patternMeta = matchPatternRules(modelId, builtin.modelRules);
      const templateRule =
        builtinProvider.templateId === undefined
          ? undefined
          : builtin.templateModelRules.get(ruleKey(builtinProvider.templateId, modelId));
      const builtinRule = builtin.builtinProviderModelRules.get(ruleKey(builtinProvider.providerId, modelId));
      const personalRule = providerModelRules.get(ruleKey(builtinProvider.providerId, modelId));
      const merged = mergeOverrides(patternMeta, templateRule, builtinRule, personalRule);
      if (merged.enabled === false) continue;
      emitModel(builtinProvider.providerId, modelId, merged);
    }
  }

  return applyDefaultMark(results, options.defaultModel);
}
