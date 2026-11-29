/**
 * Typed ephemeral signal contracts and unforgeable token registry.
 *
 * A signal token is a frozen value whose runtime validators live in a module-private
 * WeakMap, so plain objects with matching fields are rejected by the bus.
 */

import type { z } from "zod";

/** The dispatch mode of an ephemeral signal. Extensible for future phases. */
export type SignalMode = "observe" | "bail";

/** How handler failures are handled when dispatching a signal. */
export type SignalErrorPolicy = "drop-with-telemetry" | "fail-closed";

/** Discriminated return shape for `bail` handlers; avoids truthiness traps on `0`, `""`, or `false`. */
export type BailOutcome<R> =
  | { readonly kind: "bail"; readonly value: R }
  | { readonly kind: "continue" };

/** Short-circuit a `bail` dispatch with a typed value (including falsy values like `0`, `""`, `false`). */
export function bail<R>(value: R): { readonly kind: "bail"; readonly value: R } {
  return { kind: "bail", value };
}

/** Pass control to the next handler in a `bail` dispatch. */
export function continueSignal(): { readonly kind: "continue" } {
  return { kind: "continue" };
}

/** Whether a value is a structured `BailOutcome`. */
export function isBailOutcome(value: unknown): value is BailOutcome<unknown> {
  if (typeof value !== "object" || value === null) return false;
  const kind = (value as { kind?: unknown }).kind;
  if (kind === "continue") return true;
  return kind === "bail" && "value" in value;
}

/** Machine-readable error codes raised by `@niwa-labs/signal`. */
export type SignalErrorCode =
  | "forged-signal"
  | "invalid-mode"
  | "invalid-payload"
  | "invalid-result"
  | "invalid-outcome"
  | "signal-cycle"
  | "signal-depth"
  | "handler-failed"
  | "scope-closed";

/** Structured error thrown for contract, lifecycle, or fail-closed dispatch violations. */
export class SignalError extends Error {
  override readonly name = "SignalError";
  readonly code: SignalErrorCode;

  constructor(code: SignalErrorCode, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

/** A declared ephemeral signal token. */
export interface EphemeralSignal<P, R = void, M extends SignalMode = SignalMode> {
  readonly kind: "signal";
  readonly durability: "ephemeral";
  readonly name: string;
  readonly mode: M;
  readonly onError: SignalErrorPolicy;
  /** Phantom payload type carrier; never set at runtime. */
  readonly _payload?: P;
  /** Phantom result type carrier; never set at runtime. */
  readonly _result?: R;
}

/** An ephemeral `observe` signal token. */
export type ObserveSignal<P> = EphemeralSignal<P, void, "observe">;

/** An ephemeral `bail` signal token. */
export type BailSignal<P, R> = EphemeralSignal<P, R, "bail">;

/** Input specification for an `observe` signal. */
export interface ObserveSignalSpec<P> {
  readonly name: string;
  readonly mode: "observe";
  readonly payload: z.ZodType<P>;
  readonly onError?: SignalErrorPolicy;
}

/** Input specification for a `bail` signal. */
export interface BailSignalSpec<P, R> {
  readonly name: string;
  readonly mode: "bail";
  readonly payload: z.ZodType<P>;
  readonly result: z.ZodType<R>;
  readonly onError?: SignalErrorPolicy;
}

/** Internal runtime metadata bound to an unforgeable signal token. */
export interface SignalMeta {
  readonly name: string;
  readonly mode: SignalMode;
  readonly onError: SignalErrorPolicy;
  readonly payload: z.ZodType<unknown>;
  readonly result?: z.ZodType<unknown>;
}

const REGISTRY = new WeakMap<object, SignalMeta>();

function validateSignalName(name: string): string {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new TypeError("signal name must be a non-empty string");
  }
  if (/\s/.test(name)) {
    throw new TypeError(`signal name must not contain whitespace: ${JSON.stringify(name)}`);
  }
  if (name.includes("/")) {
    throw new TypeError(`signal name must not contain "/": ${JSON.stringify(name)}`);
  }
  return name;
}

function assertZodSchema(schema: unknown, label: string, signalName: string): z.ZodType<unknown> {
  if (typeof schema !== "object" || schema === null || typeof (schema as { safeParse?: unknown }).safeParse !== "function") {
    throw new TypeError(`signal ${JSON.stringify(signalName)}: ${label} must be a zod schema`);
  }
  return schema as z.ZodType<unknown>;
}

/** Declare a typed ephemeral `observe` signal (default `onError: "drop-with-telemetry"`). */
export function ephemeralSignal<P>(spec: ObserveSignalSpec<P>): ObserveSignal<P>;
/** Declare a typed ephemeral `bail` signal (default `onError: "fail-closed"`). */
export function ephemeralSignal<P, R>(spec: BailSignalSpec<P, R>): BailSignal<P, R>;
export function ephemeralSignal(
  spec: ObserveSignalSpec<unknown> | BailSignalSpec<unknown, unknown>,
): EphemeralSignal<unknown, unknown> {
  const name = validateSignalName(spec.name);
  const payload = assertZodSchema(spec.payload, "payload", name);
  const mode = spec.mode;
  if (mode !== "observe" && mode !== "bail") {
    throw new TypeError(`signal ${JSON.stringify(name)}: unsupported mode ${JSON.stringify(mode)}`);
  }
  const result = mode === "bail" ? assertZodSchema(spec.result, "result", name) : undefined;
  const onError: SignalErrorPolicy = spec.onError ?? (mode === "observe" ? "drop-with-telemetry" : "fail-closed");
  const token: EphemeralSignal<unknown, unknown> = Object.freeze({
    kind: "signal",
    durability: "ephemeral",
    name,
    mode,
    onError,
  });
  REGISTRY.set(token, {
    name,
    mode,
    onError,
    payload,
    ...(result === undefined ? {} : { result }),
  });
  return token;
}

/** Whether `value` is a genuine signal token registered via `ephemeralSignal()`. */
export function isRegisteredSignal(value: unknown): value is EphemeralSignal<unknown, unknown> {
  return typeof value === "object" && value !== null && REGISTRY.has(value);
}

/** Look up internal metadata for a token, rejecting forged objects that mimic the shape. */
export function requireSignalMeta(token: unknown): SignalMeta {
  if (typeof token !== "object" || token === null) {
    throw new SignalError("forged-signal", "signal token must be a registered object created by ephemeralSignal()");
  }
  const meta = REGISTRY.get(token);
  if (meta === undefined) {
    const label = typeof (token as { name?: unknown }).name === "string" ? ` ${JSON.stringify((token as { name: string }).name)}` : "";
    throw new SignalError("forged-signal", `unregistered or forged signal token${label}; create tokens with ephemeralSignal()`);
  }
  return meta;
}
