import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import {
  LiteHostError,
  connectLite,
  expandHomeLite,
  homeOfLite,
  isHostDownError,
  readOwnerTokenLite,
  socketPathLite,
  takesCwd,
  takesDirectory,
  tokenLite,
  tokenOfLite,
  withWorkingDirectory,
} from "../src/lite.ts";

const LITE_ENTRY = fileURLToPath(new URL("../src/lite.ts", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const transpiler = new Bun.Transpiler({ loader: "ts" });

interface Edge {
  readonly kind: string;
  readonly from: string;
  readonly specifier: string;
}

function reachable(entry: string): { files: Set<string>; edges: Edge[] } {
  const files = new Set<string>();
  const edges: Edge[] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    for (const { kind, path } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      edges.push({ kind, from: file, specifier: path });
      if (kind !== "import-statement" || path.startsWith("node:") || path.startsWith("bun:")) continue;
      const resolved = Bun.resolveSync(path, dirname(file));
      if (!resolved.includes("/node_modules/")) queue.push(resolved);
    }
  }
  return { files, edges };
}

function loadsAtModuleLevel(file: string, target: string): boolean {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ESNext, true);
  let found = false;
  const visit = (node: ts.Node, insideFunction: boolean): void => {
    if (ts.isCallExpression(node) && !insideFunction) {
      const callee = node.expression;
      const named = ts.isIdentifier(callee) && callee.text === "require";
      const dynamic = callee.kind === ts.SyntaxKind.ImportKeyword;
      const first = node.arguments[0];
      if ((named || dynamic) && first !== undefined && ts.isStringLiteralLike(first) && first.text === target) {
        found = true;
      }
    }
    const entersFunction = ts.isFunctionLike(node) || ts.isClassStaticBlockDeclaration(node);
    ts.forEachChild(node, (child) => visit(child, insideFunction || entersFunction));
  };
  visit(source, false);
  return found;
}

interface MockServer {
  readonly home: string;
  readonly received: Array<Record<string, unknown>>;
  readonly close: () => Promise<void>;
}

async function startMockServer(
  onMessage: (msg: Record<string, unknown>, socket: Socket) => void,
): Promise<MockServer> {
  const home = mkdtempSync(join(tmpdir(), "niwa-lite-"));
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
        const parsed = JSON.parse(line) as Record<string, unknown>;
        received.push(parsed);
        onMessage(parsed, socket);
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

describe("@niwa-labs/client/lite import graph", () => {
  const { files, edges } = reachable(LITE_ENTRY);

  test("imports zero zod modules and zero @niwa-labs/* runtime modules", () => {
    const zodEdges = edges.filter((edge) => edge.specifier === "zod" || edge.specifier.startsWith("zod/"));
    expect(zodEdges).toEqual([]);

    const niwaRuntimeEdges = edges.filter(
      (edge) => edge.kind === "import-statement" && edge.specifier.startsWith("@niwa-labs/"),
    );
    expect(niwaRuntimeEdges).toEqual([]);
  });

  test("only imports Node builtins (node:fs, node:net, node:os, node:path) and zero module-level sqlite", () => {
    const externalImports = [
      ...new Set(
        edges
          .filter((edge) => edge.kind === "import-statement" && !edge.specifier.startsWith("."))
          .map((edge) => edge.specifier),
      ),
    ].sort();
    expect(externalImports).toEqual(["node:fs", "node:net", "node:os", "node:path"]);
    expect([...files].filter((file) => loadsAtModuleLevel(file, "bun:sqlite"))).toEqual([]);
  });

  test("importing @niwa-labs/client/lite in a fresh bun process loads zero zod modules", async () => {
    const script = [
      `import { connectLite, homeOfLite, tokenOfLite, livingHolderPid, withWorkingDirectory } from "@niwa-labs/client/lite";`,
      `const loaded = Object.keys(require.cache);`,
      `const zodLoaded = loaded.filter((p) => p.includes("/zod/") || p.endsWith("/zod.js") || p.endsWith("/zod.ts"));`,
      `const coreLoaded = loaded.filter((p) => p.includes("/packages/core/"));`,
      `console.log(JSON.stringify({`,
      `  hasExports: typeof connectLite === "function" && typeof homeOfLite === "function" && typeof tokenOfLite === "function" && typeof livingHolderPid === "function" && typeof withWorkingDirectory === "function",`,
      `  zodLoaded,`,
      `  coreLoaded,`,
      `}));`,
    ].join("\n");

    const proc = Bun.spawn(["bun", "-e", script], {
      cwd: join(REPO_ROOT, "packages/cli"),
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const exit = await proc.exited;
    expect(exit, stderr).toBe(0);
    const parsed = JSON.parse(stdout.trim()) as {
      hasExports: boolean;
      zodLoaded: string[];
      coreLoaded: string[];
    };
    expect(parsed.hasExports).toBe(true);
    expect(parsed.zodLoaded).toEqual([]);
    expect(parsed.coreLoaded).toEqual([]);
  });
});

describe("@niwa-labs/client/lite helpers", () => {
  test("homeOfLite resolves --home, --home=, NIWA_HOME, and default ~/.niwa in order", () => {
    expect(homeOfLite(["--home", "/a/b"], { NIWA_HOME: "/env" })).toBe("/a/b");
    expect(homeOfLite(["--home=/c/d"], { NIWA_HOME: "/env" })).toBe("/c/d");
    expect(homeOfLite(["--json"], { NIWA_HOME: "/env" })).toBe("/env");
    expect(homeOfLite([], {})).toBe(join(homedir(), ".niwa"));
  });

  test("expandHomeLite and socketPathLite expand ~ and reject empty home", () => {
    expect(expandHomeLite("~")).toBe(homedir());
    expect(expandHomeLite("~/.niwa")).toBe(join(homedir(), ".niwa"));
    expect(socketPathLite("~/.niwa")).toBe(`${join(homedir(), ".niwa")}/niwa.sock`);
    expect(() => socketPathLite("")).toThrow(TypeError);
  });

  test("tokenLite, readOwnerTokenLite, and tokenOfLite match NIWA_ID > owner.token precedence", () => {
    const dir = mkdtempSync(join(tmpdir(), "niwa-lite-tok-"));
    try {
      expect(readOwnerTokenLite(dir)).toBeUndefined();
      expect(tokenOfLite(dir, {})).toBeUndefined();

      writeFileSync(join(dir, "owner.token"), "ownerToken123\n");
      expect(String(readOwnerTokenLite(dir))).toBe("ownerToken123");
      expect(String(tokenOfLite(dir, {}))).toBe("ownerToken123");
      expect(String(tokenOfLite(dir, { NIWA_ID: "sessionToken99" }))).toBe("sessionToken99");

      expect(() => tokenLite("")).toThrow(TypeError);
      expect(() => tokenLite("bad token!")).toThrow(TypeError);
      expect(() => tokenLite("a".repeat(33))).toThrow(TypeError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("re-exports withWorkingDirectory helpers without pulling zod", () => {
    const schema = {
      type: "object",
      properties: { directory: { type: "string" }, cwd: { type: "string" } },
    };
    expect(takesDirectory(schema)).toBe(true);
    expect(takesCwd(schema)).toBe(true);
    expect(withWorkingDirectory(schema, {}, "/repo", { fillCwd: true })).toEqual({
      directory: "/repo",
      cwd: "/repo",
    });
  });
});

describe("@niwa-labs/client/lite wire protocol", () => {
  test("frames hello, call, describe, live.subscribe, cancel, timeout, and rich errors", async () => {
    const subSockets: Array<{ id: number; socket: Socket }> = [];
    const server = await startMockServer((msg, socket) => {
      const id = msg["id"] as number;
      switch (msg["op"]) {
        case "hello":
          socket.write(`${JSON.stringify({ id, ok: true, value: { client: { kind: "client", id: msg["client"] } } })}\n`);
          return;
        case "call": {
          const action = msg["action"];
          if (action === "echo.ok") {
            // Split response across two writes to exercise streaming NDJSON framing.
            const full = `${JSON.stringify({ id, ok: true, value: { echo: msg["input"], op: msg["operation"], reason: msg["reason"] } })}\n`;
            socket.write(full.slice(0, 12));
            setTimeout(() => socket.write(full.slice(12)), 1);
            return;
          }
          if (action === "err.fault") {
            socket.write(
              `${JSON.stringify({
                id,
                ok: false,
                error: "stale rev",
                code: "REVISION",
                details: { code: "REVISION", retryable: true, currentRev: 7, message: "session changed" },
              })}\n`,
            );
            return;
          }
          if (action === "err.denied") {
            socket.write(
              `${JSON.stringify({
                id,
                ok: false,
                error: "denied by grant",
                code: "Denied",
                denied: { grant: "g-1", missing: "call:alpha.write" },
                hints: [{ op: "net", target: "api.example.com", why: "not-granted" }],
              })}\n`,
            );
            return;
          }
          if (action === "err.refused") {
            socket.write(
              `${JSON.stringify({
                id,
                ok: false,
                error: "refused",
                code: "CLOSED",
                refusal: {
                  code: "CLOSED",
                  reason: "already closed",
                  entity: "task-1",
                  recordType: "task.closed",
                  audit: { id: "rec-1" },
                },
              })}\n`,
            );
            return;
          }
          if (action === "slow.wait") {
            // Never replies on purpose (tests AbortSignal cancel and timeoutMs).
            return;
          }
          socket.write(`${JSON.stringify({ id, ok: false, error: `unknown action "${String(action)}"`, code: "UnknownAction" })}\n`);
          return;
        }
        case "describe":
          socket.write(
            `${JSON.stringify({
              id,
              ok: true,
              value: {
                actions: [
                  {
                    name: msg["action"] ?? "echo.ok",
                    description: "Echo.",
                    recovery: "repeat",
                    effect: "read",
                    input: { type: "object" },
                  },
                ],
                types: [],
                digest: "a".repeat(64),
              },
            })}\n`,
          );
          return;
        case "live.subscribe":
          if (msg["channel"] === "forbidden") {
            socket.write(
              `${JSON.stringify({
                id,
                ok: false,
                error: "not in the grant",
                code: "Denied",
                denied: { grant: "g-2", missing: "call:niwa.live.subscribe" },
              })}\n`,
            );
            return;
          }
          subSockets.push({ id, socket });
          socket.write(`${JSON.stringify({ id, ok: true, value: null })}\n`);
          return;
      }
    });

    try {
      const client = await connectLite({ home: server.home, id: "cli-lite", token: "abc123" });
      try {
        // Basic call + hello framing + reason/operation forwarding.
        const res = await client.call<{ echo: { x: number }; op: string; reason: string }>(
          "echo.ok",
          { x: 42 },
          { operation: "op-1", reason: "fast check" },
        );
        expect(res).toEqual({ echo: { x: 42 }, op: "op-1", reason: "fast check" });
        expect(server.received[0]).toEqual({ id: 1, op: "hello", client: "cli-lite", token: "abc123" });

        // Targeted describe.
        const desc = await client.describe({ action: "echo.ok", parts: ["input"] });
        expect(desc.actions).toHaveLength(1);
        expect(desc.actions[0]?.name).toBe("echo.ok");
        expect(desc.digest).toBe("a".repeat(64));
        const descMsg = server.received.find((m) => m["op"] === "describe");
        expect(descMsg).toMatchObject({ op: "describe", action: "echo.ok", parts: ["input"] });

        // Error mapping: Fault / CallError.
        try {
          await client.call("err.fault", {});
          expect.unreachable("expected LiteHostError");
        } catch (error) {
          expect(error).toBeInstanceOf(LiteHostError);
          const err = error as LiteHostError;
          expect(err.message).toBe("session changed");
          expect(err.code).toBe("REVISION");
          expect(err.errorCode).toBe("REVISION");
          expect(err.details?.currentRev).toBe(7);
        }

        // Error mapping: Denied + diagnostic hints.
        try {
          await client.call("err.denied", {});
          expect.unreachable("expected LiteHostError");
        } catch (error) {
          const err = error as LiteHostError;
          expect(err.code).toBe("Denied");
          expect(err.errorCode).toBe("Denied");
          expect(err.denied).toEqual({ grant: "g-1", missing: "call:alpha.write" });
          expect(err.hints).toEqual([{ op: "net", target: "api.example.com", why: "not-granted" }]);
        }

        // Error mapping: Refusal.
        try {
          await client.call("err.refused", {});
          expect.unreachable("expected LiteHostError");
        } catch (error) {
          const err = error as LiteHostError;
          expect(err.code).toBe("CLOSED");
          expect(err.errorCode).toBe("CLOSED");
          expect(err.refusal?.entity).toBe("task-1");
        }

        // AbortSignal cancellation sends op: "cancel".
        const abort = new AbortController();
        const abortedCall = client.call("slow.wait", {}, { signal: abort.signal });
        await Bun.sleep(10);
        abort.abort(new Error("user stopped"));
        await expect(abortedCall).rejects.toThrow("user stopped");
        await Bun.sleep(10);
        expect(server.received.some((m) => m["op"] === "cancel")).toBe(true);

        // Per-call timeoutMs rejects with ETIMEDOUT.
        try {
          await client.call("slow.wait", {}, { timeoutMs: 25 });
          expect.unreachable("expected timeout");
        } catch (error) {
          const err = error as LiteHostError;
          expect(err.code).toBe("ETIMEDOUT");
          expect(err.errorCode).toBe("ETIMEDOUT");
        }

        // Live subscription receives frames and unsubscribes cleanly.
        const frames: Array<{ channel: string; data: unknown }> = [];
        const unsub = await client.subscribe("events.alpha", (frame) => frames.push(frame));
        expect(subSockets).toHaveLength(1);
        subSockets[0]!.socket.write(
          `${JSON.stringify({ id: subSockets[0]!.id, frame: { channel: "events.alpha", data: { n: 1 } } })}\n`,
        );
        await Bun.sleep(15);
        expect(frames).toEqual([{ channel: "events.alpha", data: { n: 1 } }]);
        unsub();

        // Denied subscription rejects with LiteHostError.
        await expect(client.subscribe("forbidden", () => undefined)).rejects.toMatchObject({
          code: "Denied",
          errorCode: "Denied",
        });
      } finally {
        await client.close();
      }

      // Connect + call + close latency stays well under 20ms on local Unix socket.
      const samples: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        const t0 = performance.now();
        const fast = await connectLite({ home: server.home, id: "cli-bench", token: "abc123" });
        await fast.call("echo.ok", { i });
        await fast.close();
        samples.push(performance.now() - t0);
      }
      samples.sort((a, b) => a - b);
      expect(samples[2]!).toBeLessThan(20);
    } finally {
      await server.close();
    }
  });

  test("connectLite rejects with ENOENT (isHostDownError) when socket does not exist", async () => {
    const missing = `/tmp/niwa-missing-${crypto.randomUUID().slice(0, 8)}`;
    try {
      await connectLite({ home: missing, id: "cli-lite" });
      expect.unreachable("expected ENOENT");
    } catch (error) {
      expect(isHostDownError(error)).toBe(true);
    }
  });
});
