import { describe, expect, test } from "bun:test";

import { compileMatcher, matcherDiagnostic } from "../src/index.ts";

describe("compileMatcher & matcherDiagnostic", () => {
  test("matches everything for undefined, empty string, '*', and { all: true }", () => {
    for (const spec of [undefined, "", "*", { all: true as const }]) {
      const m = compileMatcher(spec);
      expect(m.kind).toBe("all");
      expect(matcherDiagnostic(spec)).toBeUndefined();
      expect(m.matches({ any: 1 })).toBe(true);
      expect(m.matches(null, "k")).toBe(true);
    }
  });

  test("supports exact literals and pipe-separated literal sets", () => {
    const single = compileMatcher("alpha");
    expect(single.kind).toBe("exact");
    expect(single.matches({}, "alpha")).toBe(true);
    expect(single.matches({}, "beta")).toBe(false);

    const pipe = compileMatcher("alpha|beta|gamma");
    expect(pipe.kind).toBe("exact");
    expect(pipe.matches({}, "beta")).toBe(true);
    expect(pipe.matches({}, "delta")).toBe(false);

    const explicit = compileMatcher({ exact: ["a|b", "c"] });
    expect(explicit.matches({}, "a|b")).toBe(true);
    expect(explicit.matches({}, "a")).toBe(false);
  });

  test("supports prefix matchers via 'ns.*' and { prefix }", () => {
    const star = compileMatcher("net.*");
    expect(star.kind).toBe("prefix");
    expect(star.matches({}, "net.open")).toBe(true);
    expect(star.matches({}, "net.tls.handshake")).toBe(true);
    expect(star.matches({}, "network.open")).toBe(false);

    const obj = compileMatcher({ prefix: "io:" });
    expect(obj.kind).toBe("prefix");
    expect(obj.matches({}, "io:read")).toBe(true);
    expect(obj.matches({}, "fs:read")).toBe(false);

    // Regex strings ending with `.*` must compile as regex, not literal prefix.
    const regexStar = compileMatcher("^job-.*");
    expect(regexStar.kind).toBe("regex");
    expect(regexStar.matches({}, "job-42")).toBe(true);
    expect(regexStar.matches({}, "x-job-42")).toBe(false);
  });

  test("delegates { path } matchers to core holds() dotted-path equality", () => {
    const m = compileMatcher({ path: { "meta.tier": "high", active: true } });
    expect(m.kind).toBe("path");
    expect(m.matches({ meta: { tier: "high", extra: 1 }, active: true })).toBe(true);
    expect(m.matches({ meta: { tier: "low" }, active: true })).toBe(false);
    expect(m.matches({ meta: { tier: "high" }, active: false })).toBe(false);
  });

  test("supports regex matchers and surfaces load-time diagnostics with safe false fallback", () => {
    const rx = compileMatcher({ regex: "^job-[0-9]+$", flags: "i" });
    expect(rx.kind).toBe("regex");
    expect(rx.diagnostic).toBeUndefined();
    expect(rx.matches({}, "JOB-42")).toBe(true);
    expect(rx.matches({}, "task-42")).toBe(false);

    const stateful = compileMatcher(/foo/g);
    expect(stateful.matches({}, "foo")).toBe(true);
    expect(stateful.matches({}, "foo")).toBe(true);

    const brokenSpec = { regex: "[unterminated" };
    const diag = matcherDiagnostic(brokenSpec);
    expect(diag).toMatch(/invalid regex/i);
    const broken = compileMatcher(brokenSpec);
    expect(broken.kind).toBe("invalid");
    expect(broken.matches({}, "anything")).toBe(false);
  });

  test("evaluates alias lists to a single boolean (matches once across multiple aliases)", () => {
    const m = compileMatcher("shell|bash");
    expect(m.matches({}, ["sh", "bash", "shell"])).toBe(true);
    expect(m.matches({}, ["sh", "zsh"])).toBe(false);
  });
});
