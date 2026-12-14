/**
 * brief-card-types.ts — canonical read-only payload contract for the `niwa_open` MCP App card
 * (`ui://niwa/brief/<buildHash>`).
 *
 * OWNER OVERRIDE #2 (STRICTLY READ-ONLY):
 * - Embedded harness views are purely visual status pictures ("картинка"):
 *   ZERO action buttons, ZERO forms, ZERO mutation RPCs, ZERO baked tokens/cookies,
 *   ZERO dynamic script tags / eval, ZERO nested iframes, empty external CSP.
 * - Full interactive controls live exclusively in Cockpit (browser) and `niwa tui`.
 */

import type {
  EstimateSource,
  ProgressBottleneck,
  ProgressNode,
  ProgressNodeState,
  ProgressSummary,
  ProgressUnit,
} from "@niwa-labs/surface/contract";

export type {
  EstimateSource,
  ProgressBottleneck,
  ProgressNode,
  ProgressNodeState,
  ProgressSummary,
  ProgressUnit,
};

/** Schema version checked by the static brief-card HTML renderer before rendering. */
export const BRIEF_CARD_SCHEMA_VERSION = 1 as const;

/** Hard UTF-8 byte ceiling for `niwa_open` structuredContent payloads (8 KiB). */
export const BRIEF_CARD_MAX_BYTES = 8_192;

/** URI prefix for the static, content-addressed MCP App brief card resource. */
export const BRIEF_CARD_URI_PREFIX = "ui://niwa/brief/";

/** Build the canonical MCP App resource URI for a given static build hash. */
export function briefCardResourceUri(buildHash: string): string {
  return `${BRIEF_CARD_URI_PREFIX}${buildHash}`;
}

export type BriefCardSeverity = "quiet" | "info" | "notice" | "act" | "urgent";

export type BriefCardOrigin = "system" | "external" | "agent";

export type BriefCardSectionStatus = "fresh" | "stale" | "unavailable";

export type BriefCardMeasure =
  | { readonly kind: "count"; readonly value: number; readonly total?: number; readonly label?: string }
  | {
      readonly kind: "capacity";
      readonly used: number;
      readonly limit: number | null;
      readonly unit: string;
      readonly label?: string;
    }
  | {
      readonly kind: "time";
      readonly at: number;
      readonly meaning: "due" | "cooldown" | "reset" | "fire" | "since";
      readonly label?: string;
    }
  | { readonly kind: "phase"; readonly name: string; readonly step?: number; readonly total?: number }
  | { readonly kind: "money"; readonly currency: "USD"; readonly amount: string; readonly label?: string };

export interface BriefCardScope {
  readonly kind: "global" | "project" | "session" | "run" | "empty";
  readonly rootName?: string;
  readonly branch?: string;
  readonly session?: string;
  readonly run?: string;
  readonly reason?: string;
}

export interface BriefCardItem {
  readonly id: string;
  readonly severity: BriefCardSeverity;
  readonly short: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly origin: BriefCardOrigin;
  readonly decisionKey?: string;
  readonly measures: readonly BriefCardMeasure[];
  /** Canonical `niwa://...` target URI (never contains arbitrary URLs or tokens). */
  readonly target: string;
  /** Validated local Cockpit URL when web is running (never carries a login secret). */
  readonly cockpitUrl?: string;
  readonly nextChangeAt?: number;
  /** Optional Kimi Critical-Path progress summary & bounded tree (read-only). */
  readonly progress?: ProgressSummary;
}

export interface BriefCardSection {
  readonly id: string;
  readonly title: string;
  readonly status: BriefCardSectionStatus;
  readonly observedAt?: number;
  readonly error?: string;
  /** Exact authorized total count (`null` when unknown), separate from displayed `items`. */
  readonly total: number | null;
  readonly items: readonly BriefCardItem[];
  readonly moreTarget?: string;
  readonly moreCockpitUrl?: string;
  readonly globalUrgent?: boolean;
}

export interface BriefCardPayload {
  readonly schemaVersion: typeof BRIEF_CARD_SCHEMA_VERSION;
  readonly kind: "view" | "entity" | "screen" | "empty" | "unavailable";
  readonly title: string;
  readonly subtitle?: string;
  readonly view?: string;
  /** Canonical `niwa://...` target URI. */
  readonly target: string;
  /** Snapshot timestamp (epoch ms). */
  readonly asOf: number;
  readonly quiet?: boolean;
  readonly scope: BriefCardScope;
  readonly sections: readonly BriefCardSection[];
  /** Local Cockpit URL to open the full interactive view (omitted when web is not running). */
  readonly cockpitUrl?: string;
  /** CLI command fallback to open this target (e.g. `niwa open 'niwa://view/home'`). */
  readonly openCommand: string;
  /** Present when items were omitted to stay within the 8 KiB UTF-8 budget. */
  readonly truncated?: true;
  readonly omittedItems?: number;
  readonly totalBytes?: number;
  readonly readHint?: string;
  /** Optional status notice (e.g. unavailable or stale explanation). */
  readonly notice?: string;
}
