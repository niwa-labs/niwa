/**
 * Clean-room installation verifier for the packed `@niwa-labs/niwa` release tarball.
 *
 * Usage:
 *   bun scripts/verify-release.ts <releaseDir>
 *
 * Verifies:
 * 1. SHA-256 checksum matches `manifest.json` and `<archive>.sha256`.
 * 2. Fresh `bun add` into an isolated temporary project outside the repository.
 * 3. Every public subpath export imports cleanly (and private `#niwa/*` internals are NOT exported).
 * 4. CLI binary (`niwa --help`, `niwa skill`, `niwa mcp` initialize handshake) works cleanly, and
 *    the zero-Zod CLI fast path loads `internal/client/src/lite.ts` without pulling `zod`, `host`,
 *    `web`, `mcp`, or `harness-*`.
 * 5. Prebuilt Cockpit SPA (`cockpitApp()`) loads without Vite and maps both `@niwa-labs/ui` and
 *    `@niwa-labs/niwa/ui` (plus `ui-kit` and `surface/contract`) to the exact same shared chunk URL.
 * 6. Live in-memory host (`createNiwa` + `defaultComposition`) starts cleanly and `workflow.check`
 *    passes on a user script importing `@niwa-labs/niwa/script`, `@niwa-labs/niwa/flow`, and
 *    `@niwa-labs/niwa/tasks/records`.
 * 7. Consumer TypeScript typecheck passes under BOTH:
 *    - `extends: "@niwa-labs/niwa/tsconfig"` (recommended preset)
 *    - standard `bun init` compilerOptions.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface ReleaseManifest {
  readonly version: string;
  readonly packages: ReadonlyArray<{
    readonly name: string;
    readonly version: string;
    readonly archive: string;
    readonly sha256: string;
  }>;
}

function runSync(
  cmd: string[],
  options: { cwd: string; stdin?: string; env?: Record<string, string | undefined>; timeout?: number },
): string {
  const proc = Bun.spawnSync(cmd, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdin: options.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
    timeout: options.timeout ?? 120_000,
  });
  if (!proc.success) {
    throw new Error(`${cmd.join(" ")} failed (exit ${String(proc.exitCode)}):\n${proc.stderr.toString()}\n${proc.stdout.toString()}`);
  }
  return proc.stdout.toString();
}

export async function verifyNiwaRelease(releaseDirArg: string): Promise<void> {
  const releaseDir = resolve(releaseDirArg);
  const manifest = JSON.parse(readFileSync(join(releaseDir, "manifest.json"), "utf8")) as ReleaseManifest;
  const entry = manifest.packages.find((pkg) => pkg.name === "@niwa-labs/niwa");
  if (entry === undefined) throw new Error("manifest.json does not contain @niwa-labs/niwa");

  const archivePath = join(releaseDir, entry.archive);
  const actualSha = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
  const expectedShaFile = readFileSync(`${archivePath}.sha256`, "utf8");
  if (actualSha !== entry.sha256 || expectedShaFile !== `${actualSha}  ${entry.archive}\n`) {
    throw new Error(`Checksum mismatch for ${entry.archive}`);
  }

  const sandboxDir = mkdtempSync(join(tmpdir(), "niwa-verify-"));
  try {
    writeFileSync(
      join(sandboxDir, "package.json"),
      JSON.stringify({ name: "niwa-release-verify", private: true, type: "module" }, null, 2) + "\n",
    );

    // 1. Clean install from packed tarball
    runSync(["bun", "add", archivePath], { cwd: sandboxDir, timeout: 180_000 });
    const installedPkg = join(sandboxDir, "node_modules", "@niwa-labs", "niwa");
    if (!existsSync(installedPkg)) throw new Error("Installed @niwa-labs/niwa package missing");

    // 2. CLI smoke tests (`--help`, `skill`, `mcp` initialize)
    const niwaBin = join(sandboxDir, "node_modules", ".bin", "niwa");
    const helpOut = runSync([niwaBin, "--help"], { cwd: sandboxDir });
    if (!helpOut.includes("niwa")) throw new Error(`Unexpected niwa --help output: ${helpOut.slice(0, 200)}`);

    const skillOut = runSync([niwaBin, "skill"], { cwd: sandboxDir });
    if (!skillOut.startsWith("---\n") || !skillOut.includes("name: niwa")) {
      throw new Error("niwa skill output did not match expected SKILL.md frontmatter");
    }

    const probeHome = join(sandboxDir, ".mcp-home");
    mkdirSync(probeHome, { recursive: true });
    const mcpInit = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "verify", version: "1" } },
    });
    const mcpOut = runSync([niwaBin, "--home", probeHome, "mcp"], { cwd: sandboxDir, stdin: mcpInit + "\n" });
    const mcpReply = JSON.parse(mcpOut.trim()) as { id?: number; result?: { serverInfo?: { name?: string } } };
    if (mcpReply.id !== 1 || mcpReply.result?.serverInfo?.name !== "niwa") {
      throw new Error(`Unexpected MCP initialize response: ${mcpOut}`);
    }

    // 3. Fast-path import isolation against packed internal/ layout
    const tracePreload = join(sandboxDir, "trace-preload.ts");
    const traceOut = join(sandboxDir, "trace-loaded.txt");
    writeFileSync(
      tracePreload,
      [
        `import { writeFileSync } from "node:fs";`,
        `const out = process.env.NIWA_TRACE_FILE!;`,
        `const seen: string[] = [];`,
        `Bun.plugin({ name: "trace", setup(b) { b.onResolve({ filter: /.*/ }, (a) => { seen.push(a.path); return null; }); } });`,
        `process.on("exit", () => { writeFileSync(out, [...new Set([...Object.keys(require.cache), ...seen])].join("\\n") + "\\n"); });`,
        "",
      ].join("\n"),
    );
    const downHome = join(sandboxDir, ".down-home");
    mkdirSync(downHome, { recursive: true });
    const fastCheck = Bun.spawnSync(
      [process.execPath, "--preload", tracePreload, join(installedPkg, "bin", "niwa.ts"), "--home", downHome, "status"],
      {
        cwd: sandboxDir,
        env: { ...process.env, NIWA_TRACE_FILE: traceOut },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    if (fastCheck.exitCode !== 3) {
      throw new Error(`Expected exit code 3 (host down) on fast status, got ${String(fastCheck.exitCode)}: ${fastCheck.stderr.toString()}`);
    }
    const loaded = readFileSync(traceOut, "utf8").split("\n").filter(Boolean);
    if (!loaded.some((p) => p.endsWith("/internal/client/src/lite.ts"))) {
      throw new Error("Fast status path did not load internal/client/src/lite.ts");
    }
    const heavy = loaded.filter(
      (p) =>
        p === "zod" ||
        p.includes("/node_modules/zod") ||
        p.includes("/internal/host/") ||
        p.includes("/internal/web/") ||
        p.includes("/internal/mcp/") ||
        p.includes("/internal/harness-"),
    );
    if (heavy.length > 0) {
      throw new Error(`Fast status path loaded forbidden heavy modules: ${heavy.join(", ")}`);
    }

    // 4. Runtime import smoke + Cockpit shared-module parity + live workflow.check smoke
    const runtimeScript = join(sandboxDir, "verify-runtime.ts");
    writeFileSync(
      runtimeScript,
      `
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  HarnessInstanceRegistry,
  HarnessKindRegistry,
  compose,
  createNiwa,
  defaultComposition,
  niwaMcpProfile,
} from "@niwa-labs/niwa";
import { action, grant, allow } from "@niwa-labs/niwa/core";
import { openJournal } from "@niwa-labs/niwa/core/journal";
import { plugin } from "@niwa-labs/niwa/plugin";
import { connect } from "@niwa-labs/niwa/client";
import { connectLite, livingHolderPid } from "@niwa-labs/niwa/client/lite";
import { cockpitApp } from "@niwa-labs/niwa/cockpit";
import { SURFACE_SOURCE } from "@niwa-labs/niwa/surface/contract";
import { tempHome } from "@niwa-labs/niwa/testing";
import { TaskDone } from "@niwa-labs/niwa/tasks/records";
import { SessionStarted } from "@niwa-labs/niwa/sessions/records";
import { runScheduledTurn } from "@niwa-labs/niwa/flow";
import { decide } from "@niwa-labs/niwa/decision/flow";
import { SCRIPT_ABI } from "@niwa-labs/niwa/script";
import { serveWeb } from "@niwa-labs/niwa/web";

assert.equal(typeof action, "function");
assert.equal(typeof grant, "function");
assert.equal(typeof allow, "function");
assert.equal(typeof openJournal, "function");
assert.equal(typeof plugin, "function");
assert.equal(typeof connect, "function");
assert.equal(typeof connectLite, "function");
assert.equal(typeof livingHolderPid, "function");
assert.equal(typeof SURFACE_SOURCE, "object");
assert.equal(typeof tempHome, "function");
assert.equal(typeof TaskDone, "object");
assert.equal(typeof SessionStarted, "object");
assert.equal(typeof runScheduledTurn, "function");
assert.equal(typeof decide, "function");
assert.equal(typeof SCRIPT_ABI, "number");
assert.equal(typeof serveWeb, "function");

// Private internals must NOT be resolvable as public subpaths
let leakedHost = false;
try {
  await import("@niwa-labs/niwa/host" as string);
  leakedHost = true;
} catch {}
assert.equal(leakedHost, false, "@niwa-labs/niwa/host must not be publicly exported");

// Verify niwaMcpProfile resolves the installed package root + node_modules cleanly
const mcpProfile = niwaMcpProfile({});
assert.ok(Array.isArray(mcpProfile.read) && mcpProfile.read.length >= 2, "niwaMcpProfile must grant installed package + node_modules");
assert.ok(mcpProfile.read.some((p) => p.endsWith("/node_modules/@niwa-labs/niwa")), "niwaMcpProfile must include installed package root");
assert.ok(mcpProfile.read.every((p) => existsSync(p)), "Every niwaMcpProfile read root must exist on disk");

// Verify prebuilt Cockpit app serves shared module aliases pointing to identical chunk URLs
const app = await cockpitApp();
assert.ok(existsSync(join(app.root, ".vite", "manifest.json")));
assert.equal(app.imports["@niwa-labs/ui"], app.imports["@niwa-labs/niwa/ui"]);
assert.equal(app.imports["@niwa-labs/ui-kit"], app.imports["@niwa-labs/niwa/ui-kit"]);
assert.equal(app.imports["@niwa-labs/surface/contract"], app.imports["@niwa-labs/niwa/surface/contract"]);
assert.ok(app.imports["@niwa-labs/niwa/ui"]?.startsWith("/assets/"));

// Verify host + workflow.check against a user script importing @niwa-labs/niwa/*
const homeDir = join(process.cwd(), ".host-home");
mkdirSync(homeDir, { recursive: true });
const kinds = new HarnessKindRegistry();
const harnesses = new HarnessInstanceRegistry(kinds);
const host = createNiwa({ home: homeDir });
host.use(...compose([defaultComposition({ home: homeDir, harnesses })]));
await host.serve();
try {
  const wfFile = join(process.cwd(), "sample-workflow.ts");
  writeFileSync(
    wfFile,
    [
      'import { z } from "zod";',
      'import type { ScriptApi } from "@niwa-labs/niwa/script";',
      'import { TaskDone } from "@niwa-labs/niwa/tasks/records";',
      'declare const workflow: ScriptApi["workflow"];',
      'export default workflow({ description: "verify", uses: ["task.list"], output: z.object({ ok: z.boolean(), type: z.string() }) }, async () => ({ ok: true, type: TaskDone.name }));',
      "",
    ].join("\\n"),
  );
  const report = await host.call("workflow.check", { file: wfFile }) as { ok: boolean; errors: unknown[] };
  assert.equal(report.ok, true, "workflow.check failed: " + JSON.stringify(report.errors));
  const registered = await host.call("workflow.register", { file: wfFile }) as { id: string };
  const started = await host.call("workflow.start", { id: registered.id }) as { run: string };
  const waited = await host.call("workflow.wait", { run: started.run, timeoutMs: 30_000 }) as { outcome?: { status?: string; result?: { ok?: boolean; type?: string } } };
  assert.equal(waited.outcome?.status, "done", "stored workflow failed: " + JSON.stringify(waited));
  assert.equal(waited.outcome?.result?.ok, true);
  assert.equal(waited.outcome?.result?.type, TaskDone.name);
} finally {
  await host.close();
}

console.log("runtime-verify ok");
`,
    );
    const runtimeOut = runSync([process.execPath, runtimeScript], { cwd: sandboxDir, timeout: 120_000 });
    if (!runtimeOut.includes("runtime-verify ok")) {
      throw new Error(`Unexpected runtime verify output: ${runtimeOut}`);
    }

    // 5. Dual TypeScript consumer verification (preset + standard bun init config)
    const consumerFile = join(sandboxDir, "consumer-types.ts");
    writeFileSync(
      consumerFile,
      `
import { compose, defaultComposition } from "@niwa-labs/niwa";
import type { ActionName, Grant } from "@niwa-labs/niwa/core";
import { plugin, type Plugin } from "@niwa-labs/niwa/plugin";
import { connect } from "@niwa-labs/niwa/client";
import { connectLite } from "@niwa-labs/niwa/client/lite";
import { cockpitApp } from "@niwa-labs/niwa/cockpit";
import { TaskDone } from "@niwa-labs/niwa/tasks/records";
import { SURFACE_SOURCE } from "@niwa-labs/niwa/surface/contract";
import { tempHome } from "@niwa-labs/niwa/testing";

export const sample: Plugin = plugin("verify", () => {});
export const refs = { compose, defaultComposition, connect, connectLite, cockpitApp, TaskDone, SURFACE_SOURCE, tempHome };
export type SampleTypes = { action: ActionName; grant: Grant };
`,
    );

    const tscBin = join(sandboxDir, "node_modules", ".bin", "tsc");

    // 5a. Consumer extending `@niwa-labs/niwa/tsconfig`
    writeFileSync(
      join(sandboxDir, "tsconfig.preset.json"),
      JSON.stringify({ extends: "@niwa-labs/niwa/tsconfig", include: ["consumer-types.ts"] }, null, 2) + "\n",
    );
    runSync([tscBin, "--noEmit", "-p", "tsconfig.preset.json"], { cwd: sandboxDir });

    // 5b. Standard `bun init` consumer config
    writeFileSync(
      join(sandboxDir, "tsconfig.buninit.json"),
      JSON.stringify(
        {
          compilerOptions: {
            lib: ["ESNext"],
            target: "ESNext",
            module: "Preserve",
            moduleDetection: "force",
            allowJs: true,
            moduleResolution: "bundler",
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            noEmit: true,
            strict: true,
            skipLibCheck: true,
          },
          include: ["consumer-types.ts"],
        },
        null,
        2,
      ) + "\n",
    );
    runSync([tscBin, "--noEmit", "-p", "tsconfig.buninit.json"], { cwd: sandboxDir });

    console.log(`Verified ${entry.archive} cleanly (CLI, MCP, fast-path, Cockpit, workflow.check, dual tsc)`);
  } finally {
    rmSync(sandboxDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [releaseDirArg] = process.argv.slice(2);
  if (!releaseDirArg) {
    console.error("Usage: bun scripts/verify-release.ts <releaseDir>");
    process.exit(2);
  }
  await verifyNiwaRelease(releaseDirArg);
}
