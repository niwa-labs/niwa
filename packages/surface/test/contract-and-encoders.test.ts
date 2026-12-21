import { describe, expect, test } from "bun:test";

import {
  boundedAsciiBar,
  brailleToolBar,
  compactProgressBar,
  DEFAULT_PLACEMENTS,
  displayWidth,
  escapeForMarkdown,
  escapeForStarship,
  escapeForTerminal,
  escapeForTmux,
  escapeForZsh,
  forecastPrefillBar,
  formatGlance,
  formatTarget,
  parseTarget,
  phaseSegmentedBar,
  safeParseTarget,
  target,
  TargetError,
  truncateToWidth,
  type GlanceDoc,
} from "../src/index.ts";

describe("niwa:// canonical target codec", () => {
  test("formats and parses entity, pr, app, screen, and view targets losslessly", () => {
    const cases = [
      {
        t: target.entity("pr", "repo-7", 412, { section: "checks" }),
        uri: "niwa://entity/pr/repo-7/412?section=checks",
      },
      {
        t: target.entity("session", "s-41"),
        uri: "niwa://entity/session/s-41",
      },
      {
        t: target.entity("operation", "op-9", { anchor: "attempt-2" }),
        uri: "niwa://entity/operation/op-9#attempt-2",
      },
      {
        t: target.app("my-dashboard"),
        uri: "niwa://entity/app/my-dashboard",
      },
      {
        t: target.app("my-dashboard", { digest: "sha256:0123456789abcdef" }),
        uri: "niwa://entity/app/my-dashboard/sha256%3A0123456789abcdef",
      },
      {
        t: target.view("morning"),
        uri: "niwa://view/morning",
      },
      {
        t: target.view("repo", { root: "repo-7" }),
        uri: "niwa://view/repo?root=repo-7",
      },
      {
        t: target.screen("sessions.new", { repo: "repo-7", profile: "fast" }),
        uri: "niwa://screen/sessions.new?profile=fast&repo=repo-7",
      },
    ];

    for (const { t, uri } of cases) {
      expect(formatTarget(t)).toBe(uri);
      expect(parseTarget(uri)).toEqual(t);
    }
  });

  test("safely encodes special path characters in segments", () => {
    const t = target.entity("pr", "org/my repo", 42);
    const uri = formatTarget(t);
    expect(uri).toBe("niwa://entity/pr/org%2Fmy%20repo/42");
    expect(parseTarget(uri)).toEqual(t);
  });

  test("rejects arbitrary URLs, JS schemes, traversal, credentials, bidi, control chars, and tokens", () => {
    const forbidden = [
      "",
      "  niwa://view/home",
      "https://example.com/entity/session/s-1",
      "http://127.0.0.1:8080/",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "niwa://entity/session/..",
      "niwa://entity/session/%2e%2e",
      "niwa://entity/session/s-1\\..\\secret",
      "niwa://owner:secret@entity/session/s-1",
      "niwa://entity/session/s-1?token=abc",
      "niwa://screen/sessions.new?authorization=Bearer%20xyz",
      "niwa://screen/sessions.new?q=javascript%3Aalert(1)",
      "niwa://screen/sessions.new?q=Bearer%20supersecret",
      "niwa://screen/sessions.new?q=niwa_tok_123456",
      "niwa://entity/session/s-\u202e1",
      "niwa://entity/session/s-\u001b[31m1",
      "niwa://entity/pr/repo-7/0",
      "niwa://entity/pr/repo-7/notanumber",
      "niwa://entity/app/my-app/bad!digest",
      `niwa://screen/test?q=${"a".repeat(2100)}`,
    ];

    for (const uri of forbidden) {
      expect(safeParseTarget(uri).ok).toBe(false);
      expect(() => parseTarget(uri)).toThrow(TargetError);
    }
  });
});

describe("text encoders & Unicode display width", () => {
  const sampleDoc: GlanceDoc = {
    view: "line",
    audience: "owner",
    scope: { kind: "project", root: "repo-7", rootName: "alpha", branch: "main" },
    asOf: 1_700_000_000_000,
    sections: [
      {
        id: "decisions",
        title: "Decisions",
        status: "fresh",
        observedAt: 1_700_000_000_000,
        total: 2,
        items: [
          {
            id: "req-1",
            subject: { kind: "request", id: "req-1" },
            decisionKey: "request:req-1",
            severity: "urgent",
            short: "Approve deploy #(evil) `id` $(whoami) %F{red}\u202e\x1b[31m",
            title: "Approve deploy",
            origin: "agent",
            measures: [
              { kind: "count", value: 2, label: "pending" },
              { kind: "time", at: 1_700_000_300_000, meaning: "due" },
            ],
            open: target.entity("request", "req-1"),
            commands: [],
          },
          {
            id: "pool-1",
            subject: { kind: "pool", id: "primary" },
            severity: "notice",
            short: "Pool 5/6",
            title: "Pool 5/6",
            origin: "system",
            measures: [{ kind: "capacity", used: 5, limit: 6, unit: "slots" }],
            open: target.screen("sessions.pools"),
            commands: [],
          },
        ],
      },
    ],
  };

  test("strips ANSI escapes, control chars, and bidi overrides while escaping tmux/zsh/starship/md", () => {
    const raw = "hello\x1b[31m #(cmd) #[fg=red] %~ $(id) `uname`\u202e\nworld";
    expect(escapeForTerminal(raw)).not.toContain("\x1b");
    expect(escapeForTerminal(raw)).not.toContain("\u202e");
    expect(escapeForTerminal(raw)).not.toContain("\n");

    const tmuxOut = escapeForTmux(raw);
    expect(tmuxOut).toContain("##(cmd)");
    expect(tmuxOut).toContain("##[fg=red]");

    const zshOut = escapeForZsh(raw);
    expect(zshOut).toContain("%%~");
    expect(zshOut).toContain("\\$(id)");
    expect(zshOut).toContain("\\`uname\\`");

    const starshipOut = escapeForStarship(raw);
    expect(starshipOut).toContain("\\$(id)");
    expect(starshipOut).toContain("\\`uname\\`");

    const mdOut = escapeForMarkdown("[click](https://evil.test)");
    expect(mdOut).toContain("\\[click\\]\\(https://evil.test\\)");
  });

  test("respects Unicode display width and drops secondary measures before truncating primary text", () => {
    const wide = "日本語テスト🚀status";
    expect(displayWidth(wide)).toBeGreaterThan([...wide].length);
    const clipped = truncateToWidth(wide, 10);
    expect(displayWidth(clipped)).toBeLessThanOrEqual(10);

    const wideSingle = formatGlance(sampleDoc, "plain", { width: 140 });
    expect(wideSingle).toContain("2 pending");

    // Narrow width drops secondary measures first while keeping primary text intact
    const narrowDoc: GlanceDoc = {
      ...sampleDoc,
      sections: [
        {
          ...sampleDoc.sections[0]!,
          items: [
            {
              ...sampleDoc.sections[0]!.items[1]!,
              short: "Pool 5/6",
              measures: [{ kind: "capacity", used: 5, limit: 6, unit: "slots" }],
            },
          ],
        },
      ],
    };
    const narrowOut = formatGlance(narrowDoc, "plain", { width: 12 });
    expect(narrowOut).toBe("Pool 5/6");
    expect(displayWidth(narrowOut)).toBeLessThanOrEqual(12);
  });

  test("distinguishes unavailable data from empty fresh state without relying on color", () => {
    const unavailableDoc: GlanceDoc = {
      view: "ops",
      audience: "owner",
      scope: { kind: "global" },
      asOf: 1_700_000_000_000,
      sections: [
        {
          id: "pools",
          title: "Pools",
          status: "unavailable",
          error: "provider timeout",
          total: null,
          items: [],
        },
      ],
    };
    const emptyFreshDoc: GlanceDoc = {
      view: "ops",
      audience: "owner",
      scope: { kind: "global" },
      asOf: 1_700_000_000_000,
      sections: [
        {
          id: "pools",
          title: "Pools",
          status: "fresh",
          observedAt: 1_700_000_000_000,
          total: 0,
          items: [],
        },
      ],
    };

    const unavailText = formatGlance(unavailableDoc, "plain");
    const emptyText = formatGlance(emptyFreshDoc, "plain");
    expect(unavailText).toContain("data unavailable");
    expect(unavailText).not.toContain("\x1b[");
    expect(emptyText).toContain("no events");
    expect(emptyText).not.toContain("data unavailable");
  });

  test("escapes untrusted text across tmux, zsh, starship, and markdown formats", () => {
    const tmux = formatGlance(sampleDoc, "tmux");
    expect(tmux).toContain("##(evil)");
    expect(tmux).not.toContain("\u202e");
    expect(tmux).not.toContain("\x1b");

    const zsh = formatGlance(sampleDoc, "zsh");
    expect(zsh).toContain("%%F");
    expect(zsh).toContain("\\$(whoami)");
    expect(zsh).toContain("\\`id\\`");

    const md = formatGlance(sampleDoc, "md");
    expect(md).toContain("niwa://entity/request/req-1");
  });

  test("exports bounded, forecast, and compact Unicode/ASCII progress bars within width bounds", () => {
    expect(boundedAsciiBar(4, 6, 6)).toBe("[####--]");
    expect(boundedAsciiBar(0, 0, 4)).toBe("[----]");
    expect(boundedAsciiBar(9, 6, 6)).toBe("[######]");
    expect(boundedAsciiBar(1, 2, -3)).toMatch(/^\[[#-]+\]$/);
    expect(displayWidth(boundedAsciiBar(1, 2, -3))).toBeLessThanOrEqual(42);
    expect(displayWidth(boundedAsciiBar(1, 2, Number.NaN))).toBeLessThanOrEqual(42);
    expect(displayWidth(boundedAsciiBar(Number.NaN, Number.NaN, 4))).toBe(6);

    expect(forecastPrefillBar(12, 14, false, 10)).toBe("[=========-]");
    expect(forecastPrefillBar(14, 14, false, 10)).toBe("[=========-]");
    expect(forecastPrefillBar(14, 14, true, 10)).toBe("[##########]");
    expect(displayWidth(forecastPrefillBar(1, 2, false, -3))).toBeLessThanOrEqual(42);
    expect(displayWidth(forecastPrefillBar(Number.NaN, Number.NaN, false, 4))).toBe(6);

    const unicodeBar = compactProgressBar(4, 6);
    expect(unicodeBar).toBe("[████░░]");
    expect(displayWidth(unicodeBar)).toBe(8);

    const asciiBar = compactProgressBar(4, 6, { ascii: true });
    expect(asciiBar).toBe("[####--]");
    expect(displayWidth(asciiBar)).toBe(8);

    expect(compactProgressBar(0, 0, { ascii: true, width: 3 })).toBe("[---]");
    expect(displayWidth(compactProgressBar(2, 3, { width: 999 }))).toBeLessThanOrEqual(42);
    expect(compactProgressBar(Number.NaN, Number.POSITIVE_INFINITY, { width: 0 })).toBe("[░]");
    expect(compactProgressBar(1, 2, { ascii: true })).not.toContain("\n");

    expect(DEFAULT_PLACEMENTS["agy.statusline"]).toBe("progress");
  });

  test("renders 7-level Braille tool bars with 85% unfinished cap, cycle separator, done snap, and ASCII fallback", () => {
    expect(brailleToolBar(0)).toBe("⣀⣀⣀⣀⣀⣀");
    expect(brailleToolBar(1)).toBe("⣄⣀⣀⣀⣀⣀");
    expect(brailleToolBar(2)).toBe("⣤⣀⣀⣀⣀⣀");
    expect(brailleToolBar(6)).toBe("⣿⣀⣀⣀⣀⣀");
    expect(brailleToolBar(41)).toBe("⣿⣿⣿⣿⣿⣿");
    expect(brailleToolBar(42)).toBe("⢸⣀⣀⣀⣀⣀⣀");
    expect(brailleToolBar(5, { completedCycles: 2 })).toBe("⢸⣷⣀⣀⣀⣀⣀");

    const capped = brailleToolBar(100, { estimate: 100 });
    expect(capped).toBe("⣿⣿⣿⣿⣿⣀");
    expect(capped).not.toBe("⣿⣿⣿⣿⣿⣿");
    expect(brailleToolBar(10, { estimate: 100, done: true })).toBe("⣿⣿⣿⣿⣿⣿");

    expect(brailleToolBar(0, { ascii: true })).toBe("------");
    expect(brailleToolBar(1, { ascii: true })).toBe("=-----");
    expect(brailleToolBar(6, { ascii: true })).toBe("#-----");
    expect(brailleToolBar(7, { ascii: true, completedCycles: 1 })).toBe("=#-----");
    expect(brailleToolBar(100, { estimate: 100, ascii: true })).toBe("#####-");
    expect(brailleToolBar(10, { estimate: 100, done: true, ascii: true })).toBe("######");
    expect(brailleToolBar(1, { ascii: true })).not.toMatch(/[⣀⣄⣤⣦⣶⣷⣿⢸]/);

    expect(displayWidth(brailleToolBar(99, { width: 999 }))).toBeLessThanOrEqual(40);
    expect(displayWidth(brailleToolBar(0, { width: 0 }))).toBe(1);
    expect(displayWidth(brailleToolBar(Number.NaN, { width: 8 }))).toBe(8);

    // Waterline style: rises across 3 Braille base rows (⣀ -> ⣤ -> ⣶) without cycle separator.
    expect(brailleToolBar(0, { width: 4, style: "waterline" })).toBe("⣀⣀⣀⣀");
    expect(brailleToolBar(18, { width: 4, style: "waterline" })).toBe("⣤⣄⣀⣀");
    expect(brailleToolBar(85, { width: 4, style: "waterline" })).toBe("⣶⣦⣤⣤");
    expect(brailleToolBar(198, { width: 4, style: "waterline" })).toBe("⣷⣶⣶⣶");
    expect(brailleToolBar(510, { width: 4, style: "waterline" })).toBe("⣿⣿⣷⣶");
    expect(brailleToolBar(580, { width: 4, style: "waterline" })).toBe("⣿⣿⣿⣷");
    expect(brailleToolBar(700, { width: 4, style: "waterline" })).not.toContain("⢸");
    expect(brailleToolBar(700, { width: 4, style: "waterline" })).not.toBe("⣿⣿⣿⣿");
    expect(brailleToolBar(10, { width: 4, style: "waterline", done: true })).toBe("⣿⣿⣿⣿");
    expect(brailleToolBar(510, { width: 4, style: "waterline", ascii: true })).not.toMatch(/[⣀⣄⣤⣦⣶⣷⣿⢸]/);
  });

  test("renders largest-remainder phase-segmented bars with SGR colors and ASCII fallback", () => {
    expect(phaseSegmentedBar([4, 2, 1, 1, 2], 10)).toBe("━━━━┄┄╍╳──");
    expect(phaseSegmentedBar([1, 1, 1, 1, 1], 10)).toBe("━━┄┄╍╍╳╳──");
    const workingOnly = phaseSegmentedBar([0, 5, 0, 0, 0], 10);
    expect(workingOnly).toBe("┄".repeat(10));
    expect(workingOnly).not.toContain("━");
    expect(phaseSegmentedBar([0, 5, 0, 0, 0], 10, { ascii: true })).toBe(".".repeat(10));
    expect(phaseSegmentedBar([0, 0, 0, 0, 0], 5)).toBe("─────");
    expect(phaseSegmentedBar([4, 2, 1, 1, 2], 10, { ascii: true })).toBe("####..!x--");
    expect(phaseSegmentedBar([1, 1, 1, 0, 0], 10, { ascii: true })).toBe("####...!!!");
    expect(
      phaseSegmentedBar({ completed: 2, working: 1, paused: 1, failed: 1, queued: 1 }, 6, { ascii: true }),
    ).toBe("##.!x-");
    expect(phaseSegmentedBar([0, 0, 0, 0, 0], 5, { ascii: true })).toBe("-----");

    const colored = phaseSegmentedBar([2, 2, 1, 1, 1], 10, { color: true });
    expect(colored).toContain("\x1b[32m");
    expect(colored).toContain("\x1b[34m");
    expect(colored).toContain("\x1b[33m");
    expect(colored).toContain("\x1b[31m");
    expect(colored.endsWith("\x1b[0m")).toBe(true);
    expect(colored).not.toContain("\x1b]");
    expect(colored.replace(/\x1b\[[0-9;]*m/g, "")).toBe("━━━┄┄┄╍╍╳─");
    expect(phaseSegmentedBar([1, 1], 6, { ascii: true, color: true })).not.toContain("━");
    expect(displayWidth(phaseSegmentedBar([1, 2, 3], 999))).toBeLessThanOrEqual(40);
    expect(displayWidth(phaseSegmentedBar([1, 2, 3], 0, { ascii: true }))).toBe(1);
    expect(phaseSegmentedBar([Number.NaN, 1], 4, { ascii: true })).toMatch(/^[#.!x-]{4}$/);
  });
});
