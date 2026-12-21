// Import-graph isolation guards and end-to-end tests for the zero-Zod CLI fast paths in
// `packages/niwa/bin/niwa.ts`: `status`, `stop`, `insert report`, and direct `--json <action>`.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { renderStatus, renderStatusAgent } from "@niwa-labs/cli";
import { livingHolderPid, socketPathLite } from "@niwa-labs/client/lite";
import { TOKEN_ENV, action, grant, principalOf } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import { plugin } from "@niwa-labs/plugin";
import { insertPlugin } from "@niwa-labs/sessions";
import { tempHome } from "@niwa-labs/testing";

const BIN_PATH = fileURLToPath(new URL("../bin/niwa.ts", import.meta.url));
const transpiler = new Bun.Transpiler({ loader: "ts" });

interface Edge {
  readonly kind: string;
  readonly from: string;
  readonly specifier: string;
}

/** Walk every static `import-statement` reachable from `entry` through workspace files. */
function staticReachable(entry: string): { files: Set<string>; edges: Edge[] } {
  const files = new Set<string>();
  const edges: Edge[] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    const source = readFileSync(file, "utf8").replace(/^#![^\n]*\n/, "");
    for (const { kind, path } of transpiler.scanImports(source)) {
      edges.push({ kind, from: file, specifier: path });
      if (kind !== "import-statement" || path.startsWith("node:") || path.startsWith("bun:")) continue;
      const resolved = Bun.resolveSync(path, dirname(file));
      if (!resolved.includes("/node_modules/")) queue.push(resolved);
    }
  }
  return { files, edges };
}

/** Run `bin/niwa.ts` with a runtime Bun.plugin preload that logs every loaded file path. */
async function runWithImportTrace(
  args: string[],
  opts?: { stdin?: string; env?: Record<string, string | undefined>; cwd?: string },
): Promise<{ code: number; out: string; err: string; loaded: string[] }> {
  const traceDir = mkdtempSync(join(tmpdir(), "niwa-cli-trace-"));
  const preloadFile = join(traceDir, "preload.ts");
  const logFile = join(traceDir, "loaded.txt");
  writeFileSync(
    preloadFile,
    [
      `import { writeFileSync } from "node:fs";`,
      `const logFile = process.env.NIWA_IMPORT_TRACE_FILE!;`,
      `const resolved: string[] = [];`,
      `Bun.plugin({`,
      `  name: "niwa-import-trace",`,
      `  setup(build) {`,
      `    build.onResolve({ filter: /.*/ }, (args) => {`,
      `      resolved.push(args.path);`,
      `      return null;`,
      `    });`,
      `  },`,
      `});`,
      `process.on("exit", () => {`,
      `  const cached = Object.keys(require.cache);`,
      `  writeFileSync(logFile, [...new Set([...cached, ...resolved])].join("\\n") + "\\n");`,
      `});`,
      "",
    ].join("\n"),
  );
  try {
    const child = Bun.spawn([process.execPath, "--preload", preloadFile, BIN_PATH, ...args], {
      cwd: opts?.cwd ?? process.cwd(),
      stdin: opts?.stdin === undefined ? "ignore" : new TextEncoder().encode(opts.stdin),
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        [TOKEN_ENV]: "",
        ...opts?.env,
        NIWA_IMPORT_TRACE_FILE: logFile,
      },
    });
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    let loaded: string[] = [];
    try {
      loaded = readFileSync(logFile, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    } catch {
      loaded = [];
    }
    return { code, out, err, loaded };
  } finally {
    rmSync(traceDir, { recursive: true, force: true });
  }
}

function assertNoHeavyModulesLoaded(loaded: readonly string[]): void {
  expect(loaded.some((path) => path.endsWith("/packages/client/src/lite.ts"))).toBe(true);
  const forbidden = loaded.filter(
    (path) =>
      path === "zod" ||
      path.includes("/node_modules/zod") ||
      path.includes("/packages/host/") ||
      path.includes("/packages/web/") ||
      path.includes("/packages/mcp/") ||
      path.includes("/packages/cli/") ||
      path.includes("/packages/cockpit/") ||
      path.includes("/packages/tui/") ||
      (path.includes("/packages/surface/") &&
        !path.endsWith("/packages/surface/src/encoders.ts") &&
        !path.endsWith("/packages/surface/src/brand.ts") &&
        !path.endsWith("/packages/surface/src/kimi-cpm.ts")) ||
      path.includes("/packages/harness") ||
      path.includes("/packages/core/") ||
      path.includes("/packages/niwa/src/serve.ts") ||
      path.includes("/packages/niwa/src/web.ts") ||
      path.includes("/packages/niwa/src/mcp.ts") ||
      path.includes("/packages/niwa/src/skills.ts") ||
      path.endsWith("/packages/client/src/index.ts") ||
      path.endsWith("/packages/client/src/client.ts") ||
      path.endsWith("/packages/client/src/wire.ts"),
  );
  expect(forbidden).toEqual([]);
}

async function startMockHost(
  onMessage: (msg: Record<string, unknown>, socket: Socket) => void,
): Promise<{ home: string; received: Array<Record<string, unknown>>; close: () => Promise<void> }> {
  const home = mkdtempSync(join(tmpdir(), "niwa-cli-mock-"));
  const received: Array<Record<string, unknown>> = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.length === 0) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        received.push(msg);
        onMessage(msg, socket);
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPathLite(home), () => resolve());
  });
  return {
    home,
    received,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
    },
  };
}

describe("bin/niwa.ts static import-graph guard", () => {
  const { files, edges } = staticReachable(BIN_PATH);

  test("top-level static imports of bin/niwa.ts are strictly node:* and @niwa-labs/client/lite", () => {
    const topLevelStatic = edges
      .filter((edge) => edge.from === BIN_PATH && edge.kind === "import-statement")
      .map((edge) => edge.specifier)
      .sort();
    expect(topLevelStatic).toEqual(["@niwa-labs/client/lite", "node:os"]);
  });

  test("static import graph reaches zero zod, host, web, mcp, cli, core, or harness modules", () => {
    const staticSpecifiers = edges
      .filter((edge) => edge.kind === "import-statement")
      .map((edge) => edge.specifier);
    for (const bad of [
      "zod",
      "@niwa-labs/core",
      "@niwa-labs/host",
      "@niwa-labs/web",
      "@niwa-labs/mcp",
      "@niwa-labs/cli",
      "@niwa-labs/client",
      "../src/serve.ts",
      "../src/web.ts",
      "../src/mcp.ts",
      "../src/skills.ts",
    ]) {
      expect(staticSpecifiers).not.toContain(bad);
    }
    expect(staticSpecifiers.filter((s) => s.includes("harness"))).toEqual([]);
    expect([...files].filter((f) => f.includes("/packages/core/") || f.includes("/packages/host/"))).toEqual([]);
  });
});

describe("bin/niwa.ts runtime import-graph guard and fast paths", () => {
  test("fast paths load zero zod, host, web, mcp, cli, core, or harness-* modules at runtime", async () => {
    const home = await tempHome();
    const workDir = join(home.path, "work");
    mkdirSync(workDir, { recursive: true });
    const host = createNiwa({ home: home.path });
    host.use(
      insertPlugin(),
      plugin("fast", (api) => {
        api.action(
          action("fast.ping", {
            description: "Ping fast action.",
            input: z.object({ note: z.string().optional() }),
            output: z.object({ pong: z.boolean(), note: z.string().optional() }),
            recovery: "repeat",
            effect: "read",
            run: (input) => ({ pong: true, ...(input.note === undefined ? {} : { note: input.note }) }),
          }),
        );
        api.action(
          action("fast.dir", {
            description: "Echo working directory.",
            input: z.object({ directory: z.string().optional(), cwd: z.string().optional() }),
            output: z.object({ directory: z.string().optional(), cwd: z.string().optional() }),
            recovery: "repeat",
            effect: "write",
            run: (input) => input,
          }),
        );
      }),
    );
    await host.serve();
    try {
      // 1. `niwa --json status`
      const jsonStatus = await runWithImportTrace(["--home", home.path, "--json", "status"]);
      expect(jsonStatus.code, jsonStatus.err).toBe(0);
      expect(JSON.parse(jsonStatus.out)).toMatchObject({ home: home.path });
      assertNoHeavyModulesLoaded(jsonStatus.loaded);

      // 2. `niwa status`: piped auto-detects compact agent output; `--human` renders rich human text (both zero-Zod!).
      const agentStatus = await runWithImportTrace(["--home", home.path, "status"]);
      expect(agentStatus.code, agentStatus.err).toBe(0);
      expect(agentStatus.out).toMatch(/^status=up pid=\d+ seq=\d+.*plugins=2/);
      assertNoHeavyModulesLoaded(agentStatus.loaded);

      const humanStatus = await runWithImportTrace(["--home", home.path, "status", "--human"]);
      expect(humanStatus.code, humanStatus.err).toBe(0);
      expect(humanStatus.out).toMatch(/^up {2}pid \d+ {2}.*journal seq \d+/);
      expect(humanStatus.out).toContain("2 plugins");
      assertNoHeavyModulesLoaded(humanStatus.loaded);

      const fullStatus = await runWithImportTrace(["--home", home.path, "status", "--detail", "full"]);
      expect(fullStatus.code, fullStatus.err).toBe(0);
      expect(fullStatus.out).toContain("plugin=fast");
      assertNoHeavyModulesLoaded(fullStatus.loaded);

      const badModeCombo = await runWithImportTrace(["--home", home.path, "status", "--agent", "--human"]);
      expect(badModeCombo.code).toBe(2);
      assertNoHeavyModulesLoaded(badModeCombo.loaded);

      // 3. `niwa --json <action>` (no flags)
      const directNoArgs = await runWithImportTrace(["--home", home.path, "--json", "fast.ping"]);
      expect(directNoArgs.code, directNoArgs.err).toBe(0);
      expect(JSON.parse(directNoArgs.out)).toEqual({ pong: true });
      assertNoHeavyModulesLoaded(directNoArgs.loaded);

      // 4. `niwa --json <action> --json '{...}'`
      const directInline = await runWithImportTrace([
        "--home",
        home.path,
        "--json",
        "fast.ping",
        "--json",
        '{"note":"inline"}',
      ]);
      expect(directInline.code, directInline.err).toBe(0);
      expect(JSON.parse(directInline.out)).toEqual({ pong: true, note: "inline" });
      assertNoHeavyModulesLoaded(directInline.loaded);

      // 5. `niwa --json <action> --json -` (stdin)
      const directStdin = await runWithImportTrace(
        ["--home", home.path, "--json", "fast.ping", "--json", "-"],
        { stdin: '{"note":"from-stdin"}' },
      );
      expect(directStdin.code, directStdin.err).toBe(0);
      expect(JSON.parse(directStdin.out)).toEqual({ pong: true, note: "from-stdin" });
      assertNoHeavyModulesLoaded(directStdin.loaded);

      // 6. `niwa --json <write-action>` still auto-fills directory and cwd without loading zod
      const directDir = await runWithImportTrace(["--home", home.path, "--json", "fast.dir"], { cwd: workDir });
      expect(directDir.code, directDir.err).toBe(0);
      const parsedDir = JSON.parse(directDir.out) as { directory?: string; cwd?: string };
      expect(parsedDir.directory).toBeTruthy();
      expect(parsedDir.cwd).toBeTruthy();
      assertNoHeavyModulesLoaded(directDir.loaded);

      // 7. `niwa insert report` (reads stdin JSON, connects without token even if NIWA_ID is set)
      const secret = host.issueToken(principalOf("session", "s-denied"), { grant: grant(["access.mine"]) });
      const inserted = await runWithImportTrace(["--home", home.path, "insert", "report"], {
        stdin: JSON.stringify({ kind: "compacted", session: { harness: "pi", native: "s1" }, summary: "ok" }),
        env: { [TOKEN_ENV]: secret },
      });
      expect(inserted.code, inserted.err).toBe(0);
      expect(inserted.out).toBe("");
      assertNoHeavyModulesLoaded(inserted.loaded);

      // 8. `--help` on `--json <action>` still renders help (does not dispatch action)
      const helpRun = await runWithImportTrace(["--home", home.path, "--json", "fast.ping", "--help"]);
      expect(helpRun.code, helpRun.err).toBe(0);
      expect(helpRun.out).toContain("usage: niwa fast.ping [options]");

      // 9. Bad JSON on `--json <action> --json '{bad'` exits 1 with exact error formatting
      const badJson = await runWithImportTrace(["--home", home.path, "--json", "fast.ping", "--json", "{bad"]);
      expect(badJson.code).toBe(1);
      expect(badJson.err).toContain("not valid JSON");
      assertNoHeavyModulesLoaded(badJson.loaded);

      // 10. Unknown action on `--json <action>` exits 1 with helpful error + suggestion
      const typo = await runWithImportTrace(["--home", home.path, "--json", "fast.png"]);
      expect(typo.code).toBe(1);
      expect(typo.err).toContain('there is no action "fast.png"');
      expect(typo.err).toContain('Did you mean "fast.ping"?');

      // 11. Refused action preserves host error code and message without loading zod
      const refused = await runWithImportTrace(["--home", home.path, "--json", "fast.ping"], {
        env: { [TOKEN_ENV]: secret },
      });
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("not in the grant");
      expect(refused.err).toContain("(Denied)");
      assertNoHeavyModulesLoaded(refused.loaded);
    } finally {
      await host.close();
      await home.cleanup();
    }
  }, 40_000);

  test("status, stop, and insert report send zero describe frames; status pagination matches renderStatus", async () => {
    const server = await startMockHost((msg, socket) => {
      const id = msg["id"] as number;
      if (msg["op"] === "hello") {
        socket.write(`${JSON.stringify({ id, ok: true, value: { client: { kind: "client", id: msg["client"] } } })}\n`);
        return;
      }
      if (msg["op"] === "call") {
        const action = msg["action"] as string;
        const input = (msg["input"] ?? {}) as Record<string, unknown>;
        if (action === "niwa.host.status") {
          if (input["cursor"] === "page2") {
            socket.write(
              `${JSON.stringify({
                id,
                ok: true,
                value: {
                  pid: 9999,
                  home: "/tmp/mock",
                  seq: 42,
                  plugins: [{ name: "beta", version: "2", summary: { open: 3 } }],
                },
              })}\n`,
            );
          } else {
            socket.write(
              `${JSON.stringify({
                id,
                ok: true,
                value: {
                  pid: 9999,
                  home: "/tmp/mock",
                  seq: 42,
                  plugins: [{ name: "alpha", summary: { runs: 1 } }],
                  ...(input["limit"] === 100 ? { nextCursor: "page2", hasMore: true } : {}),
                },
              })}\n`,
            );
          }
          return;
        }
        if (action === "niwa.host.stop") {
          socket.write(`${JSON.stringify({ id, ok: true, value: { stopping: true } })}\n`);
          return;
        }
        if (action === "insert.report") {
          socket.write(`${JSON.stringify({ id, ok: true, value: { ok: true } })}\n`);
          return;
        }
      }
      socket.write(`${JSON.stringify({ id, ok: false, error: "unexpected op", code: "Unexpected" })}\n`);
    });

    try {
      // `status` paginates and matches `@niwa-labs/cli` `renderStatusAgent` (piped) & `renderStatus` (`--human`) with ZERO `describe`.
      const expectedView = {
        pid: 9999,
        home: "/tmp/mock",
        seq: 42,
        plugins: [
          { name: "alpha", summary: { runs: 1 } },
          { name: "beta", version: "2", summary: { open: 3 } },
        ],
      };
      const statusAgentRes = await runWithImportTrace(["--home", server.home, "status"]);
      expect(statusAgentRes.code, statusAgentRes.err).toBe(0);
      expect(statusAgentRes.out.trimEnd()).toBe(renderStatusAgent(expectedView));
      assertNoHeavyModulesLoaded(statusAgentRes.loaded);

      const statusHumanRes = await runWithImportTrace(["--home", server.home, "status", "--human"]);
      expect(statusHumanRes.code, statusHumanRes.err).toBe(0);
      expect(statusHumanRes.out.trimEnd()).toBe(renderStatus(expectedView));
      assertNoHeavyModulesLoaded(statusHumanRes.loaded);

      // `--json status` sends ZERO `describe`.
      const jsonStatus = await runWithImportTrace(["--home", server.home, "--json", "status"]);
      expect(jsonStatus.code, jsonStatus.err).toBe(0);
      expect(JSON.parse(jsonStatus.out)).toMatchObject({ pid: 9999, seq: 42 });

      // `stop` and `--json stop` send ZERO `describe` and load zero heavy modules.
      const stopText = await runWithImportTrace(["--home", server.home, "stop"]);
      expect(stopText.code, stopText.err).toBe(0);
      expect(stopText.out.trim()).toBe("stopped");
      assertNoHeavyModulesLoaded(stopText.loaded);

      const stopJson = await runWithImportTrace(["--home", server.home, "--json", "stop"]);
      expect(stopJson.code, stopJson.err).toBe(0);
      expect(JSON.parse(stopJson.out)).toEqual({ stopping: true });
      assertNoHeavyModulesLoaded(stopJson.loaded);

      const stopJsonInline = await runWithImportTrace(["--home", server.home, "--json", "stop", "--json", "{}"]);
      expect(stopJsonInline.code, stopJsonInline.err).toBe(0);
      expect(JSON.parse(stopJsonInline.out)).toEqual({ stopping: true });
      assertNoHeavyModulesLoaded(stopJsonInline.loaded);

      const stopActionInline = await runWithImportTrace([
        "--home",
        server.home,
        "--json",
        "niwa.host.stop",
        "--json",
        "{}",
      ]);
      expect(stopActionInline.code, stopActionInline.err).toBe(0);
      expect(JSON.parse(stopActionInline.out)).toEqual({ stopping: true });
      assertNoHeavyModulesLoaded(stopActionInline.loaded);

      // `insert report` sends ZERO `describe` and sends no token.
      const insertRes = await runWithImportTrace(["--home", server.home, "insert", "report"], {
        stdin: '{"kind":"compacted"}',
      });
      expect(insertRes.code, insertRes.err).toBe(0);
      assertNoHeavyModulesLoaded(insertRes.loaded);

      expect(server.received.filter((m) => m["op"] === "describe")).toEqual([]);
    } finally {
      await server.close();
    }
  }, 30_000);

  test("statusline, glance, hook, and open execute on the zero-Zod fast path with graceful offline handling", async () => {
    const sampleGlance = {
      view: "repo",
      audience: "publicLine",
      scope: { kind: "project", root: "r-1", rootName: "demo", branch: "main" },
      asOf: 1_700_000_000_000,
      sections: [
        {
          id: "decisions",
          title: "Decisions",
          status: "fresh",
          total: 1,
          items: [
            {
              id: "req-1",
              subject: { kind: "request", id: "req-1" },
              decisionKey: "request:req-1",
              severity: "urgent",
              short: "Approve #(x) $(y)",
              title: "Approve release",
              origin: "system",
              measures: [{ kind: "count", value: 1 }],
              open: { type: "entity", ref: { kind: "request", id: "req-1" } },
              commands: [],
            },
          ],
        },
      ],
    };

    const server = await startMockHost((msg, socket) => {
      const id = msg["id"] as number;
      if (msg["op"] === "hello") {
        socket.write(`${JSON.stringify({ id, ok: true, value: { client: { kind: "client", id: msg["client"] } } })}\n`);
        return;
      }
      if (msg["op"] === "call") {
        const action = msg["action"] as string;
        const input = (msg["input"] ?? {}) as Record<string, unknown>;
        if (action === "surface.read") {
          if (input["placement"] === "hook.promptSubmit") {
            socket.write(`${JSON.stringify({ id, ok: true, value: { state: "unavailable", reason: "disabled" } })}\n`);
            return;
          }
          socket.write(
            `${JSON.stringify({
              id,
              ok: true,
              value: { state: "ok", value: sampleGlance, stamp: { epoch: "e1", policy: "p1", rev: "r1" } },
            })}\n`,
          );
          return;
        }
        if (action === "surface.explain") {
          socket.write(
            `${JSON.stringify({
              id,
              ok: true,
              value: {
                view: "repo",
                audience: "owner",
                scope: sampleGlance.scope,
                asOf: sampleGlance.asOf,
                quiet: false,
                sections: [{ id: "decisions", status: "fresh", slices: ["requests.open"], visibleTotal: 1, displayed: 1 }],
                rulesApplied: ["default"],
                cache: { hit: true, bytes: 256, variants: 1 },
              },
            })}\n`,
          );
          return;
        }
        if (action === "surface.resolve") {
          const target = String(input["target"] ?? "niwa://view/repo");
          socket.write(
            `${JSON.stringify({
              id,
              ok: true,
              value: {
                found: true,
                canonical: target,
                target: { type: "view", id: "repo" },
                webUrl: `http://127.0.0.1:4321/?target=${encodeURIComponent(target)}`,
              },
            })}\n`,
          );
          return;
        }
      }
      socket.write(`${JSON.stringify({ id, ok: false, error: "unexpected", code: "Unexpected" })}\n`);
    });

    const offlineHome = mkdtempSync(join(tmpdir(), "niwa-cli-offline-"));
    try {
      // 1. `niwa glance` across formats + `--explain` (zero Zod, zero describe).
      const glancePlain = await runWithImportTrace(["--home", server.home, "glance", "repo", "--here", "-f", "plain"]);
      expect(glancePlain.code, glancePlain.err).toBe(0);
      expect(glancePlain.out).toContain("Approve release");
      assertNoHeavyModulesLoaded(glancePlain.loaded);

      const glanceJson = await runWithImportTrace(["--home", server.home, "glance", "repo", "-f", "json"]);
      expect(glanceJson.code, glanceJson.err).toBe(0);
      expect(JSON.parse(glanceJson.out)).toMatchObject({ view: "repo" });
      assertNoHeavyModulesLoaded(glanceJson.loaded);

      const glanceTmux = await runWithImportTrace(["--home", server.home, "glance", "repo", "-f", "tmux"]);
      expect(glanceTmux.code, glanceTmux.err).toBe(0);
      expect(glanceTmux.out).toContain("##(x)");
      assertNoHeavyModulesLoaded(glanceTmux.loaded);

      const glanceZsh = await runWithImportTrace(["--home", server.home, "glance", "repo", "-f", "zsh"]);
      expect(glanceZsh.code, glanceZsh.err).toBe(0);
      expect(glanceZsh.out).toContain("\\$(y)");
      assertNoHeavyModulesLoaded(glanceZsh.loaded);

      const glanceExplain = await runWithImportTrace(["--home", server.home, "glance", "repo", "--explain"]);
      expect(glanceExplain.code, glanceExplain.err).toBe(0);
      expect(glanceExplain.out).toContain("view: repo");
      expect(glanceExplain.out).toContain("visibleTotal=1");
      assertNoHeavyModulesLoaded(glanceExplain.loaded);

      // 2. `niwa statusline claude|tmux|zsh|starship` online + offline + `--wrap` (zero Zod!).
      const claudeLine = await runWithImportTrace(["--home", server.home, "statusline", "claude"], {
        stdin: JSON.stringify({ worktree: { path: "/tmp/wt" }, context_window: { used_percentage: 55 } }),
      });
      expect(claudeLine.code, claudeLine.err).toBe(0);
      expect(claudeLine.out).toContain("Approve");
      expect(claudeLine.out).toContain("ctx 55%");
      assertNoHeavyModulesLoaded(claudeLine.loaded);

      const tmuxLine = await runWithImportTrace(["--home", server.home, "statusline", "tmux"]);
      expect(tmuxLine.code, tmuxLine.err).toBe(0);
      expect(tmuxLine.out).toContain("##(x)");
      assertNoHeavyModulesLoaded(tmuxLine.loaded);

      // Existing formats keep working when a token is supplied via env and owner.token is malformed.
      writeFileSync(join(server.home, "owner.token"), "bad token value");
      const envWithToken = { [TOKEN_ENV]: "Tok12345" };
      const claudeWithEnv = await runWithImportTrace(["--home", server.home, "statusline", "claude"], {
        stdin: JSON.stringify({ worktree: { path: "/tmp/wt" }, context_window: { used_percentage: 55 } }),
        env: envWithToken,
      });
      expect(claudeWithEnv.code, claudeWithEnv.err).toBe(0);
      expect(claudeWithEnv.out).toContain("Approve");
      assertNoHeavyModulesLoaded(claudeWithEnv.loaded);

      const tmuxWithEnv = await runWithImportTrace(["--home", server.home, "statusline", "tmux"], {
        env: envWithToken,
      });
      expect(tmuxWithEnv.code, tmuxWithEnv.err).toBe(0);
      expect(tmuxWithEnv.out).toContain("##(x)");
      assertNoHeavyModulesLoaded(tmuxWithEnv.loaded);

      const zshWithEnv = await runWithImportTrace(["--home", server.home, "statusline", "zsh"], {
        env: envWithToken,
      });
      expect(zshWithEnv.code, zshWithEnv.err).toBe(0);
      expect(zshWithEnv.out).toContain("\\$(y)");
      assertNoHeavyModulesLoaded(zshWithEnv.loaded);

      const starshipWithEnv = await runWithImportTrace(["--home", server.home, "statusline", "starship"], {
        env: envWithToken,
      });
      expect(starshipWithEnv.code, starshipWithEnv.err).toBe(0);
      expect(starshipWithEnv.out).toContain("Approve");
      assertNoHeavyModulesLoaded(starshipWithEnv.loaded);
      rmSync(join(server.home, "owner.token"), { force: true });

      // Offline statusline exits 0 cleanly with empty output, or wrapped command output when --wrap is used.
      const offlineLine = await runWithImportTrace(["--home", offlineHome, "statusline", "claude"], {
        stdin: JSON.stringify({ cwd: "/tmp/demo" }),
      });
      expect(offlineLine.code).toBe(0);
      expect(offlineLine.out).toBe("");
      assertNoHeavyModulesLoaded(offlineLine.loaded);

      const wrappedOffline = await runWithImportTrace([
        "--home",
        offlineHome,
        "statusline",
        "claude",
        "--wrap",
        "printf 'custom-status'",
      ]);
      expect(wrappedOffline.code).toBe(0);
      expect(wrappedOffline.out.trim()).toBe("custom-status");
      assertNoHeavyModulesLoaded(wrappedOffline.loaded);

      // 3. `niwa hook` online SessionStart, off-by-default promptSubmit, and offline graceful `{}` exit 0.
      const startHook = await runWithImportTrace(["--home", server.home, "hook", "claude", "session-start"], {
        stdin: JSON.stringify({ cwd: "/tmp/demo" }),
      });
      expect(startHook.code, startHook.err).toBe(0);
      const startJson = JSON.parse(startHook.out) as { hookSpecificOutput?: { hookEventName: string; additionalContext: string } };
      expect(startJson.hookSpecificOutput?.hookEventName).toBe("SessionStart");
      expect(startJson.hookSpecificOutput?.additionalContext).toContain("Approve release");
      assertNoHeavyModulesLoaded(startHook.loaded);

      const promptHookOff = await runWithImportTrace(["--home", server.home, "hook", "claude", "prompt-submit"], {
        stdin: JSON.stringify({ cwd: "/tmp/demo" }),
      });
      expect(promptHookOff.code).toBe(0);
      expect(promptHookOff.out.trim()).toBe("{}");
      assertNoHeavyModulesLoaded(promptHookOff.loaded);

      const offlineHook = await runWithImportTrace(["--home", offlineHome, "hook", "codex", "session-start"], {
        stdin: JSON.stringify({ cwd: "/tmp/demo" }),
      });
      expect(offlineHook.code).toBe(0);
      expect(offlineHook.out.trim()).toBe("{}");
      assertNoHeavyModulesLoaded(offlineHook.loaded);

      // 4. `niwa open --print` (pane + offline fallback + rejecting unsafe schemes).
      const openPrint = await runWithImportTrace(["--home", server.home, "open", "niwa://view/repo", "--pane", "--print"]);
      expect(openPrint.code, openPrint.err).toBe(0);
      expect(openPrint.out.trim()).toBe("http://127.0.0.1:4321/?target=niwa%3A%2F%2Fview%2Frepo&mode=pane");
      assertNoHeavyModulesLoaded(openPrint.loaded);

      const openOffline = await runWithImportTrace(["--home", offlineHome, "open", "niwa://view/repo", "--print"]);
      expect(openOffline.code, openOffline.err).toBe(0);
      expect(openOffline.out.trim()).toBe("niwa://view/repo");
      assertNoHeavyModulesLoaded(openOffline.loaded);

      const openUnsafe = await runWithImportTrace(["--home", server.home, "open", "javascript:alert(1)", "--print"]);
      expect(openUnsafe.code).toBe(2);
      assertNoHeavyModulesLoaded(openUnsafe.loaded);

      // 5. `niwa glance` auto-detects compact agent output when piped (zero ASCII art) and rich output under `--human`.
      const glanceAutoAgent = await runWithImportTrace(["--home", server.home, "glance", "repo"], {
        env: { CLAUDECODE: "1" },
      });
      expect(glanceAutoAgent.code, glanceAutoAgent.err).toBe(0);
      expect(glanceAutoAgent.out).toContain("view=repo");
      expect(glanceAutoAgent.out).toContain("id=req-1");
      expect(glanceAutoAgent.out).not.toContain("[#");
      expect(glanceAutoAgent.out).not.toMatch(/[├─└│]/);
      expect(glanceAutoAgent.out).not.toContain("\x1b[");
      assertNoHeavyModulesLoaded(glanceAutoAgent.loaded);

      const glanceExplicitHuman = await runWithImportTrace(["--home", server.home, "glance", "repo", "--human"]);
      expect(glanceExplicitHuman.code, glanceExplicitHuman.err).toBe(0);
      expect(glanceExplicitHuman.out).toContain("Approve release");
      assertNoHeavyModulesLoaded(glanceExplicitHuman.loaded);

      expect(server.received.filter((m) => m["op"] === "describe")).toEqual([]);
    } finally {
      rmSync(offlineHome, { recursive: true, force: true });
      await server.close();
    }
  }, 40_000);

  test("niwa statusline agy runs on the zero-Zod fast path with global progress scope, owner labels, flags, and offline silence", async () => {
    const progressDoc = {
      view: "progress",
      audience: "owner",
      scope: { kind: "project", root: "r-1", rootName: "repo", branch: "main" },
      asOf: 1_700_000_000_000,
      sections: [
        {
          id: "active",
          title: "Active execution",
          status: "fresh",
          total: 2,
          items: [
            {
              id: "mission/m-1",
              subject: { kind: "mission", id: "m-1" },
              severity: "act",
              short: "repo",
              title: "Repo rollout",
              origin: "system",
              measures: [{ kind: "count", value: 2, label: "activeWorkers" }],
              open: { type: "entity", ref: { kind: "mission", id: "m-1" } },
              commands: [],
              progress: {
                unit: "rounds",
                criticalSteps: 6,
                totalWork: 16,
                parallelism: 2,
                done: 4,
                total: 6,
                tree: [],
              },
            },
            {
              id: "mission/m-2",
              subject: { kind: "mission", id: "m-2" },
              severity: "act",
              short: "web",
              title: "Web rollout",
              origin: "system",
              measures: [{ kind: "count", value: 1, label: "activeWorkers" }],
              open: { type: "entity", ref: { kind: "mission", id: "m-2" } },
              commands: [],
              progress: {
                unit: "rounds",
                criticalSteps: 2,
                totalWork: 4,
                parallelism: 1,
                done: 1,
                total: 4,
                tree: [],
              },
            },
          ],
        },
      ],
    };

    const readInputs: Array<Record<string, unknown>> = [];
    const server = await startMockHost((msg, socket) => {
      const id = msg["id"] as number;
      if (msg["op"] === "hello") {
        socket.write(`${JSON.stringify({ id, ok: true, value: { client: { kind: "client", id: msg["client"] } } })}\n`);
        return;
      }
      if (msg["op"] === "call" && msg["action"] === "surface.read") {
        const input = (msg["input"] ?? {}) as Record<string, unknown>;
        readInputs.push(input);
        const value = input["view"] === "empty" ? { ...progressDoc, sections: [] } : progressDoc;
        socket.write(
          `${JSON.stringify({
            id,
            ok: true,
            value: { state: "ok", value, stamp: { epoch: "e1", policy: "p1", rev: "r1" } },
          })}\n`,
        );
        return;
      }
      socket.write(`${JSON.stringify({ id, ok: false, error: "unexpected", code: "Unexpected" })}\n`);
    });
    const offlineHome = mkdtempSync(join(tmpdir(), "niwa-cli-offline-agy-"));
    try {
      writeFileSync(join(server.home, "owner.token"), "owner123");
      const ownerEnv = { [TOKEN_ENV]: "owner123" };

      const agyLine = await runWithImportTrace(["--home", server.home, "statusline", "agy"], { env: ownerEnv });
      expect(agyLine.code, agyLine.err).toBe(0);
      expect(agyLine.out.trim()).toBe("Repo rollout [████░░] 4/6 · 2w +1");
      assertNoHeavyModulesLoaded(agyLine.loaded);
      expect(readInputs.at(-1)).toMatchObject({
        view: "progress",
        scope: { global: true },
        audience: "owner",
      });

      const asciiFiltered = await runWithImportTrace(
        ["--home", server.home, "statusline", "agy", "--ascii", "--mission", "m-2"],
        { env: ownerEnv },
      );
      expect(asciiFiltered.code, asciiFiltered.err).toBe(0);
      expect(asciiFiltered.out.trim()).toBe("Web rollout [##----] 1/4 · 1w");
      assertNoHeavyModulesLoaded(asciiFiltered.loaded);

      const focused = await runWithImportTrace(
        ["--home", server.home, "statusline", "agy", "--focus", "m-1"],
        { env: ownerEnv },
      );
      expect(focused.code, focused.err).toBe(0);
      expect(focused.out.trim()).toBe("Repo rollout [████░░] 4/6 · 2w");
      assertNoHeavyModulesLoaded(focused.loaded);

      const hereLine = await runWithImportTrace(["--home", server.home, "statusline", "agy", "--here", "--width", "40"], {
        env: ownerEnv,
      });
      expect(hereLine.code, hereLine.err).toBe(0);
      const hereInput = readInputs.at(-1)!;
      expect(hereInput["scope"]).toBeObject();
      expect((hereInput["scope"] as Record<string, unknown>)["global"]).toBeUndefined();
      expect(typeof (hereInput["scope"] as Record<string, unknown>)["cwd"]).toBe("string");

      const colored = await runWithImportTrace(["--home", server.home, "statusline", "agy", "--color"], { env: ownerEnv });
      expect(colored.code, colored.err).toBe(0);
      expect(colored.out).toContain("\x1b[");
      expect(colored.out.trimEnd().endsWith("\x1b[0m")).toBe(true);

      const tinyLine = await runWithImportTrace(
        ["--home", server.home, "statusline", "agy", "--width", "2"],
        { env: ownerEnv },
      );
      expect(tinyLine.code, tinyLine.err).toBe(0);
      expect(Bun.stringWidth(tinyLine.out.replace(/\r?\n$/, ""))).toBeLessThanOrEqual(2);

      const wrappedLongPrefix = await runWithImportTrace(
        [
          "--home",
          server.home,
          "statusline",
          "agy",
          "--width",
          "40",
          "--wrap",
          "printf 'PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP'",
        ],
        { env: ownerEnv },
      );
      expect(wrappedLongPrefix.code, wrappedLongPrefix.err).toBe(0);
      const wrappedLongText = wrappedLongPrefix.out.replace(/\r?\n$/, "");
      expect(Bun.stringWidth(wrappedLongText)).toBeLessThanOrEqual(40);
      expect(wrappedLongText).toContain("·");

      const wrappedSanitized = await runWithImportTrace(
        [
          "--home",
          server.home,
          "statusline",
          "agy",
          "--wrap",
          "printf '\x1b[31mred\x1b[0m\nsecond'",
        ],
        { env: ownerEnv },
      );
      expect(wrappedSanitized.code, wrappedSanitized.err).toBe(0);
      expect(wrappedSanitized.out.startsWith("red second · ")).toBe(true);
      expect(wrappedSanitized.out).not.toContain("\x1b");

      const idleWrapped = await runWithImportTrace(
        [
          "--home",
          server.home,
          "statusline",
          "agy",
          "--view",
          "empty",
          "--wrap",
          "printf 'custom-agy'",
        ],
        { env: ownerEnv },
      );
      expect(idleWrapped.code, idleWrapped.err).toBe(0);
      expect(idleWrapped.out).toBe("");

      writeFileSync(join(server.home, "owner.token"), "bad token value");
      const malformedOwner = await runWithImportTrace(["--home", server.home, "statusline", "agy"], {
        env: ownerEnv,
      });
      expect(malformedOwner.code, malformedOwner.err).toBe(0);
      expect(readInputs.at(-1)).toMatchObject({ audience: "publicLine" });
      expect(malformedOwner.out.trim()).toBe("Repo rollout [████░░] 4/6 · 2w +1");

      rmSync(join(server.home, "owner.token"), { force: true });
      const publicLine = await runWithImportTrace(["--home", server.home, "statusline", "agy"]);
      expect(publicLine.code, publicLine.err).toBe(0);
      expect(readInputs.at(-1)).toMatchObject({ audience: "publicLine" });
      expect(publicLine.out.trim()).toBe("Repo rollout [████░░] 4/6 · 2w +1");
      assertNoHeavyModulesLoaded(publicLine.loaded);

      const offlineAgy = await runWithImportTrace(["--home", offlineHome, "statusline", "agy"]);
      expect(offlineAgy.code).toBe(0);
      expect(offlineAgy.out).toBe("");
      assertNoHeavyModulesLoaded(offlineAgy.loaded);

      const wrappedOfflineAgy = await runWithImportTrace([
        "--home",
        offlineHome,
        "statusline",
        "agy",
        "--wrap",
        "printf 'custom-agy'",
      ]);
      expect(wrappedOfflineAgy.code).toBe(0);
      expect(wrappedOfflineAgy.out).toBe("");
      assertNoHeavyModulesLoaded(wrappedOfflineAgy.loaded);
    } finally {
      rmSync(offlineHome, { recursive: true, force: true });
      await server.close();
    }
  }, 40_000);

  test("niwa statusline agy --multiline renders adaptive rows, reads stdin JSON, and preserves wrapped lines offline and idle", async () => {
    const multilineDoc = {
      view: "progress",
      audience: "owner",
      scope: { kind: "global" },
      asOf: 1_700_000_000_000,
      sections: [
        {
          id: "active",
          title: "Active execution",
          status: "fresh",
          total: 3,
          items: [
            {
              id: "mission/m-1",
              subject: { kind: "mission", id: "m-1" },
              severity: "act",
              short: "repo",
              title: "Repo rollout",
              origin: "system",
              measures: [{ kind: "count", value: 2, label: "activeWorkers" }],
              open: { type: "entity", ref: { kind: "mission", id: "m-1" } },
              commands: [],
              progress: {
                unit: "steps",
                criticalSteps: 4,
                totalWork: 4,
                parallelism: 2,
                done: 2,
                total: 4,
                toolCalls: 18,
                tree: [
                  {
                    id: "phase:build",
                    title: "Build",
                    state: "active",
                    children: [
                      { id: "w1", title: "Worker A", state: "done", toolCalls: 8 },
                      { id: "w2", title: "Worker B", state: "active", toolCalls: 10 },
                    ],
                  },
                ],
              },
            },
            {
              id: "mission/m-2",
              subject: { kind: "mission", id: "m-2" },
              severity: "act",
              short: "web",
              title: "Web rollout",
              origin: "system",
              measures: [{ kind: "count", value: 1, label: "activeWorkers" }],
              open: { type: "entity", ref: { kind: "mission", id: "m-2" } },
              commands: [],
              progress: {
                unit: "steps",
                criticalSteps: 4,
                totalWork: 4,
                parallelism: 1,
                done: 1,
                total: 4,
                toolCalls: 6,
                tree: [],
              },
            },
            {
              id: "session/s-cur",
              subject: { kind: "session", id: "s-cur" },
              severity: "notice",
              short: "claude",
              title: "Current session work",
              origin: "agent",
              measures: [],
              open: { type: "entity", ref: { kind: "session", id: "s-cur" } },
              commands: [],
              slice: "sessions.running",
              progress: {
                unit: "rounds",
                criticalSteps: 6,
                totalWork: 6,
                parallelism: 1,
                toolCalls: 7,
                estimatedRounds: 20,
                tree: [{ id: "node-root", title: "Session", state: "active", rounds: 6, toolCalls: 7 }],
              },
            },
          ],
        },
      ],
    };
    const server = await startMockHost((msg, socket) => {
      const id = msg["id"] as number;
      if (msg["op"] === "hello") {
        socket.write(`${JSON.stringify({ id, ok: true, value: { client: { kind: "client", id: msg["client"] } } })}\n`);
        return;
      }
      if (msg["op"] === "call" && msg["action"] === "surface.read") {
        const input = (msg["input"] ?? {}) as Record<string, unknown>;
        const value = input["view"] === "empty" ? { ...multilineDoc, sections: [] } : multilineDoc;
        socket.write(
          `${JSON.stringify({
            id,
            ok: true,
            value: { state: "ok", value, stamp: { epoch: "e1", policy: "p1", rev: "r1" } },
          })}\n`,
        );
        return;
      }
      socket.write(`${JSON.stringify({ id, ok: false, error: "unexpected", code: "Unexpected" })}\n`);
    });
    const offlineHome = mkdtempSync(join(tmpdir(), "niwa-cli-offline-agy-multi-"));
    try {
      writeFileSync(join(server.home, "owner.token"), "owner123");
      const ownerEnv = { [TOKEN_ENV]: "owner123" };
      const stdinJson = JSON.stringify({ conversationId: "s-cur", terminal_width: 90 });

      const multiline = await runWithImportTrace(["--home", server.home, "statusline", "agy", "--multiline"], {
        env: ownerEnv,
        stdin: stdinJson,
      });
      expect(multiline.code, multiline.err).toBe(0);
      const rows = multiline.out.replace(/\n$/, "").split("\n");
      expect(rows).toHaveLength(3);
      expect(rows[0]).toContain("⚡ 3 ");
      expect(rows[0]).toContain("━");
      expect(rows[0]).toContain("│  Session ");
      expect(rows[0]).toContain("7 calls");
      expect(rows[1]).toContain("   ↳ Repo rollout");
      expect(rows[1]).toContain("Worker B");
      expect(rows[2]).toContain("   ↳ Web rollout");
      for (const row of rows) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(90);
      assertNoHeavyModulesLoaded(multiline.loaded);

      const summaryRow = await runWithImportTrace(
        ["--home", server.home, "statusline", "agy", "--row", "summary"],
        { env: ownerEnv, stdin: stdinJson },
      );
      expect(summaryRow.code, summaryRow.err).toBe(0);
      expect(summaryRow.out.trimEnd()).toBe(rows[0]!);
      assertNoHeavyModulesLoaded(summaryRow.loaded);

      const sessionRow = await runWithImportTrace(
        ["--home", server.home, "statusline", "agy", "--row", "session"],
        { env: ownerEnv, stdin: stdinJson },
      );
      expect(sessionRow.code, sessionRow.err).toBe(0);
      expect(sessionRow.out).toContain("   ↳ Session ");
      expect(sessionRow.out).not.toContain("Session [");
      expect(sessionRow.out).toContain("7 calls");
      expect(sessionRow.out).toContain("Current session work");
      expect(Bun.stringWidth(sessionRow.out.trimEnd())).toBeLessThanOrEqual(90);
      assertNoHeavyModulesLoaded(sessionRow.loaded);

      const activeRow = await runWithImportTrace(
        ["--home", server.home, "statusline", "agy", "--row=active"],
        { env: ownerEnv, stdin: stdinJson },
      );
      expect(activeRow.code, activeRow.err).toBe(0);
      expect(activeRow.out.trimEnd()).toBe(rows[1]!);

      const narrowMulti = await runWithImportTrace(
        ["--home", server.home, "statusline", "agy", "--multiline", "--width", "44"],
        { env: ownerEnv, stdin: stdinJson },
      );
      expect(narrowMulti.code, narrowMulti.err).toBe(0);
      const narrowRows = narrowMulti.out.replace(/\n$/, "").split("\n");
      expect(narrowRows).toHaveLength(3);
      expect(narrowRows[0]).not.toContain("│  Session");
      for (const row of narrowRows) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(44);

      const wrappedRow = await runWithImportTrace(
        [
          "--home",
          server.home,
          "statusline",
          "agy",
          "--row",
          "summary",
          "--width",
          "36",
          "--wrap",
          "printf '\\033[31mred\\033[0m\\033]0;evil\\007 prefix'",
        ],
        { env: ownerEnv, stdin: stdinJson },
      );
      expect(wrappedRow.code, wrappedRow.err).toBe(0);
      expect(wrappedRow.out).not.toContain("\u001b");
      expect(wrappedRow.out).not.toContain("evil");
      expect(wrappedRow.out).toContain("prefix");
      for (const row of wrappedRow.out.trimEnd().split("\n")) {
        expect(Bun.stringWidth(row)).toBeLessThanOrEqual(36);
      }

      const badRow = await runWithImportTrace(
        ["--home", server.home, "statusline", "agy", "--row", "bogus"],
        { env: ownerEnv, stdin: stdinJson },
      );
      expect(badRow.code).toBe(2);
      expect(badRow.err).toContain("--row");

      const missingRow = await runWithImportTrace(
        ["--home", server.home, "statusline", "agy", "--row"],
        { env: ownerEnv, stdin: stdinJson },
      );
      expect(missingRow.code).toBe(2);
      expect(missingRow.err).toContain("--row");

      const forwarded = await runWithImportTrace(
        ["--home", server.home, "statusline", "agy", "--multiline", "--wrap", "cat"],
        { env: ownerEnv, stdin: stdinJson },
      );
      expect(forwarded.code, forwarded.err).toBe(0);
      const forwardedLines = forwarded.out.replace(/\n$/, "").split("\n");
      expect(forwardedLines[0]).toBe(stdinJson);
      expect(forwardedLines).toHaveLength(4);
      assertNoHeavyModulesLoaded(forwarded.loaded);

      const wrappedActive = await runWithImportTrace(
        [
          "--home",
          server.home,
          "statusline",
          "agy",
          "--multiline",
          "--wrap",
          "printf 'first line\\nsecond line\\nthird line'",
        ],
        { env: ownerEnv, stdin: stdinJson },
      );
      expect(wrappedActive.code, wrappedActive.err).toBe(0);
      const activeText = rows.join("\n");
      expect(wrappedActive.out).toBe("first line\nsecond line\nthird line\n" + activeText + "\n");
      assertNoHeavyModulesLoaded(wrappedActive.loaded);

      const wrappedActiveTrailing = await runWithImportTrace(
        [
          "--home",
          server.home,
          "statusline",
          "agy",
          "--multiline",
          "--wrap",
          "printf 'first line\\nsecond line\\n\\n'",
        ],
        { env: ownerEnv, stdin: stdinJson },
      );
      expect(wrappedActiveTrailing.code, wrappedActiveTrailing.err).toBe(0);
      expect(wrappedActiveTrailing.out).toBe("first line\nsecond line\n\n" + activeText + "\n");
      assertNoHeavyModulesLoaded(wrappedActiveTrailing.loaded);

      const wrappedIdle = await runWithImportTrace(
        [
          "--home",
          server.home,
          "statusline",
          "agy",
          "--view",
          "empty",
          "--multiline",
          "--wrap",
          "printf 'idle one\\n\\nidle three\\n\\n'",
        ],
        { env: ownerEnv, stdin: stdinJson },
      );
      expect(wrappedIdle.code, wrappedIdle.err).toBe(0);
      expect(wrappedIdle.out).toBe("idle one\n\nidle three\n\n");
      assertNoHeavyModulesLoaded(wrappedIdle.loaded);

      const wrappedOffline = await runWithImportTrace(
        [
          "--home",
          offlineHome,
          "statusline",
          "agy",
          "--multiline",
          "--wrap",
          "printf 'offline one\\noffline two'",
        ],
        { env: ownerEnv, stdin: stdinJson },
      );
      expect(wrappedOffline.code, wrappedOffline.err).toBe(0);
      expect(wrappedOffline.out).toBe("offline one\noffline two");
      assertNoHeavyModulesLoaded(wrappedOffline.loaded);

      const exactCases: ReadonlyArray<{ readonly command: string; readonly expected: string }> = [
        { command: "printf 'crlf one\\r\\ncrlf two\\r\\n'", expected: "crlf one\r\ncrlf two\r\n" },
        { command: "printf '\\n'", expected: "\n" },
        { command: "printf 'trailing blank\\n\\n'", expected: "trailing blank\n\n" },
      ];
      for (const testCase of exactCases) {
        const exact = await runWithImportTrace(
          ["--home", offlineHome, "statusline", "agy", "--multiline", "--wrap", testCase.command],
          { env: ownerEnv, stdin: stdinJson },
        );
        expect(exact.code, exact.err).toBe(0);
        expect(exact.out).toBe(testCase.expected);
        assertNoHeavyModulesLoaded(exact.loaded);
      }

      const startedAt = Date.now();
      const timedOffline = await runWithImportTrace(
        [
          "--home",
          offlineHome,
          "statusline",
          "agy",
          "--multiline",
          "--wrap",
          "printf early; sleep 5 &",
        ],
        { env: { ...ownerEnv, NIWA_STATUSLINE_TIMEOUT_MS: "200" }, stdin: stdinJson },
      );
      expect(timedOffline.code, timedOffline.err).toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(3000);
      expect(timedOffline.out === "" || timedOffline.out === "early").toBe(true);
      assertNoHeavyModulesLoaded(timedOffline.loaded);

      const silentOffline = await runWithImportTrace(
        ["--home", offlineHome, "statusline", "agy", "--multiline"],
        { env: ownerEnv, stdin: stdinJson },
      );
      expect(silentOffline.code, silentOffline.err).toBe(0);
      expect(silentOffline.out).toBe("");
      assertNoHeavyModulesLoaded(silentOffline.loaded);
    } finally {
      rmSync(offlineHome, { recursive: true, force: true });
      await server.close();
    }
  }, 40_000);

  test("niwa progress runs zero-Zod fast path: compact agent default (>=5x smaller, zero ASCII art), --human ASCII tree, and --watch TTY-only guard", async () => {
    const progressDoc = {
      view: "progress",
      audience: "owner",
      scope: { kind: "project", root: "r-1", rootName: "niwa-labs", branch: "feat/surfaces-v1" },
      asOf: 1_700_000_000_000,
      sections: [
        {
          id: "active-work",
          title: "Active Work",
          status: "fresh",
          total: 1,
          items: [
            {
              id: "sw-surfaces",
              subject: { kind: "mission", id: "m-surfaces" },
              severity: "notice",
              short: "Surfaces v1 rollout",
              title: "Surfaces v1 unified architecture rollout across packages",
              origin: "system",
              measures: [],
              open: { type: "entity", ref: { kind: "mission", id: "m-surfaces" } },
              commands: [],
              progress: {
                unit: "rounds",
                criticalSteps: 6,
                totalWork: 16,
                parallelism: 2.67,
                toolCalls: 42,
                done: 4,
                total: 7,
                bottleneck: { id: "u-polish", title: "Visual polish & progress tree rendering", owner: "ui-worker" },
                tree: [
                  {
                    id: "phase-contracts",
                    title: "Phase 1: Surface contracts and Kimi CPM math",
                    state: "done",
                    done: 3,
                    total: 3,
                    rounds: 3,
                    toolCalls: 11,
                    owner: "surface-core",
                    children: [
                      { id: "c-cpm", title: "Pure Kimi critical-path calculator & homogeneous unit checks", state: "done", rounds: 2, toolCalls: 7 },
                      { id: "c-enc", title: "Zero-Zod progress human ASCII and compact agent encoders", state: "done", rounds: 1, toolCalls: 4 },
                    ],
                  },
                  {
                    id: "phase-domains",
                    title: "Phase 2: Domain progress slices across host and plugins",
                    state: "done",
                    done: 2,
                    total: 2,
                    rounds: 4,
                    toolCalls: 14,
                    children: [
                      { id: "d-wf", title: "Workflow & sessions DAG progress summaries", state: "done", rounds: 2, toolCalls: 7, owner: "core-domains" },
                      { id: "d-sw", title: "Swarm, plan, and playbook progress tree builders", state: "done", rounds: 2, toolCalls: 7, owner: "plugins-domains" },
                    ],
                  },
                  {
                    id: "phase-ui",
                    title: "Phase 3: Visual polish & progress tree rendering",
                    state: "active",
                    critical: true,
                    rounds: 6,
                    toolCalls: 17,
                    activeTool: "edit_file",
                    owner: "ui-worker",
                    children: [
                      { id: "u-polish", title: "Visual polish & progress tree rendering", state: "active", critical: true, rounds: 6, toolCalls: 17, activeTool: "edit_file", owner: "ui-worker" },
                      { id: "u-docs", title: "Brief card static read-only progress renderer", state: "done", rounds: 2, toolCalls: 5, owner: "ui-worker" },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const capturedReadInputs: Array<Record<string, unknown>> = [];
    const server = await startMockHost((msg, socket) => {
      const id = msg["id"] as number;
      if (msg["op"] === "hello") {
        socket.write(`${JSON.stringify({ id, ok: true, value: { client: { kind: "client", id: msg["client"] } } })}\n`);
        return;
      }
      if (msg["op"] === "call" && msg["action"] === "surface.read") {
        const input = (msg["input"] ?? {}) as Record<string, unknown>;
        capturedReadInputs.push(input);
        socket.write(
          `${JSON.stringify({
            id,
            ok: true,
            value: {
              state: "ok",
              value: { ...progressDoc, audience: input["audience"] ?? "owner" },
              stamp: { epoch: "e1", policy: "p1", rev: "r1" },
            },
          })}\n`,
        );
        return;
      }
      socket.write(`${JSON.stringify({ id, ok: false, error: "unexpected", code: "Unexpected" })}\n`);
    });

    try {
      // 1. Default piped / agent env -> compact agent output (ZERO `[#`, ZERO box-drawing, audience="model")
      const agentOut = await runWithImportTrace(["--home", server.home, "progress"], {
        env: { CODEX_THREAD_ID: "thr-1" },
      });
      expect(agentOut.code, agentOut.err).toBe(0);
      expect(agentOut.out).toContain("view=progress");
      expect(agentOut.out).toContain("C=6 W=16 P=2.67 calls=42 done=4/7");
      expect(agentOut.out).toContain("bn=u-polish@ui-worker");
      expect(agentOut.out).toContain("*u-polish:run(17c):edit_file");
      expect(agentOut.out).not.toContain("[#");
      expect(agentOut.out).not.toMatch(/[├─└│]/);
      expect(agentOut.out).not.toContain("\x1b[");
      expect(capturedReadInputs[0]).toMatchObject({ view: "progress", audience: "model" });
      assertNoHeavyModulesLoaded(agentOut.loaded);

      // 2. Explicit `--human` -> rich ASCII Kimi critical-path progress tree (audience="owner")
      const humanOut = await runWithImportTrace(["--home", server.home, "progress", "--human"]);
      expect(humanOut.code, humanOut.err).toBe(0);
      expect(humanOut.out).toContain("C=6 rounds · W=16 · P=2.67× · 42 calls");
      expect(humanOut.out).toContain("bottleneck: Visual polish & progress tree rendering (@ui-worker)");
      expect(humanOut.out).toContain("├─");
      expect(humanOut.out).toContain("└─");
      expect(humanOut.out).toContain("[######----] 4/7");
      expect(humanOut.out).toContain("edit_file");
      expect(capturedReadInputs[1]).toMatchObject({ view: "progress", audience: "owner" });
      assertNoHeavyModulesLoaded(humanOut.loaded);

      // Agent compact output is >=5x smaller than human ASCII progress tree!
      expect(humanOut.out.length / agentOut.out.length).toBeGreaterThanOrEqual(5);

      // 3. `niwa progress --json` returns valid JSON without loading Zod.
      const jsonOut = await runWithImportTrace(["--home", server.home, "progress", "--json"]);
      expect(jsonOut.code, jsonOut.err).toBe(0);
      expect(JSON.parse(jsonOut.out)).toMatchObject({ view: "progress" });
      assertNoHeavyModulesLoaded(jsonOut.loaded);

      // 4. `niwa progress --watch` is refused outside an interactive human TTY.
      const watchPiped = await runWithImportTrace(["--home", server.home, "progress", "--watch"]);
      expect(watchPiped.code).toBe(2);
      expect(watchPiped.err).toContain("interactive human TTY");
      assertNoHeavyModulesLoaded(watchPiped.loaded);

      const watchHumanPiped = await runWithImportTrace(["--home", server.home, "progress", "--human", "--watch"]);
      expect(watchHumanPiped.code).toBe(2);
      expect(watchHumanPiped.err).toContain("interactive human TTY");

      expect(server.received.filter((m) => m["op"] === "describe")).toEqual([]);
    } finally {
      await server.close();
    }
  }, 30_000);

  test("direct --json <action> stays fast and compatible when talking to an older host that rejects filtered wire describe", async () => {
    const server = await startMockHost((msg, socket) => {
      const id = msg["id"] as number;
      if (msg["op"] === "hello") {
        socket.write(`${JSON.stringify({ id, ok: true, value: { client: { kind: "client", id: msg["client"] } } })}\n`);
        return;
      }
      if (msg["op"] === "describe" && ("action" in msg || "parts" in msg)) {
        socket.write(
          `${JSON.stringify({ id, ok: false, error: "Unrecognized keys: action, parts", code: "ValidationError" })}\n`,
        );
        return;
      }
      if (msg["op"] === "call" && msg["action"] === "niwa.describe") {
        socket.write(
          `${JSON.stringify({
            id,
            ok: true,
            value: {
              actions: [
                {
                  name: "legacy.dir",
                  description: "Legacy dir action",
                  recovery: "repeat",
                  effect: "write",
                  input: { type: "object", properties: { directory: { type: "string" } }, required: ["directory"] },
                },
              ],
            },
          })}\n`,
        );
        return;
      }
      if (msg["op"] === "call" && msg["action"] === "legacy.ping") {
        socket.write(`${JSON.stringify({ id, ok: true, value: { legacy: true } })}\n`);
        return;
      }
      if (msg["op"] === "call" && msg["action"] === "legacy.dir") {
        const input = (msg["input"] ?? {}) as Record<string, unknown>;
        if (typeof input["directory"] !== "string") {
          socket.write(`${JSON.stringify({ id, ok: false, error: "directory: Required", code: "ValidationError" })}\n`);
          return;
        }
        socket.write(`${JSON.stringify({ id, ok: true, value: { directory: input["directory"] } })}\n`);
        return;
      }
      socket.write(`${JSON.stringify({ id, ok: false, error: "unexpected", code: "Unexpected" })}\n`);
    });

    try {
      const res = await runWithImportTrace(["--home", server.home, "--json", "legacy.ping"]);
      expect(res.code, res.err).toBe(0);
      expect(JSON.parse(res.out)).toEqual({ legacy: true });
      assertNoHeavyModulesLoaded(res.loaded);
      // Direct call on legacy host did not even need a slow `niwa.describe` action call.
      expect(server.received.filter((m) => m["op"] === "call" && m["action"] === "niwa.describe")).toEqual([]);

      // Action requiring `directory` still succeeds via ValidationError -> targeted niwa.describe retry.
      const dirRes = await runWithImportTrace(["--home", server.home, "--json", "legacy.dir"]);
      expect(dirRes.code, dirRes.err).toBe(0);
      expect(typeof (JSON.parse(dirRes.out) as { directory?: unknown }).directory).toBe("string");
      assertNoHeavyModulesLoaded(dirRes.loaded);
    } finally {
      await server.close();
    }
  }, 20_000);

  test("niwa --json niwa.host.stop --json '{}' and --json stop --json '{}' wait until the host releases the journal", async () => {
    const composition = fileURLToPath(new URL("./fixtures/composition.ts", import.meta.url));
    for (const stopArgs of [
      ["--json", "niwa.host.stop", "--json", "{}"],
      ["--json", "stop", "--json", "{}"],
    ]) {
      const home = await tempHome();
      const server = Bun.spawn([process.execPath, BIN_PATH, "--home", home.path, "serve", composition], {
        cwd: process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
        env: process.env,
      });
      try {
        // Wait for host to answer.
        let up = await runWithImportTrace(["--home", home.path, "--json", "status"]);
        for (let attempt = 0; up.code !== 0 && attempt < 200; attempt += 1) {
          await Bun.sleep(50);
          up = await runWithImportTrace(["--home", home.path, "--json", "status"]);
        }
        expect(up.code, up.err).toBe(0);
        expect(livingHolderPid(home.path)).toBe(server.pid);

        const stopped = await runWithImportTrace(["--home", home.path, ...stopArgs]);
        expect(stopped.code, stopped.err).toBe(0);
        // The journal holder must already be gone the moment stop returns.
        expect(livingHolderPid(home.path)).toBeUndefined();
        assertNoHeavyModulesLoaded(stopped.loaded);
        expect(await server.exited).toBe(0);
      } finally {
        server.kill("SIGKILL");
        await home.cleanup();
      }
    }
  }, 40_000);
});
