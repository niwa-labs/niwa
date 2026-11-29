/**
 * Pre-compiled signal matchers with load-time diagnostics and safe runtime fallback.
 *
 * Supports:
 * - all (`undefined`, `""`, `"*"`, `{ all: true }`)
 * - exact literals and pipe-separated literal sets (`"foo"`, `"foo|bar"`, `{ exact }`)
 * - prefix (`"ns.*"`, `{ prefix }`)
 * - dotted-path payload equality (`{ path }`, delegated to `holds()` from `@niwa-labs/core`)
 * - regular expressions (`RegExp`, `{ regex, flags? }`)
 *
 * Alias lists (`readonly string[]`) are evaluated with `.some(...)` so a handler matches
 * and runs at most once even when multiple aliases match.
 */

import { holds } from "@niwa-labs/core";

/** Declarative matcher specification accepted when registering a signal handler. */
export type SignalMatchInput =
  | string
  | RegExp
  | { readonly all: true }
  | { readonly exact: string | readonly string[] }
  | { readonly prefix: string }
  | { readonly path: Readonly<Record<string, unknown>> }
  | { readonly regex: string | RegExp; readonly flags?: string };

/** Discriminated kind of a compiled matcher. */
export type CompiledMatcherKind = "all" | "exact" | "prefix" | "path" | "regex" | "invalid";

/** A pre-compiled, total, non-throwing signal matcher. */
export interface CompiledMatcher {
  readonly kind: CompiledMatcherKind;
  /** Load-time diagnostic message when compilation failed; absent for valid matchers. */
  readonly diagnostic?: string;
  /** Evaluate against a payload and optional extracted key or alias list. */
  matches(payload: unknown, keys?: string | readonly string[]): boolean;
}

const LITERAL_PIPE_PATTERN = /^[A-Za-z0-9_.:|-]+$/;
const PREFIX_STEM_PATTERN = /^[A-Za-z0-9_.:-]+$/;

function normalizeKeys(keys: string | readonly string[] | undefined): readonly string[] {
  if (keys === undefined) return [];
  if (typeof keys === "string") return [keys];
  return keys;
}

function matchAnyKey(keys: string | readonly string[] | undefined, test: (key: string) => boolean): boolean {
  const list = normalizeKeys(keys);
  for (const key of list) {
    if (test(key)) return true;
  }
  return false;
}

function compileRegex(source: string | RegExp, flags?: string): CompiledMatcher {
  try {
    const pattern = source instanceof RegExp
      ? new RegExp(source.source, flags ?? source.flags.replace(/[gy]/g, ""))
      : new RegExp(source, (flags ?? "").replace(/[gy]/g, ""));
    return {
      kind: "regex",
      matches: (_payload, keys) => matchAnyKey(keys, (key) => pattern.test(key)),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      kind: "invalid",
      diagnostic: `invalid regex matcher: ${reason}`,
      matches: () => false,
    };
  }
}

/** Compile a declarative matcher once at registration time. Never throws on invalid regexes. */
export function compileMatcher(input?: SignalMatchInput): CompiledMatcher {
  if (input === undefined || input === "" || input === "*") {
    return { kind: "all", matches: () => true };
  }

  if (input instanceof RegExp) {
    return compileRegex(input);
  }

  if (typeof input === "string") {
    if (input.endsWith(".*") && input.length > 2 && PREFIX_STEM_PATTERN.test(input.slice(0, -2))) {
      const prefix = input.slice(0, -1); // keeps trailing "."
      return {
        kind: "prefix",
        matches: (_payload, keys) => matchAnyKey(keys, (key) => key.startsWith(prefix)),
      };
    }
    if (input.includes("|") && LITERAL_PIPE_PATTERN.test(input)) {
      const set = new Set(input.split("|").filter((part) => part.length > 0));
      if (set.size === 0) {
        return { kind: "invalid", diagnostic: "empty pipe matcher", matches: () => false };
      }
      return {
        kind: "exact",
        matches: (_payload, keys) => matchAnyKey(keys, (key) => set.has(key)),
      };
    }
    if (LITERAL_PIPE_PATTERN.test(input)) {
      return {
        kind: "exact",
        matches: (_payload, keys) => matchAnyKey(keys, (key) => key === input),
      };
    }
    return compileRegex(input);
  }

  if ("all" in input && input.all === true) {
    return { kind: "all", matches: () => true };
  }

  if ("exact" in input) {
    const set = new Set(typeof input.exact === "string" ? [input.exact] : input.exact);
    return {
      kind: "exact",
      matches: (_payload, keys) => matchAnyKey(keys, (key) => set.has(key)),
    };
  }

  if ("prefix" in input) {
    const prefix = input.prefix;
    return {
      kind: "prefix",
      matches: (_payload, keys) => matchAnyKey(keys, (key) => key.startsWith(prefix)),
    };
  }

  if ("path" in input) {
    const filter = { ...input.path };
    return {
      kind: "path",
      matches: (payload) => holds(payload, filter),
    };
  }

  if ("regex" in input) {
    return compileRegex(input.regex, input.flags);
  }

  return {
    kind: "invalid",
    diagnostic: "unsupported matcher specification",
    matches: () => false,
  };
}

/** Return a load-time diagnostic if `input` is invalid, or `undefined` when valid. */
export function matcherDiagnostic(input?: SignalMatchInput): string | undefined {
  return compileMatcher(input).diagnostic;
}
