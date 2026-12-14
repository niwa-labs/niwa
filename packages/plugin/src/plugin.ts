// A plugin: the unit the host installs, replaces and unloads.
//
// A plugin owns its name, its version and its registrations. The version is
// what pins work in flight to the code that started it: when a plugin is
// replaced, the host keeps the handlers of the earlier version under
// `${handlerId}@${version}`, so an invocation admitted on one version finishes
// on that version and new records are handled by the new one.
//
// The version is derived from the code by default: the setup source and the source of every
// handler it registers, wherever the handler is defined. Changed code is a new version, the same
// code after a restart is the same version. A plugin whose behavior changes without that text
// changing passes an explicit version.

import { actionName, CannotRemoveHandler } from "@niwa-labs/core";
import type { HandlerOptions, OfferKey, Plugin, PluginApi } from "./plugin-types.ts";
import type { Subscribable } from "./trigger.ts";
import type { Handler, PluginName, PluginVersion, RecordType } from "@niwa-labs/core";

/** The name of the action that installs a plugin from a file. */
export const PLUGIN_INSTALL = actionName("plugin.install");
export const PLUGIN_UNINSTALL = actionName("plugin.uninstall");
export const PLUGIN_ROLLBACK = actionName("plugin.rollback");
export const PLUGIN_RELEASES = actionName("plugin.releases");

/**
 * Plugin names: lowercase words joined by dashes (`night-digest`), grouped by `/` (`rin/memory`).
 *
 * The group is what a grant's `@target` can name (`plugin.install@rin/*`). The name is everything
 * before the last `/` of the handler id (`${pluginName}/${handlerName}`), so a handler name has no
 * `/`, and the name must be stable: the handler id is written into the journal and read back by
 * every later run.
 */
const PLUGIN_NAME_PATTERN = /^[a-z][a-z0-9-]*(\/[a-z][a-z0-9-]*)*$/;

/**
 * The name of a plugin. Constructed only here.
 *
 * @throws when the name cannot be part of a handler id.
 */
export function pluginName(name: string): PluginName {
  if (typeof name !== "string" || !PLUGIN_NAME_PATTERN.test(name)) {
    throw new Error(
      `plugin name "${String(name)}" must match ${PLUGIN_NAME_PATTERN.source}`,
    );
  }
  return name as PluginName;
}

/**
 * A point where plugins offer values that the plugin `reader` reads (`api.offer`, `api.offers`). Two keys
 * of one name are one point: the offering plugin makes its own key and need not import the reader.
 */
export function offerKey<T>(
  name: string,
  reader: string,
  opts?: { readonly optional?: true },
): OfferKey<T> {
  if (name.length === 0) throw new Error("an offer key has a name");
  return opts?.optional === true
    ? { kind: "offer", name, reader, optional: true }
    : { kind: "offer", name, reader };
}

/**
 * The version of a plugin. Constructed only here.
 *
 * The version is optional metadata written into release records (default `"1"`).
 *
 * @throws when the version is empty.
 */
export function pluginVersion(version: string): PluginVersion {
  if (typeof version !== "string" || version.length === 0) {
    throw new Error("plugin version must not be empty");
  }
  return version as PluginVersion;
}

const DEFAULT_PLUGIN_VERSION: PluginVersion = pluginVersion("1");

/**
 * What a setup function may be: one that returns nothing. A function that returns a promise, or one
 * that may (`void | Promise<void>`), is refused when the plugin is made, because the host runs the setup and goes on without waiting for
 * it, so everything an asynchronous setup declared after its first `await` would be lost.
 */
type SynchronousSetup<S extends (api: PluginApi) => unknown> =
  [Extract<ReturnType<S>, PromiseLike<unknown>>] extends [never] ? unknown : never;

/** Did the setup return a promise (or any thenable)? */
function isThenable(value: unknown): boolean {
  return (typeof value === "object" || typeof value === "function") && value !== null && typeof (value as { then?: unknown }).then === "function";
}

export interface PluginOptions {
  /** Optional metadata version of the plugin. Default: `"1"`. */
  version?: string;
  /** Concise 1-line domain summary (3-7 words) for MCP instructions and tool discovery; omit for internal-only plugins. */
  summary?: string;
  /** Optional skill name documenting how agents use this plugin (e.g. `"niwa-workflows"`). */
  readonly skill?: string;
}

const SINGLE_LINE_SUMMARY = /^\S[^\r\n]*$/;
const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

function validateSummary(plugin: string, summary: unknown): string {
  if (typeof summary !== "string") {
    throw new TypeError(`plugin "${plugin}": summary must be a non-empty single-line string`);
  }
  const trimmed = summary.trim();
  if (!SINGLE_LINE_SUMMARY.test(trimmed)) {
    throw new TypeError(`plugin "${plugin}": summary must be a non-empty single-line string`);
  }
  return trimmed;
}

function validateSkill(plugin: string, skill: unknown): string | undefined {
  if (typeof skill !== "string") {
    throw new TypeError(`plugin "${plugin}": skill must be a string`);
  }
  const trimmed = skill.trim();
  if (trimmed.length === 0) return undefined;
  if (!SKILL_NAME_PATTERN.test(trimmed)) {
    throw new TypeError(`plugin "${plugin}": skill "${trimmed}" must match ${SKILL_NAME_PATTERN.source}`);
  }
  return trimmed;
}

/**
 * A plugin: a name, an optional version and a setup function that declares record types,
 * actions and handlers through the api it receives.
 *
 * The setup function is not called here. The host calls it when the plugin is
 * installed, so that a plugin can be created before the host exists and
 * installed later.
 *
 * @throws when the name is not a valid plugin name, when the version is empty,
 * when summary is empty or multiline, when skill is invalid, or when there is no setup function.
 */
export function plugin<S extends (api: PluginApi) => void>(
  name: string,
  setup: S & SynchronousSetup<S>,
  opts?: PluginOptions,
): Plugin {
  if (typeof setup !== "function") {
    throw new Error(`plugin "${String(name)}" needs a setup function`);
  }
  const validatedName = pluginName(name);
  const version = opts?.version === undefined ? DEFAULT_PLUGIN_VERSION : pluginVersion(opts.version);
  const summary = opts?.summary === undefined ? undefined : validateSummary(validatedName, opts.summary);
  const skill = opts?.skill === undefined ? undefined : validateSkill(validatedName, opts.skill);
  return {
    kind: "plugin",
    name: validatedName,
    version,
    ...(summary === undefined ? {} : { summary }),
    ...(skill === undefined ? {} : { skill }),
    setup,
  };
}

/**
 * The plugin without one of its handlers: the same name and remaining registrations.
 *
 * The handler is named as the plugin names it, by the id it gives it (or the name of the type).
 *
 * @throws {CannotRemoveHandler} when the plugin declares no handler of that name, or when that is
 * its only handler.
 */
export function withoutHandler(source: Plugin, handler: string): Plugin {
  return {
    kind: "plugin",
    name: source.name,
    version: source.version,
    ...(source.summary === undefined ? {} : { summary: source.summary }),
    ...(source.skill === undefined ? {} : { skill: source.skill }),
    setup(api) {
      let removed = false;
      let kept = 0;
      const on = (
        typeOrTypes: Subscribable<any> | readonly [Subscribable<any>, ...Subscribable<any>[]],
        optsOrHandler: HandlerOptions<any> | Handler<any>,
        maybeHandler?: Handler<any>,
      ): void => {
        const [options, run]: [HandlerOptions<any>, Handler<any> | undefined] =
          typeof optsOrHandler === "function" ? [{}, optsOrHandler] : [optsOrHandler, maybeHandler];
        if (run === undefined) throw new TypeError("a handler is missing");
        const name = Array.isArray(typeOrTypes)
          ? options.id
          : (options.id ?? (typeOrTypes as Subscribable<any>).name);
        if (name === undefined) throw new TypeError("a multi-type handler requires an explicit id");
        if (name === handler) {
          removed = true;
          return;
        }
        kept += 1;
        if (Array.isArray(typeOrTypes)) {
          api.on(typeOrTypes as unknown as readonly [Subscribable<any>, ...Subscribable<any>[]], { ...options, id: name }, run);
        } else {
          api.on(typeOrTypes as Subscribable<any>, options, run);
        }
      };
      const returned: unknown = source.setup({ ...api, on });
      if (isThenable(returned)) {
        // What the promise does later is nobody's to see: it must not fail the process on its own.
        Promise.resolve(returned).catch(() => undefined);
        throw new TypeError(
          `plugin "${source.name}" has an asynchronous setup: a setup runs to its end before the plugin is installed, so it must not return a promise`,
        );
      }
      if (!removed) throw new CannotRemoveHandler(source.name, handler, "unknown");
      if (kept === 0) throw new CannotRemoveHandler(source.name, handler, "last");
    },
  };
}
