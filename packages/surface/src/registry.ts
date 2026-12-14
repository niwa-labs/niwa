/**
 * Surface Registry: validates all offered Sources, Slices, UI Modules,
 * custom views, inheritance graphs, placements, and tuning rules at setup time (§2.2, §2.5).
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { z } from "zod";

import { compactJsonSchema, toJsonSchema, type JsonSchema } from "@niwa-labs/core";
import type { Offered } from "@niwa-labs/plugin";

import {
  DEFAULT_NAV,
  SAFE_ID_PATTERN,
  SEVERITIES,
  type CatalogScreenSpec,
  type CatalogUiModule,
  type EntityKind,
  type ModuleId,
  type PlacementSpec,
  type PlacementValue,
  type RecordRendererSpec,
  type RelatedSectionSpec,
  type ScreenId,
  type SliceId,
  type SliceSpec,
  type SliceTune,
  type Source,
  type SourceId,
  type SurfacesOptions,
  type UiModule,
  type ViewDefinition,
  type ViewId,
  type ViewSectionSpec,
  type ViewSpec,
} from "./contract.ts";
import { BUILTIN_VIEWS, DEFAULT_PLACEMENTS } from "./views.ts";

export class SurfaceConfigError extends Error {
  readonly code = "SURFACE_CONFIG_ERROR" as const;
  constructor(message: string) {
    super(message);
    this.name = "SurfaceConfigError";
  }
}

export interface RegisteredScreen {
  readonly moduleId: ModuleId;
  readonly plugin: string;
  readonly spec: CatalogScreenSpec;
  readonly zodParams?: z.ZodType<Record<string, unknown>>;
}

export interface RegisteredRelated {
  readonly moduleId: ModuleId;
  readonly plugin: string;
  readonly spec: RelatedSectionSpec;
}

export interface RegisteredRecordRenderer {
  readonly moduleId: ModuleId;
  readonly plugin: string;
  readonly spec: RecordRendererSpec;
}

export interface RegisteredSlice {
  readonly plugin: string;
  readonly spec: SliceSpec<any>;
  readonly sourceId: SourceId;
}

export interface SurfaceRegistry {
  readonly sources: ReadonlyMap<SourceId, { readonly plugin: string; readonly source: Source<any, any, any> }>;
  readonly slices: ReadonlyMap<SliceId, RegisteredSlice>;
  readonly modules: readonly CatalogUiModule[];
  readonly modulesById: ReadonlyMap<ModuleId, CatalogUiModule>;
  readonly screensById: ReadonlyMap<ScreenId, RegisteredScreen>;
  readonly entityOwners: ReadonlyMap<EntityKind, RegisteredScreen>;
  readonly relatedByKind: ReadonlyMap<EntityKind, readonly RegisteredRelated[]>;
  readonly recordRenderers: ReadonlyMap<string, RegisteredRecordRenderer>;
  readonly views: ReadonlyMap<ViewId, ViewSpec>;
  readonly placements: ReadonlyMap<string, PlacementValue>;
  readonly tune: ReadonlyMap<SliceId, SliceTune>;
  readonly nav: readonly string[];
  readonly favorites: readonly string[];
  readonly configVersion: string;
}

function isZodSchema(value: unknown): value is z.ZodType<Record<string, unknown>> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { safeParse?: unknown }).safeParse === "function" &&
    typeof (value as { parse?: unknown }).parse === "function"
  );
}

function normalizeScreenParams(
  moduleId: string,
  screenId: string,
  params: z.ZodType<Record<string, unknown>> | JsonSchema,
): { readonly jsonSchema: JsonSchema; readonly zodParams?: z.ZodType<Record<string, unknown>> } {
  if (isZodSchema(params)) {
    try {
      const jsonSchema = compactJsonSchema(toJsonSchema(params, "input"));
      return { jsonSchema, zodParams: params };
    } catch (err) {
      throw new SurfaceConfigError(
        `ui module "${moduleId}" screen "${screenId}": invalid Zod params schema: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw new SurfaceConfigError(
      `ui module "${moduleId}" screen "${screenId}": params must be a Zod schema or JSON Schema object`,
    );
  }
  return { jsonSchema: params };
}

function computeModuleDigest(mod: UiModule): string {
  if (mod.digest !== undefined && mod.digest.length > 0) return mod.digest;
  const hash = createHash("sha256");
  hash.update(`module:${mod.id}\0entry:${mod.entry}\0`);
  if (existsSync(mod.entry)) {
    try {
      hash.update(readFileSync(mod.entry));
    } catch {
      // Fallback to manifest structure if entry is not a readable file (e.g. directory or virtual).
    }
  }
  for (const style of mod.styles ?? []) {
    hash.update(`style:${style}\0`);
    if (existsSync(style)) {
      try {
        hash.update(readFileSync(style));
      } catch {
        // Ignore unreadable style paths in digest calculation.
      }
    }
  }
  for (const screen of mod.screens) {
    hash.update(`screen:${screen.id}:${screen.owns ?? ""}:${screen.layouts.join(",")}\0`);
  }
  return `sha256:${hash.digest("hex").slice(0, 32)}`;
}

function resolveAllViews(
  customViews: Readonly<Record<ViewId, ViewDefinition>>,
  registeredSlices: ReadonlyMap<SliceId, RegisteredSlice>,
): Map<ViewId, ViewSpec> {
  const raw = new Map<ViewId, ViewDefinition>();
  for (const [id, spec] of Object.entries(BUILTIN_VIEWS)) {
    raw.set(id, spec);
  }
  const userViewIds = new Set<ViewId>();
  for (const [id, def] of Object.entries(customViews)) {
    if (!SAFE_ID_PATTERN.test(id)) {
      throw new SurfaceConfigError(`surface view id "${id}" is invalid`);
    }
    raw.set(id, def);
    userViewIds.add(id);
  }

  // Validate explicit slice references in user-defined views (typos fail fast at setup!).
  for (const id of userViewIds) {
    const def = raw.get(id)!;
    if (def.kind === "view") {
      for (const section of def.sections) {
        for (const sliceId of section.select) {
          if (!registeredSlices.has(sliceId)) {
            throw new SurfaceConfigError(
              `surface view "${id}" references unknown slice "${sliceId}"`,
            );
          }
        }
      }
    } else {
      for (const section of def.addSections ?? []) {
        for (const sliceId of section.select) {
          if (!registeredSlices.has(sliceId)) {
            throw new SurfaceConfigError(
              `surface view "${id}" references unknown slice "${sliceId}"`,
            );
          }
        }
      }
      for (const sliceId of def.includeSlices ?? []) {
        if (!registeredSlices.has(sliceId)) {
          throw new SurfaceConfigError(
            `surface view "${id}" includeSlices references unknown slice "${sliceId}"`,
          );
        }
      }
    }
  }

  const resolved = new Map<ViewId, ViewSpec>();
  const visiting = new Set<ViewId>();

  const resolveOne = (id: ViewId, stack: ViewId[]): ViewSpec => {
    const existing = resolved.get(id);
    if (existing !== undefined) return existing;
    const def = raw.get(id);
    if (def === undefined) {
      throw new SurfaceConfigError(`surface view "${id}" does not exist`);
    }
    if (visiting.has(id)) {
      throw new SurfaceConfigError(`surface view inheritance cycle: ${[...stack, id].join(" -> ")}`);
    }
    visiting.add(id);
    let result: ViewSpec;
    if (def.kind === "view") {
      result = def;
    } else {
      if (!raw.has(def.base)) {
        throw new SurfaceConfigError(`surface view "${id}" extends unknown base view "${def.base}"`);
      }
      const parent = resolveOne(def.base, [...stack, id]);
      const omitted = new Set(def.omitSections ?? []);
      const excludedSlices = new Set(def.excludeSlices ?? []);
      const sections: ViewSectionSpec[] = [];
      for (const sec of parent.sections) {
        const secId = sec.id ?? sec.title;
        if (omitted.has(secId) || omitted.has(sec.title)) continue;
        const filteredSelect = sec.select.filter((s) => !excludedSlices.has(s));
        if (filteredSelect.length === 0) continue;
        sections.push({
          ...sec,
          select: filteredSelect,
        });
      }
      if (def.includeSlices !== undefined && def.includeSlices.length > 0) {
        sections.push({
          id: `${id}.extra`,
          title: "Additional",
          select: [...def.includeSlices],
        });
      }
      if (def.addSections !== undefined) {
        sections.push(...def.addSections);
      }
      result = {
        kind: "view",
        sections,
        ...(def.minSeverity !== undefined
          ? { minSeverity: def.minSeverity }
          : parent.minSeverity !== undefined
            ? { minSeverity: parent.minSeverity }
            : {}),
        ...(def.maxItems !== undefined
          ? { maxItems: def.maxItems }
          : parent.maxItems !== undefined
            ? { maxItems: parent.maxItems }
            : {}),
        ...(def.includeGlobalUrgent !== undefined
          ? { includeGlobalUrgent: def.includeGlobalUrgent }
          : parent.includeGlobalUrgent !== undefined
            ? { includeGlobalUrgent: parent.includeGlobalUrgent }
            : {}),
      };
    }
    visiting.delete(id);
    resolved.set(id, result);
    return result;
  };

  for (const id of raw.keys()) {
    resolveOne(id, []);
  }
  return resolved;
}

/**
 * Assemble and strictly validate the complete SurfaceRegistry from offered
 * sources, slices, UI modules, and host `surfaces(opts)` configuration.
 */
export function buildSurfaceRegistry(params: {
  readonly sources: readonly Offered<Source<any, any, any>>[];
  readonly slices: readonly Offered<SliceSpec<any>>[];
  readonly modules: readonly Offered<UiModule>[];
  readonly options: SurfacesOptions;
}): SurfaceRegistry {
  const { options } = params;

  // 1. Register sources (unique IDs).
  const sources = new Map<SourceId, { readonly plugin: string; readonly source: Source<any, any, any> }>();
  for (const { plugin, value } of params.sources) {
    if (!SAFE_ID_PATTERN.test(value.id)) {
      throw new SurfaceConfigError(`plugin "${plugin}": invalid source id "${value.id}"`);
    }
    const existing = sources.get(value.id);
    if (existing !== undefined) {
      throw new SurfaceConfigError(
        `duplicate surface source "${value.id}" (already registered by "${existing.plugin}", repeated by "${plugin}")`,
      );
    }
    sources.set(value.id, { plugin: String(plugin), source: value });
  }

  // Also allow inline Source instances referenced directly inside opts.slices (e.g. `poolRows`).
  for (const slice of options.slices ?? []) {
    if (typeof slice.source !== "string") {
      const src = slice.source;
      if (!sources.has(src.id)) {
        sources.set(src.id, { plugin: "surface.config", source: src });
      }
    }
  }

  // 2. Register slices (unique IDs, backing source must exist).
  const slices = new Map<SliceId, RegisteredSlice>();
  const registerSlice = (plugin: string, spec: SliceSpec<any>): void => {
    if (!SAFE_ID_PATTERN.test(spec.id)) {
      throw new SurfaceConfigError(`plugin "${plugin}": invalid slice id "${spec.id}"`);
    }
    const existing = slices.get(spec.id);
    if (existing !== undefined) {
      throw new SurfaceConfigError(
        `duplicate glance slice "${spec.id}" (already registered by "${existing.plugin}", repeated by "${plugin}")`,
      );
    }
    const sourceId = typeof spec.source === "string" ? spec.source : spec.source.id;
    if (!sources.has(sourceId)) {
      throw new SurfaceConfigError(
        `slice "${spec.id}" (from "${plugin}") references unknown source "${sourceId}"`,
      );
    }
    slices.set(spec.id, { plugin, spec, sourceId });
  };

  for (const { plugin, value } of params.slices) {
    // Allow plugin-offered slices to carry an inline Source not offered separately.
    if (typeof value.source !== "string" && !sources.has(value.source.id)) {
      sources.set(value.source.id, { plugin: String(plugin), source: value.source });
    }
    registerSlice(String(plugin), value);
  }
  for (const slice of options.slices ?? []) {
    registerSlice("surface.config", slice);
  }

  // 3. Register UI modules, screens, entity ownership, related sections, and record renderers.
  const modules: CatalogUiModule[] = [];
  const modulesById = new Map<ModuleId, CatalogUiModule>();
  const screensById = new Map<ScreenId, RegisteredScreen>();
  const entityOwners = new Map<EntityKind, RegisteredScreen>();
  const relatedByKind = new Map<EntityKind, RegisteredRelated[]>();
  const recordRenderers = new Map<string, RegisteredRecordRenderer>();

  // First pass: validate modules, unique module IDs, unique screen IDs, unique entity owners.
  const pendingRelated: Array<{ readonly plugin: string; readonly moduleId: ModuleId; readonly spec: RelatedSectionSpec }> = [];
  const pendingRecords: Array<{ readonly plugin: string; readonly moduleId: ModuleId; readonly spec: RecordRendererSpec }> = [];

  for (const { plugin, value } of params.modules) {
    const pluginName = String(plugin);
    if (!SAFE_ID_PATTERN.test(value.id)) {
      throw new SurfaceConfigError(`plugin "${pluginName}": invalid ui module id "${value.id}"`);
    }
    if (modulesById.has(value.id)) {
      throw new SurfaceConfigError(
        `duplicate ui module "${value.id}" (already registered by "${modulesById.get(value.id)!.plugin}", repeated by "${pluginName}")`,
      );
    }

    const catalogScreens: CatalogScreenSpec[] = [];
    for (const screen of value.screens) {
      if (!SAFE_ID_PATTERN.test(screen.id)) {
        throw new SurfaceConfigError(`ui module "${value.id}": invalid screen id "${screen.id}"`);
      }
      if (screensById.has(screen.id)) {
        throw new SurfaceConfigError(
          `duplicate screen id "${screen.id}" (already owned by module "${screensById.get(screen.id)!.moduleId}", repeated by "${value.id}")`,
        );
      }
      const { jsonSchema, zodParams } = normalizeScreenParams(value.id, screen.id, screen.params);
      const catalogSpec: CatalogScreenSpec = {
        id: screen.id,
        title: screen.title,
        params: jsonSchema,
        ...(screen.owns === undefined ? {} : { owns: screen.owns }),
        layouts: [...screen.layouts],
        commands: [...screen.commands],
        ...(screen.description === undefined ? {} : { description: screen.description }),
      };
      const registered: RegisteredScreen = {
        moduleId: value.id,
        plugin: pluginName,
        spec: catalogSpec,
        ...(zodParams === undefined ? {} : { zodParams }),
      };
      screensById.set(screen.id, registered);

      if (screen.owns !== undefined) {
        const existingOwner = entityOwners.get(screen.owns);
        if (existingOwner !== undefined) {
          throw new SurfaceConfigError(
            `entity kind "${screen.owns}" has conflicting primary screens: "${existingOwner.spec.id}" (${existingOwner.moduleId}) and "${screen.id}" (${value.id})`,
          );
        }
        entityOwners.set(screen.owns, registered);
      }
      catalogScreens.push(catalogSpec);
    }

    const catalogMod: CatalogUiModule = {
      id: value.id,
      plugin: pluginName,
      entry: value.entry,
      digest: computeModuleDigest(value),
      ...(value.styles === undefined ? {} : { styles: [...value.styles] }),
      screens: catalogScreens,
      ...(value.related === undefined ? {} : { related: [...value.related] }),
      ...(value.records === undefined ? {} : { records: [...value.records] }),
    };
    modules.push(catalogMod);
    modulesById.set(value.id, catalogMod);

    for (const rel of value.related ?? []) {
      pendingRelated.push({ plugin: pluginName, moduleId: value.id, spec: rel });
    }
    for (const rec of value.records ?? []) {
      pendingRecords.push({ plugin: pluginName, moduleId: value.id, spec: rec });
    }
  }

  // Second pass: validate related sections & record renderers reference registered screens.
  const seenRelatedKeys = new Set<string>();
  for (const item of pendingRelated) {
    if (!screensById.has(item.spec.screen)) {
      throw new SurfaceConfigError(
        `ui module "${item.moduleId}": related section "${item.spec.kind}:${item.spec.section}" references unknown screen "${item.spec.screen}"`,
      );
    }
    const key = `${item.spec.kind}\0${item.spec.section}`;
    if (seenRelatedKeys.has(key)) {
      throw new SurfaceConfigError(
        `duplicate related section "${item.spec.section}" on entity kind "${item.spec.kind}"`,
      );
    }
    seenRelatedKeys.add(key);
    const list = relatedByKind.get(item.spec.kind) ?? [];
    list.push(item);
    relatedByKind.set(item.spec.kind, list);
  }

  for (const item of pendingRecords) {
    if (!screensById.has(item.spec.screen)) {
      throw new SurfaceConfigError(
        `ui module "${item.moduleId}": record renderer for "${item.spec.recordType}" references unknown screen "${item.spec.screen}"`,
      );
    }
    const existing = recordRenderers.get(item.spec.recordType);
    if (existing !== undefined) {
      throw new SurfaceConfigError(
        `duplicate record renderer for "${item.spec.recordType}" (already registered by "${existing.moduleId}", repeated by "${item.moduleId}")`,
      );
    }
    recordRenderers.set(item.spec.recordType, item);
  }

  // 4. Resolve views (detecting cycles, missing bases, and explicit unknown slice typos).
  const views = resolveAllViews(options.views ?? {}, slices);

  // 5. Validate placements (static view names must exist!).
  const placements = new Map<string, PlacementValue>(Object.entries(DEFAULT_PLACEMENTS));
  for (const [id, val] of Object.entries(options.placements ?? {})) {
    if (val === undefined) continue;
    if (typeof val === "string" && !views.has(val)) {
      throw new SurfaceConfigError(`surface placement "${id}" references unknown view "${val}"`);
    }
    placements.set(id, val);
  }

  // 6. Validate explicit tune rules.
  const tune = new Map<SliceId, SliceTune>();
  for (const [sliceId, rule] of Object.entries(options.tune ?? {})) {
    if (!slices.has(sliceId)) {
      throw new SurfaceConfigError(`surface tune references unknown slice "${sliceId}"`);
    }
    if (rule !== false && rule.minSeverity !== undefined && !SEVERITIES.includes(rule.minSeverity)) {
      throw new SurfaceConfigError(`surface tune "${sliceId}": invalid minSeverity "${String(rule.minSeverity)}"`);
    }
    tune.set(sliceId, rule);
  }

  // 7. Compute deterministic config version fingerprint for cache key isolation.
  const nav = options.nav ? [...options.nav] : [...DEFAULT_NAV];
  const favorites = options.favorites ? [...options.favorites] : [];
  const cfgHash = createHash("sha256")
    .update(
      JSON.stringify({
        nav,
        favorites,
        sources: [...sources.keys()].sort(),
        slices: [...slices.keys()].sort(),
        modules: modules.map((m) => [m.id, m.digest]).sort(),
        views: [...views.keys()].sort(),
        tune: [...tune.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
      }),
    )
    .digest("hex")
    .slice(0, 16);

  return {
    sources,
    slices,
    modules,
    modulesById,
    screensById,
    entityOwners,
    relatedByKind,
    recordRenderers,
    views,
    placements,
    tune,
    nav,
    favorites,
    configVersion: cfgHash,
  };
}
