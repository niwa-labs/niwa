// Golden validation and encoding tests for Codex TUI `UiTree` against `codex-rs/tui/src/ui_tree/`.

import { describe, expect, test } from "bun:test";

import type { GlanceDoc } from "@niwa-labs/surface/contract";

import {
  CODEX_STATUSLINE_STATE_META_KEY,
  MAX_UI_TREE_DEPTH,
  MAX_UI_TREE_JSON_BYTES,
  MAX_UI_TREE_NODES,
  MAX_UI_TREE_TEXT_BYTES,
  encodeGlanceToUiTree,
  parseCodexStatuslineState,
  validateUiTree,
  validateUiTreeJson,
} from "../src/codex.ts";

function sampleDoc(overrides: Partial<GlanceDoc> = {}): GlanceDoc {
  return {
    view: "repo",
    audience: "publicLine",
    scope: { kind: "project", root: "r-1", rootName: "niwa", branch: "feat/surfaces" },
    asOf: 1_700_000_000_000,
    sections: [
      {
        id: "decisions",
        title: "Waiting on you",
        status: "fresh",
        total: 2,
        items: [
          {
            id: "req-1",
            subject: { kind: "request", id: "req-1" },
            decisionKey: "request:req-1",
            severity: "urgent",
            short: "2 requests",
            title: "Approve release",
            origin: "system",
            measures: [{ kind: "count", value: 2 }],
            open: { type: "entity", ref: { kind: "request", id: "req-1" } },
            commands: [],
          },
          {
            id: "pool-1",
            subject: { kind: "operation", id: "op-1" },
            severity: "act",
            short: "5/6 busy",
            title: "Pool near limit",
            origin: "system",
            measures: [{ kind: "capacity", used: 5, limit: 6, unit: "slots" }],
            open: { type: "view", id: "ops" },
            commands: [],
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("Codex UiTree strict validator (matching codex-rs/tui/src/ui_tree)", () => {
  test("accepts valid UiTree elements including null, strings, text, row, col, box, badge, icon, link, list", () => {
    const validCases: unknown[] = [
      null,
      "ready",
      { type: "text", children: ["2 requests · 5/6 busy"] },
      {
        type: "text",
        props: { color: "status-branch", weight: "bold", italic: false, underline: null, preserveWhitespace: true, maxLines: 2 },
        children: ["main", null, { type: "code", children: ["niwa"] }],
      },
      {
        type: "row",
        props: { gap: 1, rowGap: 0, background: "#1e293b", wrap: "nowrap", justify: "between" },
        children: [
          { type: "badge", props: { color: "danger" }, children: ["[!] 2 requests"] },
          { type: "spacer" },
          {
            type: "badge",
            props: { color: "info" },
            children: [{ type: "icon", props: { name: "branch", inline: true } }, "main"],
          },
        ],
      },
      {
        type: "link",
        props: { href: "https://example.test/pr/42", title: "PR 42" },
        children: ["#42"],
      },
      {
        type: "box",
        props: { gap: 1 },
        children: [{ type: "bold", children: ["A"] }, { type: "italic", children: ["B"] }, { type: "underline", children: ["C"] }],
      },
      {
        type: "box",
        props: { direction: "row", gap: 2, wrap: "wrap", justify: "start" },
        children: [{ type: "text", children: ["left"] }],
      },
      {
        type: "list",
        props: { marker: "bullet" },
        children: [{ type: "list-item", children: ["one"] }],
      },
    ];

    for (const tree of validCases) {
      const res = validateUiTree(tree);
      expect(res.ok, !res.ok ? res.error : undefined).toBe(true);
    }
  });

  test("rejects unknown fields including extension version: 1 (deny_unknown_fields)", () => {
    const invalidCases: unknown[] = [
      { version: 1, type: "text", children: ["hi"] },
      { type: "text", props: { color: "primary", bogus: true }, children: ["hi"] },
      { type: "row", props: { gap: 1, extra: 2 }, children: ["hi"] },
      { type: "row", children: ["missing required props.gap"] },
      { type: "col", props: { gap: -1 }, children: ["negative gap"] },
      { type: "box", props: { gap: 1, wrap: "wrap" }, children: ["row-only prop on default col box"] },
      { type: "box", props: { direction: "col", gap: 1, justify: "end" }, children: ["row-only prop on col box"] },
      { type: "code", props: {}, children: ["code does not take props"] },
      { type: "bold", props: {}, children: ["bold does not take props"] },
      { type: "spacer", children: ["spacer must be empty"] },
      { type: "icon", props: { name: "not-a-real-icon" } },
      { type: "badge", props: { color: "purple" }, children: ["bad badge color"] },
      { type: "badge", children: ["too", "many", "items"] },
      { type: "badge", children: ["a", "b"] },
      { type: "list", children: [null] },
      { type: "text", props: { maxLines: 0 }, children: ["maxLines must be >= 1"] },
      { type: "text", props: { color: "#12345" }, children: ["short hex"] },
      { type: "row", props: { gap: 1, justify: null }, children: ["justify cannot be null"] },
    ];

    for (const tree of invalidCases) {
      expect(validateUiTree(tree).ok).toBe(false);
    }
  });

  test("rejects unsafe LinkHref values", () => {
    for (const href of [
      "relative/path",
      "file:///tmp/secret",
      "javascript:alert(1)",
      "https://example.test/\u001b[31m",
      `https://example.test/${"a".repeat(9_000)}`,
    ]) {
      const res = validateUiTree({ type: "link", props: { href }, children: ["x"] });
      expect(res.ok).toBe(false);
    }
  });

  test("enforces exact 256 node limit (counting Badge children), depth 16 limit, 16 KiB text, and 64 KiB JSON", () => {
    // 1 root + 255 string children = 256 nodes (ok); 256 string children = 257 nodes (rejected).
    const ok256 = { type: "text", children: Array.from({ length: MAX_UI_TREE_NODES - 1 }, () => "") };
    expect(validateUiTree(ok256).ok).toBe(true);
    const bad257 = { type: "text", children: Array.from({ length: MAX_UI_TREE_NODES }, () => "") };
    expect(validateUiTree(bad257).ok).toBe(false);

    // Badge with [icon, label] counts as 1 + 2 = 3 nodes.
    // 1 root + 85 * 3 = 256 (ok); + 1 extra string = 257 (rejected).
    const twoChildBadge = {
      type: "badge",
      children: [{ type: "icon", props: { name: "info" } }, "x"],
    };
    expect(validateUiTree({ type: "text", children: Array.from({ length: 85 }, () => twoChildBadge) }).ok).toBe(true);
    expect(
      validateUiTree({ type: "text", children: [...Array.from({ length: 85 }, () => twoChildBadge), ""] }).ok,
    ).toBe(false);

    // Depth 16 exact: root at 0 -> 15 nested wrappers -> leaf at 16 (ok); one more wrapper -> leaf at 17 (rejected).
    let nested: unknown = "leaf";
    for (let i = 0; i < MAX_UI_TREE_DEPTH; i += 1) {
      nested = { type: "text", children: [nested] };
    }
    expect(validateUiTree(nested).ok).toBe(true);
    expect(validateUiTree({ type: "text", children: [nested] }).ok).toBe(false);

    // Badge at depth 16 has depth + 1 = 17 > 16 (rejected), at depth 15 has 16 (ok).
    let badgeAt15: unknown = { type: "badge", children: ["ok"] };
    for (let i = 0; i < MAX_UI_TREE_DEPTH - 1; i += 1) {
      badgeAt15 = { type: "text", children: [badgeAt15] };
    }
    expect(validateUiTree(badgeAt15).ok).toBe(true);
    expect(validateUiTree({ type: "text", children: [badgeAt15] }).ok).toBe(false);

    // 16 KiB UTF-8 text leaf ceiling.
    expect(validateUiTree({ type: "text", children: ["a".repeat(MAX_UI_TREE_TEXT_BYTES)] }).ok).toBe(true);
    expect(validateUiTree({ type: "text", children: ["a".repeat(MAX_UI_TREE_TEXT_BYTES + 1)] }).ok).toBe(false);

    // 64 KiB JSON byte ceiling (raw JSON validated pre-parse).
    const oversizedJson = `{"type":"text","children":[${" ".repeat(MAX_UI_TREE_JSON_BYTES)}"x"]}`;
    expect(validateUiTreeJson(oversizedJson).ok).toBe(false);
    expect(validateUiTreeJson('"ready"').ok).toBe(true);
    expect(validateUiTreeJson("null").ok).toBe(true);
    expect(validateUiTreeJson("{bad").ok).toBe(false);
  });
});

describe("encodeGlanceToUiTree & parseCodexStatuslineState", () => {
  test("encodes a GlanceDoc into a valid bounded Codex UiTree with scope, badges, and sanitized text", () => {
    const doc = sampleDoc();
    const tree = encodeGlanceToUiTree(doc);
    const check = validateUiTree(tree);
    expect(check.ok, !check.ok ? check.error : undefined).toBe(true);
    if (check.ok) {
      expect(check.json).toContain("niwa/feat/surfaces");
      expect(check.json).toContain("2 requests");
      expect(check.json).toContain("5/6 busy");
      expect(check.json).not.toContain('"version"');
    }
  });

  test("handles empty, stale, and unavailable docs cleanly", () => {
    for (const doc of [
      sampleDoc({ sections: [] }),
      sampleDoc({ sections: [{ id: "a", status: "unavailable", total: null, items: [] }] }),
      sampleDoc({ sections: [{ id: "a", status: "stale", total: 0, items: [] }] }),
    ]) {
      const check = validateUiTree(encodeGlanceToUiTree(doc));
      expect(check.ok, !check.ok ? check.error : undefined).toBe(true);
    }
  });

  test("surfaces compact Kimi progress pill with status-progress color for active items with progress", () => {
    const progressDoc = sampleDoc({
      sections: [
        {
          id: "progress",
          title: "Progress",
          status: "fresh",
          total: 2,
          items: [
            {
              id: "swarm-1",
              subject: { kind: "mission", id: "m-1" },
              severity: "info",
              short: "Swarm m-1",
              title: "Swarm mission m-1",
              origin: "system",
              measures: [],
              open: { type: "view", id: "progress" },
              commands: [],
              progress: {
                unit: "rounds",
                criticalSteps: 4,
                totalWork: 9,
                parallelism: 2.25,
                toolCalls: 18,
                estimatedCalls: 14,
                estimateSource: "history",
                tree: [],
              },
            },
            {
              id: "plan-1",
              subject: { kind: "operation", id: "op-plan" },
              severity: "notice",
              short: "Release plan",
              title: "Release checklist",
              origin: "system",
              measures: [],
              open: { type: "view", id: "progress" },
              commands: [],
              progress: {
                unit: "items",
                criticalSteps: 3,
                totalWork: 5,
                parallelism: 1.67,
                done: 3,
                total: 5,
                tree: [],
              },
            },
          ],
        },
      ],
    });

    const tree = encodeGlanceToUiTree(progressDoc);
    const check = validateUiTree(tree);
    expect(check.ok, !check.ok ? check.error : undefined).toBe(true);
    if (check.ok) {
      expect(validateUiTreeJson(check.json).ok).toBe(true);
      expect(check.json).toContain('"status-progress"');
      expect(check.json).toContain("C=4 P=2.25× 18/~14c");
      expect(check.json).toContain("3/5 C=3 P=1.67×");
    }
  });

  test("parseCodexStatuslineState extracts only validated cwd and never treats thread.id as Niwa session", () => {
    const parsed = parseCodexStatuslineState({
      [CODEX_STATUSLINE_STATE_META_KEY]: {
        thread: {
          id: "thr-ext-999",
          workspace: { cwd: "/tmp/demo-repo" },
          model: { display_name: "gpt-5" },
          agent: { state: "working" },
        },
      },
    });
    expect(parsed.scope).toEqual({ cwd: "/tmp/demo-repo" });
    expect(parsed.scope.session).toBeUndefined();
    expect(parsed.externalThreadId).toBe("thr-ext-999");
    expect(parsed.model).toBe("gpt-5");

    // Control characters in cwd are rejected cleanly.
    const bad = parseCodexStatuslineState({
      [CODEX_STATUSLINE_STATE_META_KEY]: {
        thread: { workspace: { cwd: "/tmp/evil\x1b[31m" } },
      },
    });
    expect(bad.scope).toEqual({});
    expect(parseCodexStatuslineState(undefined).scope).toEqual({});
  });
});
