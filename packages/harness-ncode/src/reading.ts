/**
 * The reading side of Ncode: reuses `McodeReading` with per-session durable SQLite stores enabled.
 */

import type { HarnessId } from "@niwa-labs/harness";
import { McodeReading } from "@niwa-labs/harness-mcode/shared";

export interface NcodeReadingOptions {
  /** The id of the installation this side serves. */
  readonly harness: HarnessId;
  /** The directory that holds `durable-history` and `v2/sessions`. */
  readonly home: string;
}

export class NcodeReading extends McodeReading {
  constructor(options: NcodeReadingOptions) {
    super({ ...options, perSessionStores: true });
  }
}
