/**
 * Shared store for per-session host-authorized `systemAppend` values across start and resume.
 *
 * - On `start`, a control side remembers the normalized `systemAppend` (empty strings normalize
 *   to `undefined`).
 * - On a cold `resume`, an explicit `systemAppend` key in `ResumeOptions` (including `undefined`
 *   or `""`) replaces the remembered value; omitting the key inherits the remembered value.
 * - On a live `resume`, attempting to change `systemAppend` fails closed with `Unsupported`.
 */

import { Unsupported } from "./capabilities.ts";
import type { ResumeOptions } from "./control.ts";
import type { HarnessId } from "./instance.ts";

/** Normalize a `systemAppend` string: empty string or `undefined` means no append. */
export function normalizeSystemAppend(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}

export type LiveSystemAppendOptions = Pick<ResumeOptions, "systemAppend"> & {
  /** Optional native session id used to look up the active value when `current` is not passed explicitly. */
  readonly nativeId?: string;
};

/** Per-session memory of host-authorized `systemAppend` strings for a control side. */
export class SystemAppendStore {
  readonly #values = new Map<string, string>();

  /**
   * Remember the normalized `systemAppend` for `nativeId` (or forget it when empty/`undefined`).
   * Returns the normalized value.
   */
  remember(nativeId: string, value: string | undefined): string | undefined {
    const normalized = normalizeSystemAppend(value);
    if (normalized === undefined) this.#values.delete(nativeId);
    else this.#values.set(nativeId, normalized);
    return normalized;
  }

  /** Read the remembered `systemAppend` for `nativeId`, if any. */
  get(nativeId: string): string | undefined {
    return this.#values.get(nativeId);
  }

  /** Forget the remembered `systemAppend` for one session. */
  delete(nativeId: string): void {
    this.#values.delete(nativeId);
  }

  /**
   * Resolve the `systemAppend` to install on a cold resume:
   * - if `options` explicitly owns `"systemAppend"`, use its normalized value (allowing `undefined`/`""` to clear);
   * - otherwise inherit the previously remembered value for `nativeId`.
   */
  resolveColdResume(nativeId: string, options?: Pick<ResumeOptions, "systemAppend">): string | undefined {
    if (options !== undefined && Object.hasOwn(options, "systemAppend")) {
      return normalizeSystemAppend(options.systemAppend);
    }
    return this.#values.get(nativeId);
  }

  /**
   * Fail closed with `Unsupported` if a live resume attempts to change `systemAppend`.
   *
   * When `current` is provided, compares the requested value against `current`; otherwise looks up
   * `options.nativeId` in this store (or treats the active value as `undefined` when neither is
   * supplied). Omitting the `"systemAppend"` property on `options` always succeeds.
   */
  assertLiveUnchanged(
    harnessId: HarnessId,
    options: LiveSystemAppendOptions | undefined,
    current?: string,
  ): void {
    if (options === undefined || !Object.hasOwn(options, "systemAppend")) return;
    const requested = normalizeSystemAppend(options.systemAppend);
    const active =
      arguments.length >= 3
        ? normalizeSystemAppend(current)
        : options.nativeId !== undefined
          ? this.#values.get(options.nativeId)
          : undefined;
    if (requested !== active) {
      throw new Unsupported(harnessId, "control", "resume", "cannot change systemAppend on a live session");
    }
  }

  /** Clear all remembered `systemAppend` entries (e.g. on control `dispose()`). */
  clear(): void {
    this.#values.clear();
  }
}
