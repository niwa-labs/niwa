// `niwa serve` pins host modules before importing a composition so compositions and external
// plugins that sit beside a competing node_modules/ tree share the running host's single copies
// of `niwa`, `@niwa-labs/core`, `@niwa-labs/core/journal`, and `zod`.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { connect, tokenOf } from "@niwa-labs/client";
import { actionName } from "@niwa-labs/core";
import { tempHome } from "@niwa-labs/testing";

const NIWA_BIN = realpathSync(resolve(dirname(import.meta.path), "..", "bin", "niwa.ts"));

async function waitForClient(home: string, child: Bun.Subprocess): Promise<Awaited<ReturnType<typeof connect>>> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`niwa serve exited early with code ${String(child.exitCode)}`);
    }
    const token = tokenOf(home);
    if (token !== undefined) {
      try {
        return await connect({ home, id: "serve-pin-test", token });
      } catch {
        // Host socket is still coming up.
      }
    }
    await Bun.sleep(50);
  }
  throw new Error("timed out waiting for niwa serve to answer");
}

test("niwa serve pins host modules before loading a composition next to competing node_modules", async () => {
  const home = await tempHome();
  const compDir = mkdtempSync(join(tmpdir(), "niwa-serve-pin-"));

  // Competing fake host packages beside the composition.
  const fakeCoreDir = join(compDir, "node_modules", "@niwa-labs", "core");
  mkdirSync(fakeCoreDir, { recursive: true });
  writeFileSync(
    join(fakeCoreDir, "package.json"),
    JSON.stringify({ name: "@niwa-labs/core", type: "module", exports: { ".": "./index.ts", "./journal": "./journal.ts" } }),
  );
  writeFileSync(join(fakeCoreDir, "index.ts"), `export class DeniedError extends Error { readonly fake = true; }\n`);
  writeFileSync(join(fakeCoreDir, "journal.ts"), `export function openJournal() { return "fake"; }\n`);

  const fakeNiwaDir = join(compDir, "node_modules", "niwa");
  mkdirSync(fakeNiwaDir, { recursive: true });
  writeFileSync(
    join(fakeNiwaDir, "package.json"),
    JSON.stringify({ name: "niwa", type: "module", exports: { ".": "./index.ts" } }),
  );
  writeFileSync(join(fakeNiwaDir, "index.ts"), `export const fakeNiwa = true;\n`);

  const fakeZodDir = join(compDir, "node_modules", "zod");
  mkdirSync(fakeZodDir, { recursive: true });
  writeFileSync(join(fakeZodDir, "package.json"), JSON.stringify({ name: "zod", type: "module", main: "./index.js" }));
  writeFileSync(join(fakeZodDir, "index.js"), `export const z = { fake: true }; export default z;\n`);

  // External plugin package outside niwa/packages/ that resolves from compDir/node_modules/.
  const extDir = join(compDir, "node_modules", "@niwa-labs", "external-serve-plugin");
  mkdirSync(extDir, { recursive: true });
  writeFileSync(
    join(extDir, "package.json"),
    JSON.stringify({ name: "@niwa-labs/external-serve-plugin", type: "module", exports: { ".": "./index.ts" } }),
  );
  writeFileSync(
    join(extDir, "index.ts"),
    [
      `import { DeniedError, action, actionName, grantId } from "@niwa-labs/core";`,
      `import { plugin } from "@niwa-labs/plugin";`,
      `import { z } from "zod";`,
      ``,
      `export const ExternalDeniedError = DeniedError;`,
      `export function externalPlugin() {`,
      `  return plugin("external-serve", (api) => {`,
      `    api.action(action(actionName("ext.deny"), {`,
      `      description: "Throws DeniedError with details to verify host native instanceof",`,
      `      input: z.object({}),`,
      `      output: z.object({}),`,
      `      recovery: "repeat",`,
      `      effect: "read",`,
      `      world: "niwa",`,
      `      run() {`,
      `        throw new DeniedError("refused by external plugin", { grant: grantId("g-ext"), missing: "call:ext.deny" });`,
      `      },`,
      `    }));`,
      `  });`,
      `}`,
      "",
    ].join("\n"),
  );

  const compFile = join(compDir, "host.ts");
  writeFileSync(
    compFile,
    [
      `import { CatchableError, DeniedError, RecordRefused, StepCancelled, action, actionName } from "@niwa-labs/core";`,
      `import { openJournal } from "@niwa-labs/core/journal";`,
      `import { DeniedError as NiwaDeniedError, plugin } from "niwa";`,
      `import { ExternalDeniedError, externalPlugin } from "@niwa-labs/external-serve-plugin";`,
      `import defZ, { z } from "zod";`,
      ``,
      `const probe = plugin("serve-probe", (api) => {`,
      `  api.action(action(actionName("probe.identity"), {`,
      `    description: "Verifies single-copy module identity across niwa, core, journal, zod, and external plugin",`,
      `    input: z.object({}),`,
      `    output: z.object({`,
      `      niwaMatchesCore: z.boolean(),`,
      `      externalMatchesCore: z.boolean(),`,
      `      hasRealJournal: z.boolean(),`,
      `      zodDefaultMatchesNamed: z.boolean(),`,
      `      catchableNotSubclass: z.boolean(),`,
      `    }),`,
      `    recovery: "repeat",`,
      `    effect: "read",`,
      `    world: "niwa",`,
      `    run() {`,
      `      const base = new CatchableError("base");`,
      `      return {`,
      `        niwaMatchesCore: NiwaDeniedError === DeniedError,`,
      `        externalMatchesCore: ExternalDeniedError === DeniedError,`,
      `        hasRealJournal: typeof openJournal === "function" && openJournal.length >= 1,`,
      `        zodDefaultMatchesNamed: defZ === z && typeof z.object === "function",`,
      `        catchableNotSubclass: !(base instanceof RecordRefused) && !(base instanceof StepCancelled),`,
      `      };`,
      `    },`,
      `  }));`,
      `});`,
      ``,
      `export default [probe, externalPlugin()];`,
      "",
    ].join("\n"),
  );

  const child = Bun.spawn([process.execPath, NIWA_BIN, "--home", home.path, "serve", compFile], {
    cwd: compDir,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let client: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    client = await waitForClient(home.path, child);

    const identity = await client.call(actionName("probe.identity"), {});
    expect(identity).toEqual({
      niwaMatchesCore: true,
      externalMatchesCore: true,
      hasRealJournal: true,
      zodDefaultMatchesNamed: true,
      catchableNotSubclass: true,
    });

    // The server only attaches `denied` details on the wire when `error instanceof DeniedError`
    // is natively true in the running host process.
    let deniedError: unknown;
    try {
      await client.call(actionName("ext.deny"), {});
    } catch (error) {
      deniedError = error;
    }
    expect(deniedError).toBeInstanceOf(Error);
    expect((deniedError as { code?: unknown }).code).toBe("Denied");
    expect((deniedError as { denied?: unknown }).denied).toEqual({
      grant: "g-ext",
      missing: "call:ext.deny",
    });
  } catch (error) {
    child.kill("SIGTERM");
    const stderr = await new Response(child.stderr).text().catch(() => "");
    const stdout = await new Response(child.stdout).text().catch(() => "");
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`,
    );
  } finally {
    await client?.close().catch(() => undefined);
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await child.exited;
    }
    await home.cleanup();
    rmSync(compDir, { recursive: true, force: true });
  }
}, 30_000);
