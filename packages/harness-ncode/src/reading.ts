/**
 * The reading side of Ncode: reuses `McodeReading` with per-session durable SQLite stores enabled.
 */

import type { HarnessId } from "@niwa-labs/harness";
import { McodeReading } from "@niwa-labs/harness-mcode/shared";

import { resolveNcodeLocation } from "./paths.ts";

export interface NcodeReadingOptions {
  /** The id of the installation this side serves. */
  readonly harness: HarnessId;
  /** The profile directory (`<NCODE_HOME || ~/.ncode>/profiles/<profile || default>`) that holds `durable-history` and `v2/sessions`. */
  readonly home?: string;
  /** Account profile used to derive `home` when `home` is omitted (`default` by default). */
  readonly profile?: string;
  /** Explicit Ncode root (`NCODE_HOME`) used when deriving `home` from `profile`. */
  readonly ncodeHome?: string;
}

export class NcodeReading extends McodeReading {
  constructor(options: NcodeReadingOptions) {
    const location = resolveNcodeLocation({
      ...(options.home === undefined ? {} : { home: options.home }),
      ...(options.ncodeHome === undefined ? {} : { ncodeHome: options.ncodeHome }),
      ...(options.profile === undefined ? {} : { profile: options.profile }),
    });
    super({ harness: options.harness, home: location.home, perSessionStores: true });
  }
}
