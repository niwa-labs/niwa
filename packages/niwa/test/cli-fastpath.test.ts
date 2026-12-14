// Import-graph isolation guards and end-to-end tests for the zero-Zod CLI fast paths in
// `packages/niwa/bin/niwa.ts`: `status`, `stop`, `insert report`, and direct `--json <action>`.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { renderStatus } from "@niwa-labs/cli";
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

      // 2. `niwa status` (text mode)
      const textStatus = await runWithImportTrace(["--home", home.path, "status"]);
      expect(textStatus.code, textStatus.err).toBe(0);
      expect(textStatus.out).toMatch(/^up {2}pid \d+ {2}.*journal seq \d+/);
      expect(textStatus.out).toContain("fast");
      assertNoHeavyModulesLoaded(textStatus.loaded);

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
      // `status` paginates and matches `@niwa-labs/cli` `renderStatus` identically with ZERO `describe`.
      const statusRes = await runWithImportTrace(["--home", server.home, "status"]);
      expect(statusRes.code, statusRes.err).toBe(0);
      const expected = renderStatus({
        pid: 9999,
        home: "/tmp/mock",
        seq: 42,
        plugins: [
          { name: "alpha", summary: { runs: 1 } },
          { name: "beta", version: "2", summary: { open: 3 } },
        ],
      });
      expect(statusRes.out.trimEnd()).toBe(expected);
      assertNoHeavyModulesLoaded(statusRes.loaded);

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
