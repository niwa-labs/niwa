/**
 * codex.ts — Codex TUI `UiTree` encoder, strict decoder/validator, and statusline state parser.
 *
 * Verified directly against `codex-rs/tui/src/ui_tree.rs`, `ui_tree/decode.rs`,
 * `ui_tree/theme.rs`, `bottom_pane/status_line_style.rs`, `ui_tree/ui-extensions-versioning.json`,
 * and `terminal_hyperlinks.rs`:
 * - JSON byte ceiling: <= 64 KiB (65,536 bytes UTF-8)
 * - Non-null node ceiling: <= 256 (Badge counts as 1 + badge child count)
 * - Depth ceiling: <= 16 (root at 0; Badge checks `depth + 1 <= 16`)
 * - Total UTF-8 text leaf ceiling: <= 16 KiB (16,384 bytes)
 * - Strict `deny_unknown_fields` on every object (extension version `1` is NOT a tree field!)
 * - Exact token enums for colors, weights, icons, badge colors, row wrap/justify, list markers
 * - Link `href` validated as absolute HTTP(S) URL <= 8 KiB with zero control chars
 */

import type { GlanceDoc, Item, ScopeHint, Severity } from "@niwa-labs/surface/contract";

import {
  escapeForTerminal,
  formatCompactProgressPill,
  formatGlanceSingleLine,
  formatMeasure,
  severityTag,
} from "./shell.ts";

export const CODEX_STATUSLINE_URI = "ui://niwa/statusline/default";
export const CODEX_STATUSLINE_STATE_META_KEY = "com.openai/codex-statusline-state";

export const MAX_UI_TREE_JSON_BYTES = 64 * 1024;
export const MAX_UI_TREE_NODES = 256;
export const MAX_UI_TREE_DEPTH = 16;
export const MAX_UI_TREE_TEXT_BYTES = 16 * 1024;
export const MAX_LINK_HREF_BYTES = 8 * 1024;
const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;

export type UiThemeColor = "primary" | "surface" | "accent";
export type UiAnsiColor = "black" | "red" | "green" | "yellow" | "blue" | "magenta" | "cyan" | "white";
export type UiStatusColor =
  | "status-model"
  | "status-path"
  | "status-branch"
  | "status-state"
  | "status-usage"
  | "status-limit"
  | "status-metadata"
  | "status-mode"
  | "status-thread"
  | "status-progress";
export type UiColor = UiThemeColor | UiAnsiColor | UiStatusColor | `#${string}`;

export type UiTextWeight = "normal" | "bold";
export type UiBadgeColor = "secondary" | "info" | "success" | "warning" | "danger";
export type UiListMarker = "bullet" | "number" | "none";
export type UiRowWrap = "nowrap" | "wrap";
export type UiRowJustify = "start" | "center" | "end" | "between";
export type UiIconName =
  | "check"
  | "x"
  | "error"
  | "warning"
  | "info"
  | "clock"
  | "circle"
  | "empty-circle"
  | "circle-dashed"
  | "arrow-up"
  | "arrow-down"
  | "arrow-left"
  | "arrow-right"
  | "timer"
  | "branch"
  | "code";

export interface UiTextProps {
  readonly color?: UiColor | null;
  readonly weight?: UiTextWeight | null;
  readonly italic?: boolean | null;
  readonly underline?: boolean | null;
  readonly preserveWhitespace?: boolean;
  readonly maxLines?: number;
}

export interface UiLinkProps {
  readonly href: string;
  readonly title?: string | null;
}

export interface UiRowProps {
  readonly gap: number;
  readonly rowGap?: number;
  readonly background?: UiColor | null;
  readonly wrap?: UiRowWrap;
  readonly justify?: UiRowJustify;
}

export interface UiColProps {
  readonly gap: number;
}

export type UiBoxProps =
  | ({ readonly direction: "row" } & UiRowProps)
  | ({ readonly direction: "col" } & UiColProps)
  | UiColProps;

export interface UiListProps {
  readonly marker?: UiListMarker;
}

export interface UiIconProps {
  readonly name: UiIconName;
  readonly inline?: boolean;
}

export interface UiBadgeProps {
  readonly color?: UiBadgeColor;
}

export interface UiIconElement {
  readonly type: "icon";
  readonly props: UiIconProps;
  readonly children?: readonly [];
}

export type UiBadgeChildren =
  | readonly [string]
  | readonly [UiIconElement]
  | readonly [UiIconElement, string]
  | readonly [string, UiIconElement];

export type UiNode =
  | string
  | { readonly type: "text"; readonly props?: UiTextProps; readonly children: readonly (UiNode | null)[] }
  | { readonly type: "link"; readonly props: UiLinkProps; readonly children: readonly (UiNode | null)[] }
  | { readonly type: "row"; readonly props: UiRowProps; readonly children: readonly (UiNode | null)[] }
  | { readonly type: "col"; readonly props: UiColProps; readonly children: readonly (UiNode | null)[] }
  | { readonly type: "box"; readonly props: UiBoxProps; readonly children: readonly (UiNode | null)[] }
  | { readonly type: "list"; readonly props?: UiListProps; readonly children: readonly UiNode[] }
  | { readonly type: "list-item"; readonly children: readonly (UiNode | null)[] }
  | { readonly type: "spacer"; readonly children?: readonly [] }
  | UiIconElement
  | { readonly type: "badge"; readonly props?: UiBadgeProps; readonly children: UiBadgeChildren }
  | { readonly type: "bold"; readonly children: readonly (UiNode | null)[] }
  | { readonly type: "italic"; readonly children: readonly (UiNode | null)[] }
  | { readonly type: "underline"; readonly children: readonly (UiNode | null)[] }
  | { readonly type: "code"; readonly children: readonly (UiNode | null)[] };

export type UiTree = UiNode | null;

const VALID_NAMED_COLORS = new Set<string>([
  "primary",
  "surface",
  "accent",
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "status-model",
  "status-path",
  "status-branch",
  "status-state",
  "status-usage",
  "status-limit",
  "status-metadata",
  "status-mode",
  "status-thread",
  "status-progress",
]);

const HEX_RGB_RE = /^#[0-9a-fA-F]{6}$/;

const VALID_WEIGHTS = new Set<string>(["normal", "bold"]);
const VALID_BADGE_COLORS = new Set<string>(["secondary", "info", "success", "warning", "danger"]);
const VALID_LIST_MARKERS = new Set<string>(["bullet", "number", "none"]);
const VALID_ROW_WRAPS = new Set<string>(["nowrap", "wrap"]);
const VALID_ROW_JUSTIFIES = new Set<string>(["start", "center", "end", "between"]);
const VALID_ICONS = new Set<string>([
  "check",
  "x",
  "error",
  "warning",
  "info",
  "clock",
  "circle",
  "empty-circle",
  "circle-dashed",
  "arrow-up",
  "arrow-down",
  "arrow-left",
  "arrow-right",
  "timer",
  "branch",
  "code",
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

const utf8Encoder = new TextEncoder();

function utf8Len(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return `${label}: unknown field "${key}"`;
  }
  return null;
}

function isValidColor(value: unknown): boolean {
  return typeof value === "string" && (VALID_NAMED_COLORS.has(value) || HEX_RGB_RE.test(value));
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_SAFE_INT;
}

function isValidLinkHref(value: unknown): boolean {
  if (typeof value !== "string") return false;
  if (utf8Len(value) > MAX_LINK_HREF_BYTES) return false;
  if (CONTROL_CHAR_RE.test(value)) return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

const TEXT_PROPS_KEYS = new Set(["color", "weight", "italic", "underline", "preserveWhitespace", "maxLines"]);
const LINK_PROPS_KEYS = new Set(["href", "title"]);
const ROW_PROPS_KEYS = new Set(["gap", "rowGap", "background", "wrap", "justify"]);
const COL_PROPS_KEYS = new Set(["gap"]);
const BOX_ROW_KEYS = new Set(["direction", "gap", "rowGap", "background", "wrap", "justify"]);
const BOX_COL_KEYS = new Set(["direction", "gap"]);
const LIST_PROPS_KEYS = new Set(["marker"]);
const ICON_PROPS_KEYS = new Set(["name", "inline"]);
const BADGE_PROPS_KEYS = new Set(["color"]);

const NODE_KEYS_PROPS_CHILDREN = new Set(["type", "props", "children"]);
const NODE_KEYS_CHILDREN_ONLY = new Set(["type", "children"]);

function validateTextProps(props: unknown): string | null {
  if (!isRecord(props)) return "text.props must be an object";
  const err = assertAllowedKeys(props, TEXT_PROPS_KEYS, "text.props");
  if (err) return err;
  if ("color" in props && props["color"] !== null && !isValidColor(props["color"])) {
    return `text.props.color: invalid color ${JSON.stringify(props["color"])}`;
  }
  if ("weight" in props && props["weight"] !== null && (typeof props["weight"] !== "string" || !VALID_WEIGHTS.has(props["weight"]))) {
    return `text.props.weight: invalid weight ${JSON.stringify(props["weight"])}`;
  }
  if ("italic" in props && props["italic"] !== null && typeof props["italic"] !== "boolean") {
    return "text.props.italic must be boolean or null";
  }
  if ("underline" in props && props["underline"] !== null && typeof props["underline"] !== "boolean") {
    return "text.props.underline must be boolean or null";
  }
  if ("preserveWhitespace" in props && typeof props["preserveWhitespace"] !== "boolean") {
    return "text.props.preserveWhitespace must be boolean";
  }
  if ("maxLines" in props) {
    const ml = props["maxLines"];
    if (!isNonNegSafeInt(ml) || ml < 1) {
      return "text.props.maxLines must be a positive safe integer";
    }
  }
  return null;
}

function validateLinkProps(props: unknown): string | null {
  if (!isRecord(props)) return "link.props must be an object";
  const err = assertAllowedKeys(props, LINK_PROPS_KEYS, "link.props");
  if (err) return err;
  if (!isValidLinkHref(props["href"])) {
    return "link.props.href must be an absolute HTTP(S) URL of at most 8 KiB without control characters";
  }
  if ("title" in props && props["title"] !== null && typeof props["title"] !== "string") {
    return "link.props.title must be string or null";
  }
  return null;
}

function validateRowProps(props: unknown, label = "row.props", allowedKeys = ROW_PROPS_KEYS): string | null {
  if (!isRecord(props)) return `${label} must be an object`;
  const err = assertAllowedKeys(props, allowedKeys, label);
  if (err) return err;
  if (!("gap" in props) || !isNonNegSafeInt(props["gap"])) {
    return `${label}.gap must be a non-negative safe integer`;
  }
  if ("rowGap" in props && !isNonNegSafeInt(props["rowGap"])) {
    return `${label}.rowGap must be a non-negative safe integer`;
  }
  if ("background" in props && props["background"] !== null && !isValidColor(props["background"])) {
    return `${label}.background: invalid color`;
  }
  if ("wrap" in props && (typeof props["wrap"] !== "string" || !VALID_ROW_WRAPS.has(props["wrap"]))) {
    return `${label}.wrap must be "nowrap" or "wrap"`;
  }
  if ("justify" in props && (typeof props["justify"] !== "string" || !VALID_ROW_JUSTIFIES.has(props["justify"]))) {
    return `${label}.justify must be start, center, end, or between`;
  }
  return null;
}

function validateColProps(props: unknown, label = "col.props", allowedKeys = COL_PROPS_KEYS): string | null {
  if (!isRecord(props)) return `${label} must be an object`;
  const err = assertAllowedKeys(props, allowedKeys, label);
  if (err) return err;
  if (!("gap" in props) || !isNonNegSafeInt(props["gap"])) {
    return `${label}.gap must be a non-negative safe integer`;
  }
  return null;
}

function validateBoxProps(props: unknown): string | null {
  if (!isRecord(props)) return "box.props must be an object";
  if ("direction" in props) {
    if (props["direction"] === "row") {
      return validateRowProps(props, "box.props", BOX_ROW_KEYS);
    }
    if (props["direction"] === "col") {
      return validateColProps(props, "box.props", BOX_COL_KEYS);
    }
    return `box.props.direction must be "row" or "col"`;
  }
  return validateColProps(props, "box.props", COL_PROPS_KEYS);
}

function validateListProps(props: unknown): string | null {
  if (!isRecord(props)) return "list.props must be an object";
  const err = assertAllowedKeys(props, LIST_PROPS_KEYS, "list.props");
  if (err) return err;
  if ("marker" in props && (typeof props["marker"] !== "string" || !VALID_LIST_MARKERS.has(props["marker"]))) {
    return `list.props.marker must be "bullet", "number", or "none"`;
  }
  return null;
}

function validateIconElement(node: unknown, label = "icon"): string | null {
  if (!isRecord(node)) return `${label} must be an object`;
  const err = assertAllowedKeys(node, NODE_KEYS_PROPS_CHILDREN, label);
  if (err) return err;
  if (node["type"] !== "icon") return `${label}.type must be "icon"`;
  if (!("props" in node) || !isRecord(node["props"])) return `${label}.props must be an object`;
  const propsErr = assertAllowedKeys(node["props"], ICON_PROPS_KEYS, `${label}.props`);
  if (propsErr) return propsErr;
  const name = node["props"]["name"];
  if (typeof name !== "string" || !VALID_ICONS.has(name)) {
    return `${label}.props.name: unknown icon ${JSON.stringify(name)}`;
  }
  if ("inline" in node["props"] && typeof node["props"]["inline"] !== "boolean") {
    return `${label}.props.inline must be boolean`;
  }
  if ("children" in node) {
    if (!Array.isArray(node["children"]) || node["children"].length !== 0) {
      return `${label}.children must be empty array []`;
    }
  }
  return null;
}

function validateBadgeProps(props: unknown): string | null {
  if (!isRecord(props)) return "badge.props must be an object";
  const err = assertAllowedKeys(props, BADGE_PROPS_KEYS, "badge.props");
  if (err) return err;
  if ("color" in props && (typeof props["color"] !== "string" || !VALID_BADGE_COLORS.has(props["color"]))) {
    return `badge.props.color: invalid badge color`;
  }
  return null;
}

function validateBadgeChildren(children: unknown): { ok: true; count: number; label: string } | { ok: false; error: string } {
  if (!Array.isArray(children) || (children.length !== 1 && children.length !== 2)) {
    return { ok: false, error: "badge.children must have 1 or 2 entries" };
  }
  if (children.length === 1) {
    const only = children[0];
    if (typeof only === "string") return { ok: true, count: 1, label: only };
    const iconErr = validateIconElement(only, "badge.children[0]");
    if (iconErr === null) return { ok: true, count: 1, label: "" };
    return { ok: false, error: `badge.children[0] must be a string or icon (${iconErr})` };
  }
  const [first, second] = children;
  if (typeof first === "string") {
    const iconErr = validateIconElement(second, "badge.children[1]");
    if (iconErr === null) return { ok: true, count: 2, label: first };
    return { ok: false, error: `badge.children[1] must be an icon (${iconErr})` };
  }
  if (typeof second === "string") {
    const iconErr = validateIconElement(first, "badge.children[0]");
    if (iconErr === null) return { ok: true, count: 2, label: second };
    return { ok: false, error: `badge.children[0] must be an icon (${iconErr})` };
  }
  return { ok: false, error: "badge.children with 2 entries must be [icon, string] or [string, icon]" };
}

export type UiTreeValidationResult =
  | {
      readonly ok: true;
      readonly json: string;
      readonly bytes: number;
      readonly nodes: number;
      readonly maxDepth: number;
      readonly textBytes: number;
    }
  | { readonly ok: false; readonly error: string };

/**
 * Strictly validate a serialized `UiTree` JSON string against Codex's exact Rust `FromStr` decoder
 * (`deny_unknown_fields`, 64 KiB JSON checked before parsing, 256 non-null nodes, depth 16, 16 KiB text).
 */
export function validateUiTreeJson(jsonText: string): UiTreeValidationResult {
  if (typeof jsonText !== "string") {
    return { ok: false, error: "UI tree JSON must be a string" };
  }
  if (utf8Len(jsonText) > MAX_UI_TREE_JSON_BYTES) {
    return { ok: false, error: "UI tree JSON exceeds 64 KiB" };
  }
  let root: unknown;
  try {
    root = JSON.parse(jsonText);
  } catch (error) {
    return { ok: false, error: `UI tree is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  return validateParsedUiTree(root, jsonText);
}

/**
 * Strictly validate a JS `UiTree` value (`UiNode | null`, including literal string leaves like `"ready"`)
 * against Codex's exact Rust decoder rules (`deny_unknown_fields`, 64 KiB JSON, 256 nodes, depth 16, 16 KiB text).
 */
export function validateUiTree(input: unknown): UiTreeValidationResult {
  let json: string;
  try {
    json = JSON.stringify(input);
  } catch (error) {
    return { ok: false, error: `UI tree is not JSON-serializable: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (typeof json !== "string") {
    return { ok: false, error: "UI tree serialized to undefined" };
  }
  if (utf8Len(json) > MAX_UI_TREE_JSON_BYTES) {
    return { ok: false, error: "UI tree JSON exceeds 64 KiB" };
  }
  return validateParsedUiTree(JSON.parse(json), json);
}

function validateParsedUiTree(root: unknown, json: string): UiTreeValidationResult {
  const bytes = utf8Len(json);
  if (root === null) {
    return { ok: true, json, bytes, nodes: 0, maxDepth: 0, textBytes: 0 };
  }

  const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 0 }];
  let nodes = 0;
  let maxDepth = 0;
  let textBytes = 0;

  while (stack.length > 0) {
    const current = stack.pop()!;
    const { node, depth } = current;

    if (typeof node === "string") {
      if (depth > MAX_UI_TREE_DEPTH) {
        return { ok: false, error: "UI tree exceeds maximum depth 16" };
      }
      nodes += 1;
      if (nodes > MAX_UI_TREE_NODES) {
        return { ok: false, error: "UI tree exceeds 256 non-null nodes" };
      }
      if (depth > maxDepth) maxDepth = depth;
      textBytes += utf8Len(node);
      if (textBytes > MAX_UI_TREE_TEXT_BYTES) {
        return { ok: false, error: "UI tree exceeds 16 KiB of text" };
      }
      continue;
    }

    if (!isRecord(node)) {
      return { ok: false, error: "UI node must be an object or string" };
    }
    const type = node["type"];
    if (typeof type !== "string") {
      return { ok: false, error: "UI node object is missing string type" };
    }

    let badgeChildrenCount = 0;
    let badgeLabel = "";
    let childList: unknown[] | undefined;
    let allowNullChildren = true;

    switch (type) {
      case "text": {
        const keyErr = assertAllowedKeys(node, NODE_KEYS_PROPS_CHILDREN, "text");
        if (keyErr) return { ok: false, error: keyErr };
        if ("props" in node) {
          const propsErr = validateTextProps(node["props"]);
          if (propsErr) return { ok: false, error: propsErr };
        }
        if (!Array.isArray(node["children"])) return { ok: false, error: "text.children must be an array" };
        childList = node["children"];
        break;
      }
      case "link": {
        const keyErr = assertAllowedKeys(node, NODE_KEYS_PROPS_CHILDREN, "link");
        if (keyErr) return { ok: false, error: keyErr };
        const propsErr = validateLinkProps(node["props"]);
        if (propsErr) return { ok: false, error: propsErr };
        if (!Array.isArray(node["children"])) return { ok: false, error: "link.children must be an array" };
        childList = node["children"];
        break;
      }
      case "row": {
        const keyErr = assertAllowedKeys(node, NODE_KEYS_PROPS_CHILDREN, "row");
        if (keyErr) return { ok: false, error: keyErr };
        const propsErr = validateRowProps(node["props"]);
        if (propsErr) return { ok: false, error: propsErr };
        if (!Array.isArray(node["children"])) return { ok: false, error: "row.children must be an array" };
        childList = node["children"];
        break;
      }
      case "col": {
        const keyErr = assertAllowedKeys(node, NODE_KEYS_PROPS_CHILDREN, "col");
        if (keyErr) return { ok: false, error: keyErr };
        const propsErr = validateColProps(node["props"]);
        if (propsErr) return { ok: false, error: propsErr };
        if (!Array.isArray(node["children"])) return { ok: false, error: "col.children must be an array" };
        childList = node["children"];
        break;
      }
      case "box": {
        const keyErr = assertAllowedKeys(node, NODE_KEYS_PROPS_CHILDREN, "box");
        if (keyErr) return { ok: false, error: keyErr };
        const propsErr = validateBoxProps(node["props"]);
        if (propsErr) return { ok: false, error: propsErr };
        if (!Array.isArray(node["children"])) return { ok: false, error: "box.children must be an array" };
        childList = node["children"];
        break;
      }
      case "list": {
        const keyErr = assertAllowedKeys(node, NODE_KEYS_PROPS_CHILDREN, "list");
        if (keyErr) return { ok: false, error: keyErr };
        if ("props" in node) {
          const propsErr = validateListProps(node["props"]);
          if (propsErr) return { ok: false, error: propsErr };
        }
        if (!Array.isArray(node["children"])) return { ok: false, error: "list.children must be an array" };
        childList = node["children"];
        allowNullChildren = false;
        break;
      }
      case "list-item":
      case "bold":
      case "italic":
      case "underline":
      case "code": {
        const keyErr = assertAllowedKeys(node, NODE_KEYS_CHILDREN_ONLY, type);
        if (keyErr) return { ok: false, error: keyErr };
        if (!Array.isArray(node["children"])) return { ok: false, error: `${type}.children must be an array` };
        childList = node["children"];
        break;
      }
      case "spacer": {
        const keyErr = assertAllowedKeys(node, NODE_KEYS_CHILDREN_ONLY, "spacer");
        if (keyErr) return { ok: false, error: keyErr };
        if ("children" in node && (!Array.isArray(node["children"]) || node["children"].length !== 0)) {
          return { ok: false, error: "spacer.children must be empty array []" };
        }
        break;
      }
      case "icon": {
        const iconErr = validateIconElement(node);
        if (iconErr) return { ok: false, error: iconErr };
        break;
      }
      case "badge": {
        const keyErr = assertAllowedKeys(node, NODE_KEYS_PROPS_CHILDREN, "badge");
        if (keyErr) return { ok: false, error: keyErr };
        if ("props" in node) {
          const propsErr = validateBadgeProps(node["props"]);
          if (propsErr) return { ok: false, error: propsErr };
        }
        const badgeRes = validateBadgeChildren(node["children"]);
        if (!badgeRes.ok) return { ok: false, error: badgeRes.error };
        badgeChildrenCount = badgeRes.count;
        badgeLabel = badgeRes.label;
        break;
      }
      default:
        return { ok: false, error: `unknown UI node type "${type}"` };
    }

    const effectiveDepth = depth + (badgeChildrenCount > 0 ? 1 : 0);
    if (effectiveDepth > MAX_UI_TREE_DEPTH) {
      return { ok: false, error: "UI tree exceeds maximum depth 16" };
    }
    if (effectiveDepth > maxDepth) maxDepth = effectiveDepth;

    nodes += 1 + badgeChildrenCount;
    if (nodes > MAX_UI_TREE_NODES) {
      return { ok: false, error: "UI tree exceeds 256 non-null nodes" };
    }

    if (badgeLabel.length > 0) {
      textBytes += utf8Len(badgeLabel);
      if (textBytes > MAX_UI_TREE_TEXT_BYTES) {
        return { ok: false, error: "UI tree exceeds 16 KiB of text" };
      }
    }

    if (childList !== undefined) {
      for (const child of childList) {
        if (child === null) {
          if (!allowNullChildren) return { ok: false, error: `${type}.children must not contain null` };
          continue;
        }
        stack.push({ node: child, depth: depth + 1 });
      }
    }
  }

  return { ok: true, json, bytes, nodes, maxDepth, textBytes };
}

function badgeColorForSeverity(severity: Severity): UiBadgeColor | undefined {
  switch (severity) {
    case "urgent":
      return "danger";
    case "act":
      return "warning";
    case "notice":
      return "info";
    default:
      return undefined;
  }
}

function textColorForSeverity(severity: Severity): UiColor {
  switch (severity) {
    case "urgent":
      return "red";
    case "act":
      return "yellow";
    case "notice":
      return "status-state";
    case "info":
      return "primary";
    case "quiet":
      return "status-metadata";
  }
}

export interface EncodeUiTreeOptions {
  readonly maxItems?: number;
  readonly now?: number;
}

/**
 * Encode a `GlanceDoc` into a validated Codex `UiTree` JSON value.
 *
 * Guarantees the returned tree passes `validateUiTree` (falls back to a bounded single `text` node
 * if anything ever exceeds Codex's limits).
 */
export function encodeGlanceToUiTree(doc: GlanceDoc, opts: EncodeUiTreeOptions = {}): UiTree {
  const maxItems = Math.min(opts.maxItems ?? 4, 8);
  const now = opts.now ?? Date.now();
  const children: UiNode[] = [];

  if (doc.scope.kind === "project" && doc.scope.rootName) {
    const scopeText = escapeForTerminal(
      doc.scope.branch ? `${doc.scope.rootName}/${doc.scope.branch}` : doc.scope.rootName,
    );
    if (scopeText.length > 0) {
      children.push({
        type: "text",
        props: { color: "status-branch" },
        children: [scopeText],
      });
    }
  }

  const items: Item[] = [];
  let unavailableCount = 0;
  let staleCount = 0;
  for (const section of doc.sections) {
    if (section.status === "unavailable") unavailableCount += 1;
    if (section.status === "stale") staleCount += 1;
    for (const item of section.items) {
      items.push(item);
      if (items.length >= maxItems) break;
    }
    if (items.length >= maxItems) break;
  }

  let progressPills = 0;
  for (const item of items) {
    const label = escapeForTerminal(item.short || item.title).slice(0, 64);
    if (label.length === 0) continue;
    const firstMeasure = item.measures[0] !== undefined ? escapeForTerminal(formatMeasure(item.measures[0], now)).slice(0, 32) : "";
    const text = firstMeasure ? `${label} (${firstMeasure})` : label;
    const badgeColor = badgeColorForSeverity(item.severity);
    if (badgeColor !== undefined) {
      const tag = severityTag(item.severity);
      children.push({
        type: "badge",
        props: { color: badgeColor },
        children: [tag ? `${tag} ${text}` : text],
      });
    } else {
      children.push({
        type: "text",
        props: { color: textColorForSeverity(item.severity) },
        children: [text],
      });
    }
    if (item.progress !== undefined && progressPills < 2) {
      const pill = escapeForTerminal(formatCompactProgressPill(item.progress)).slice(0, 40);
      if (pill.length > 0) {
        children.push({
          type: "text",
          props: { color: "status-progress" },
          children: [pill],
        });
        progressPills += 1;
      }
    }
  }

  if (items.length === 0) {
    const fallback =
      unavailableCount > 0
        ? "niwa: unavailable"
        : staleCount > 0
          ? "niwa: stale"
          : "niwa: quiet";
    children.push({
      type: "text",
      props: { color: unavailableCount > 0 ? "yellow" : "status-metadata" },
      children: [fallback],
    });
  } else if (staleCount > 0) {
    children.push({
      type: "text",
      props: { color: "status-metadata" },
      children: ["stale"],
    });
  }

  // Intersperse subtle separators inside a single compact horizontal row.
  const separated: UiNode[] = [];
  for (let i = 0; i < children.length; i += 1) {
    if (i > 0) {
      separated.push({ type: "text", props: { color: "status-metadata" }, children: ["·"] });
    }
    separated.push(children[i]!);
  }

  const candidate: UiNode =
    separated.length === 1
      ? separated[0]!
      : {
          type: "row",
          props: { gap: 1, wrap: "nowrap" },
          children: separated,
        };

  const validated = validateUiTree(candidate);
  if (validated.ok) return candidate;

  // Guaranteed safe fallback: single plain text node strictly bounded below 16 KiB.
  const plain = formatGlanceSingleLine(doc, { format: "plain", width: 120, now });
  return {
    type: "text",
    children: [plain || "niwa"],
  };
}

/** Parsed validated hints from Codex's `_meta["com.openai/codex-statusline-state"]`. */
export interface ParsedCodexStatuslineState {
  readonly scope: ScopeHint;
  readonly model?: string;
  readonly externalThreadId?: string;
  readonly agentState?: string;
}

/**
 * Safely extract validated hints from `_meta["com.openai/codex-statusline-state"]`.
 *
 * Never assumes `cwd` is present or that `thread.id` is bound to a Niwa session (Astra §2.10).
 */
export function parseCodexStatuslineState(meta: unknown): ParsedCodexStatuslineState {
  if (!isRecord(meta)) return { scope: {} };
  const state = meta[CODEX_STATUSLINE_STATE_META_KEY];
  if (!isRecord(state)) return { scope: {} };

  const thread = isRecord(state["thread"]) ? state["thread"] : undefined;
  const workspace = thread && isRecord(thread["workspace"]) ? thread["workspace"] : undefined;
  const model = thread && isRecord(thread["model"]) ? thread["model"] : undefined;
  const agent = thread && isRecord(thread["agent"]) ? thread["agent"] : undefined;

  const rawCwd = workspace?.["cwd"];
  const cwd =
    typeof rawCwd === "string" &&
    rawCwd.trim().length > 0 &&
    rawCwd.trim().length <= 1024 &&
    !CONTROL_CHAR_RE.test(rawCwd)
      ? rawCwd.trim()
      : undefined;

  const rawModel = model?.["display_name"] ?? model?.["id"];
  const modelName = typeof rawModel === "string" ? escapeForTerminal(rawModel).slice(0, 64) || undefined : undefined;

  const rawThreadId = thread?.["id"];
  const externalThreadId =
    typeof rawThreadId === "string" ? escapeForTerminal(rawThreadId).slice(0, 128) || undefined : undefined;

  const rawAgentState = agent?.["state"];
  const agentState =
    typeof rawAgentState === "string" ? escapeForTerminal(rawAgentState).slice(0, 32) || undefined : undefined;

  return {
    scope: cwd === undefined ? {} : { cwd },
    ...(modelName === undefined ? {} : { model: modelName }),
    ...(externalThreadId === undefined ? {} : { externalThreadId }),
    ...(agentState === undefined ? {} : { agentState }),
  };
}
