// Tests for Claude Code statusLine parser/renderer, shell escaping, and hook adapters.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GlanceDoc } from "@niwa-labs/surface/contract";

import {
  formatClaudeAmbient,
  parseClaudeStatuslineStdin,
  renderClaudeStatusline,
} from "../src/claude.ts";
import {
  HOOK_BRIEF_MAX_BYTES,
  buildSessionStartBrief,
  computePromptSubmitDelta,
  formatHookOutput,
  parseHookInput,
  readHookDedupState,
  writeHookDedupState,
} from "../src/hooks.ts";
import {
  AGENT_ENV_MARKERS,
  detectCallerMode,
  displayWidth,
  escapeForStarship,
  escapeForTerminal,
  escapeForTmux,
  escapeForZsh,
  formatCompactProgressPill,
  formatGlanceDocument,
  formatGlanceSingleLine,
  formatMeasure,
  osc8Link,
} from "../src/shell.ts";

function makeDoc(overrides: Partial<GlanceDoc> = {}): GlanceDoc {
  return {
    view: "repo",
    audience: "publicLine",
    scope: { kind: "project", root: "r-1", rootName: "app", branch: "main" },
    asOf: 1_700_000_000_000,
    sections: [
      {
        id: "inbox",
        title: "Decisions",
        status: "fresh",
        total: 3,
        items: [
          {
            id: "i-1",
            subject: { kind: "request", id: "req-1" },
            decisionKey: "request:req-1",
            severity: "urgent",
            short: "Approve deploy",
            title: "Approve production deploy",
            origin: "system",
            measures: [{ kind: "time", at: 1_700_000_360_000, meaning: "due" }],
            open: { type: "entity", ref: { kind: "request", id: "req-1" } },
            commands: [],
          },
          {
            id: "i-2",
            subject: { kind: "operation", id: "op-2" },
            severity: "info",
            short: "pool 5/6",
            title: "Pool capacity 5/6",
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

describe("Claude Code statusLine parser and renderer", () => {
  test("prioritizes worktree.path > workspace.current_dir > workspace.project_dir > cwd and extracts local ambient", () => {
    const full = parseClaudeStatuslineStdin(
      JSON.stringify({
        cwd: "/tmp/fallback",
        session_id: "claude-uuid-1234",
        workspace: { current_dir: "/tmp/current", project_dir: "/tmp/project" },
        worktree: { path: "/tmp/wt-feat", branch: "feat-x" },
        context_window: { used_percentage: 42.4 },
        cost: { total_cost_usd: 0.184 },
        rate_limits: { five_hour: { used_percentage: 68 } },
      }),
    );
    expect(full.valid).toBe(true);
    expect(full.scope).toEqual({ cwd: "/tmp/wt-feat" });
    expect(full.scope.session).toBeUndefined();
    expect(full.ambient.externalSessionId).toBe("claude-uuid-1234");
    expect(full.ambient.contextUsedPct).toBe(42);
    expect(full.ambient.costUsd).toBeCloseTo(0.184);
    expect(full.ambient.fiveHourUsedPct).toBe(68);
    expect(formatClaudeAmbient(full.ambient)).toEqual(["ctx 42%", "$0.18", "5h 68%"]);

    // Without worktree, picks workspace.current_dir over project_dir and cwd.
    const noWt = parseClaudeStatuslineStdin(
      JSON.stringify({
        cwd: "/tmp/fallback",
        workspace: { current_dir: "/tmp/current", project_dir: "/tmp/project" },
      }),
    );
    expect(noWt.scope).toEqual({ cwd: "/tmp/current" });

    // Without current_dir, picks project_dir.
    const onlyProj = parseClaudeStatuslineStdin(
      JSON.stringify({ cwd: "/tmp/fallback", workspace: { project_dir: "/tmp/project" } }),
    );
    expect(onlyProj.scope).toEqual({ cwd: "/tmp/project" });
  });

  test("handles partial, empty, and malformed stdin safely without throwing", () => {
    expect(parseClaudeStatuslineStdin("")).toEqual({ valid: false, scope: {}, ambient: {} });
    expect(parseClaudeStatuslineStdin("{broken")).toEqual({ valid: false, scope: {}, ambient: {} });
    expect(parseClaudeStatuslineStdin("[]")).toEqual({ valid: false, scope: {}, ambient: {} });
    const partial = parseClaudeStatuslineStdin(JSON.stringify({ cwd: "/tmp/ok" }));
    expect(partial.valid).toBe(true);
    expect(partial.scope).toEqual({ cwd: "/tmp/ok" });
    expect(partial.ambient).toEqual({});
  });

  test("width-aware rendering preserves urgent items on narrow widths and returns empty when offline", () => {
    const doc = makeDoc();
    const ambient = { contextUsedPct: 42, costUsd: 0.18 };
    const wide = renderClaudeStatusline(doc, ambient, { width: 120, now: 1_700_000_000_000 });
    expect(wide).toContain("[!] Approve deploy");
    expect(wide).toContain("ctx 42%");
    expect(wide).not.toContain("\n");

    const narrow = renderClaudeStatusline(doc, ambient, { width: 22, now: 1_700_000_000_000 });
    expect(displayWidth(narrow)).toBeLessThanOrEqual(22);
    expect(narrow).toContain("Approve");

    // Offline (doc === null) returns empty unless wrappedPrefix is present.
    expect(renderClaudeStatusline(null, ambient)).toBe("");
    expect(renderClaudeStatusline(null, ambient, { wrappedPrefix: "user-prompt" })).toBe("user-prompt");
  });
});

describe("shell encoders and sanitization", () => {
  test("escapes control chars, ANSI injections, Unicode bidi overrides, tmux #(...), and zsh/shell substitutions", () => {
    const hostile = "PR \x1b[31mred\x1b[0m \u202eevil\u2066 #(rm -rf /) $(whoami) `id` %F{red}\nline2";
    const plain = escapeForTerminal(hostile);
    expect(plain).not.toContain("\x1b");
    expect(plain).not.toContain("\u202e");
    expect(plain).not.toContain("\u2066");
    expect(plain).not.toContain("\n");

    const tmux = escapeForTmux(hostile);
    expect(tmux).toContain("##(rm -rf /)");
    expect(tmux).not.toMatch(/(?<!#)#\(/);

    const zsh = escapeForZsh(hostile);
    expect(zsh).toContain("%%F{red}");
    expect(zsh).toContain("\\$(whoami)");
    expect(zsh).toContain("\\`id\\`");

    const starship = escapeForStarship(hostile);
    expect(starship).toContain("\\$(whoami)");
    expect(starship).toContain("\\`id\\`");

    const doc = makeDoc({
      sections: [
        {
          id: "s",
          status: "fresh",
          total: 1,
          items: [
            {
              id: "x",
              subject: { kind: "request", id: "req-x" },
              severity: "act",
              short: "#(pwn) $(pwn) `pwn` %n",
              title: "#(pwn) $(pwn) `pwn` %n",
              origin: "external",
              measures: [],
              open: { type: "view", id: "inbox" },
              commands: [],
            },
          ],
        },
      ],
    });
    expect(formatGlanceSingleLine(doc, { format: "tmux" })).toContain("##(pwn)");
    expect(formatGlanceSingleLine(doc, { format: "zsh" })).toContain("%%n");
    expect(formatGlanceSingleLine(doc, { format: "zsh" })).toContain("\\$(pwn)");
  });

  test("distinguishes infinite vs zero vs finite capacity and validates OSC-8 hyperlinks", () => {
    expect(formatMeasure({ kind: "capacity", used: 3, limit: null, unit: "slots" })).toBe("3/∞ slots");
    expect(formatMeasure({ kind: "capacity", used: 0, limit: 0, unit: "slots" })).toBe("0/0 slots");
    expect(formatMeasure({ kind: "capacity", used: 5, limit: 6, unit: "slots" })).toBe("5/6 slots");

    expect(osc8Link("open", "http://127.0.0.1:4321/?target=niwa%3A%2F%2Fview%2Fhome")).toContain("\x1b]8;;http://127.0.0.1:4321/");
    expect(osc8Link("bad", "javascript:alert(1)")).toBe("bad");
    expect(osc8Link("bad", "http://user:pass@127.0.0.1/")).toBe("bad");

    const md = formatGlanceDocument(makeDoc(), "md", { now: 1_700_000_000_000 });
    expect(md).toContain("# Niwa · repo");
    expect(md).toContain("niwa://entity/request/req-1");
  });
});

describe("hook adapters (SessionStart <= 1 KiB & UserPromptSubmit deduplicated delta)", () => {
  test("SessionStart brief stays strictly <= 1 KiB UTF-8 and formats valid harness JSON", () => {
    const manyItems = Array.from({ length: 40 }, (_, i) => ({
      id: `item-${String(i)}`,
      subject: { kind: "request" as const, id: `req-${String(i)}` },
      severity: "act" as const,
      short: `Request ${String(i)}`,
      title: `Long request title number ${String(i)} requiring attention from owner`,
      origin: "system" as const,
      measures: [],
      open: { type: "entity" as const, ref: { kind: "request" as const, id: `req-${String(i)}` } },
      commands: [],
    }));
    const bigDoc = makeDoc({
      sections: [{ id: "inbox", title: "Inbox", status: "fresh", total: 40, items: manyItems }],
    });
    const brief = buildSessionStartBrief(bigDoc);
    expect(new TextEncoder().encode(brief).byteLength).toBeLessThanOrEqual(HOOK_BRIEF_MAX_BYTES);
    expect(brief).toContain("more; run `niwa glance`");

    const claudeOut = JSON.parse(formatHookOutput("claude", "session-start", brief)) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(claudeOut.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(claudeOut.hookSpecificOutput.additionalContext).toBe(brief);

    // Offline / empty produces valid `{}`.
    expect(formatHookOutput("claude", "session-start", null)).toBe("{}");
    expect(formatHookOutput("codex", "prompt-submit", "")).toBe("{}");
    expect(formatHookOutput("agy", "session-start", "")).toBe("{}");
    expect(formatHookOutput("opencode", "prompt-submit", null)).toBe("{}");
  });

  test("UserPromptSubmit deduplicates by decisionKey and only emits new keys or severity escalations", () => {
    const tmp = mkdtempSync(join(tmpdir(), "niwa-hook-dedup-"));
    try {
      const doc1 = makeDoc({
        sections: [
          {
            id: "inbox",
            status: "fresh",
            total: 1,
            items: [
              {
                id: "r1",
                subject: { kind: "request", id: "req-1" },
                decisionKey: "request:req-1",
                severity: "notice",
                short: "Review",
                title: "Review PR",
                origin: "system",
                measures: [],
                open: { type: "entity", ref: { kind: "request", id: "req-1" } },
                commands: [],
              },
            ],
          },
        ],
      });

      const first = computePromptSubmitDelta(doc1, undefined);
      expect(first.deltaItems).toHaveLength(1);
      expect(first.text).toContain("Review PR");
      writeHookDedupState(tmp, "claude", "chat-1", first.nextState);

      const loaded = readHookDedupState(tmp, "claude", "chat-1");
      expect(loaded?.seen["request:req-1"]).toBe("notice");

      // Identical second prompt -> zero delta -> empty `{}`.
      const second = computePromptSubmitDelta(doc1, loaded);
      expect(second.deltaItems).toHaveLength(0);
      expect(second.text).toBe("");
      expect(formatHookOutput("claude", "prompt-submit", second.text)).toBe("{}");

      // Severity escalation notice -> urgent triggers delta!
      const escalatedDoc = makeDoc({
        sections: [
          {
            id: "inbox",
            status: "fresh",
            total: 1,
            items: [
              {
                ...doc1.sections[0]!.items[0]!,
                severity: "urgent",
              },
            ],
          },
        ],
      });
      const third = computePromptSubmitDelta(escalatedDoc, loaded);
      expect(third.deltaItems).toHaveLength(1);
      expect(third.text).toContain("[!] Review PR");

      // State file mode is strictly 0600 (owner read/write only).
      const stateDir = join(tmp, "run", "hook-state");
      const files = new Bun.Glob("*.json").scanSync({ cwd: stateDir });
      for (const file of files) {
        const mode = statSync(join(stateDir, file)).mode & 0o777;
        expect(mode).toBe(0o600);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("parseHookInput handles malformed stdin gracefully", () => {
    expect(parseHookInput("not-json", "/tmp/fallback")).toEqual({ scope: { cwd: "/tmp/fallback" } });
    const ok = parseHookInput(JSON.stringify({ worktree: { path: "/tmp/wt" }, session_id: "chat-9" }));
    expect(ok).toEqual({ scope: { cwd: "/tmp/wt" }, chatKey: "chat-9" });
  });
});

describe("detectCallerMode and compact Kimi progress pill", () => {
  test("auto-detects agent on non-TTY or any known agent/CI env marker, human on clean TTY, with explicit overrides", () => {
    // Clean interactive TTY -> human
    expect(detectCallerMode({}, true)).toBe("human");
    // Piped / non-TTY -> agent
    expect(detectCallerMode({}, false)).toBe("agent");
    // Falsy markers stay human on TTY
    expect(detectCallerMode({ CI: "0", AGENT: "false", CLAUDECODE: "  " }, true)).toBe("human");

    // Every known agent/CI marker flips clean TTY to agent
    for (const marker of AGENT_ENV_MARKERS) {
      expect(detectCallerMode({ [marker]: "1" }, true), marker).toBe("agent");
    }

    // Explicit overrides win over both TTY and env markers
    expect(detectCallerMode({ CLAUDECODE: "1" }, false, { human: true })).toBe("human");
    expect(detectCallerMode({}, true, { agent: true })).toBe("agent");
  });

  test("formats bounded, unbounded, and lower-bound Kimi progress pills concisely", () => {
    expect(
      formatCompactProgressPill({
        unit: "items",
        criticalSteps: 4,
        totalWork: 9,
        parallelism: 2.25,
        done: 3,
        total: 5,
        tree: [],
      }),
    ).toBe("3/5 C=4 P=2.25×");

    expect(
      formatCompactProgressPill({
        unit: "rounds",
        criticalSteps: 6,
        totalWork: 14,
        parallelism: 2.33,
        toolCalls: 28,
        tree: [],
      }),
    ).toBe("C=6 P=2.33× 28c");

    expect(
      formatCompactProgressPill({
        unit: "lower-bound",
        criticalSteps: 3,
        totalWork: 5,
        parallelism: null,
        toolCalls: 11,
        tree: [],
      }),
    ).toBe("C>=3 11c");

    // Fact-vs-forecast prefill & overrun (#558)
    expect(
      formatCompactProgressPill({
        unit: "rounds",
        criticalSteps: 4,
        totalWork: 9,
        parallelism: 2.25,
        toolCalls: 12,
        estimatedCalls: 14,
        estimateSource: "history",
        tree: [],
      }),
    ).toBe("C=4 P=2.25× ~12/14c");

    expect(
      formatCompactProgressPill({
        unit: "rounds",
        criticalSteps: 6,
        totalWork: 14,
        parallelism: 2.33,
        toolCalls: 18,
        estimatedCalls: 14,
        estimateSource: "plan",
        tree: [],
      }),
    ).toBe("C=6 P=2.33× 18/~14c");
  });
});
