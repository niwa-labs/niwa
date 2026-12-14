// Single-copy module pinning: compositions and dynamically installed plugins that sit beside a
// competing node_modules/ tree still receive the running host's exact module instances, while
// external packages outside the host's packages/ directory resolve normally.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  CatchableError,
  DeniedError,
  RecordRefused,
  StepCancelled,
  actionName,
  grantId,
} from "@niwa-labs/core";
import { createNiwa, discoverHostModules, pinHostModules } from "@niwa-labs/host";
import { plugin } from "@niwa-labs/plugin";
import { connectAsOwner, tempHome } from "@niwa-labs/testing";

const WORKSPACE_ROOT = realpathSync(resolve(dirname(import.meta.path), "..", "..", ".."));
const MODULE_PIN_PATH = realpathSync(resolve(dirname(import.meta.path), "..", "src", "module-pin.ts"));
const CORE_INDEX_PATH = realpathSync(resolve(WORKSPACE_ROOT, "packages", "core", "src", "index.ts"));
const CORE_JOURNAL_PATH = realpathSync(resolve(WORKSPACE_ROOT, "packages", "core", "src", "journal.ts"));

function writeFakeCompetingTree(root: string): { consumerPath: string } {
  // Competing fake @niwa-labs/core with root + ./journal subpath exports.
  const fakeCoreDir = join(root, "node_modules", "@niwa-labs", "core");
  mkdirSync(fakeCoreDir, { recursive: true });
  writeFileSync(
    join(fakeCoreDir, "package.json"),
    JSON.stringify({
      name: "@niwa-labs/core",
      type: "module",
      exports: { ".": "./index.ts", "./journal": "./journal.ts" },
    }),
  );
  writeFileSync(
    join(fakeCoreDir, "index.ts"),
    [
      `export class DeniedError extends Error { readonly fake = true; }`,
      `export class CatchableError extends Error { readonly fake = true; }`,
      `export class RecordRefused extends CatchableError { readonly fake = true; }`,
      `export class StepCancelled extends CatchableError { readonly fake = true; }`,
      `export const FAKE_CORE = true;`,
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(fakeCoreDir, "journal.ts"),
    `export function openJournal() { return "fake-journal"; }\n`,
  );

  // Competing fake zod.
  const fakeZodDir = join(root, "node_modules", "zod");
  mkdirSync(fakeZodDir, { recursive: true });
  writeFileSync(
    join(fakeZodDir, "package.json"),
    JSON.stringify({ name: "zod", type: "module", main: "./index.js" }),
  );
  writeFileSync(
    join(fakeZodDir, "index.js"),
    `export const z = { fakeZod: true }; export default z;\n`,
  );

  // Competing fake niwa.
  const fakeNiwaDir = join(root, "node_modules", "niwa");
  mkdirSync(fakeNiwaDir, { recursive: true });
  writeFileSync(
    join(fakeNiwaDir, "package.json"),
    JSON.stringify({ name: "niwa", type: "module", exports: { ".": "./index.ts" } }),
  );
  writeFileSync(
    join(fakeNiwaDir, "index.ts"),
    `export class DeniedError extends Error { readonly fake = true; }\n`,
  );

  // External package outside niwa/packages/ (must still resolve from root/node_modules/, while
  // its transitive imports of @niwa-labs/core and zod resolve to the pinned host instances).
  const externalDir = join(root, "node_modules", "@niwa-labs", "external-test-plugin");
  mkdirSync(externalDir, { recursive: true });
  writeFileSync(
    join(externalDir, "package.json"),
    JSON.stringify({ name: "@niwa-labs/external-test-plugin", type: "module", exports: { ".": "./index.ts" } }),
  );
  writeFileSync(
    join(externalDir, "index.ts"),
    [
      `import { DeniedError, CatchableError } from "@niwa-labs/core";`,
      `import { z } from "zod";`,
      `export const marker = "external-ok";`,
      `export const ExternalDeniedError = DeniedError;`,
      `export const ExternalCatchableError = CatchableError;`,
      `export const externalZ = z;`,
      `export default "external-default";`,
      "",
    ].join("\n"),
  );

  const consumerPath = join(root, "consumer.ts");
  writeFileSync(
    consumerPath,
    [
      `import { createRequire } from "node:module";`,
      `import { CatchableError, DeniedError, RecordRefused, StepCancelled } from "@niwa-labs/core";`,
      `import { openJournal } from "@niwa-labs/core/journal";`,
      `import { DeniedError as NiwaDeniedError } from "niwa";`,
      `import defZ, { z } from "zod";`,
      `import externalDefault, {`,
      `  ExternalCatchableError,`,
      `  ExternalDeniedError,`,
      `  externalZ,`,
      `  marker as externalMarker,`,
      `} from "@niwa-labs/external-test-plugin";`,
      ``,
      `export class LoadedCatchableSub extends CatchableError {`,
      `  override name = "LoadedCatchableSub";`,
      `}`,
      `const req = createRequire(import.meta.url);`,
      `export const cjsZ = (req("zod") as { z: unknown }).z;`,
      `export {`,
      `  CatchableError,`,
      `  DeniedError,`,
      `  NiwaDeniedError,`,
      `  RecordRefused,`,
      `  StepCancelled,`,
      `  openJournal,`,
      `  defZ,`,
      `  z,`,
      `  externalDefault,`,
      `  ExternalCatchableError,`,
      `  ExternalDeniedError,`,
      `  externalZ,`,
      `  externalMarker,`,
      `};`,
      "",
    ].join("\n"),
  );

  return { consumerPath };
}

test("discoverHostModules maps workspace JS/TS exports, niwa alias, and zod while skipping non-JS assets and external packages", () => {
  const discovered = discoverHostModules();

  expect(discovered.get("@niwa-labs/core")).toBe(CORE_INDEX_PATH);
  expect(discovered.get("@niwa-labs/core/journal")).toBe(CORE_JOURNAL_PATH);
  expect(discovered.get("@niwa-labs/host")).toBe(realpathSync(resolve(WORKSPACE_ROOT, "packages", "host", "src", "index.ts")));
  expect(discovered.get("@niwa-labs/sessions/records")).toBe(realpathSync(resolve(WORKSPACE_ROOT, "packages", "sessions", "src", "records-entry.ts")));
  expect(discovered.get("@niwa-labs/sessions/ui")).toBe(realpathSync(resolve(WORKSPACE_ROOT, "packages", "sessions", "src", "ui", "index.tsx")));
  expect(discovered.get("@niwa-labs/sessions/surface")).toBe(realpathSync(resolve(WORKSPACE_ROOT, "packages", "sessions", "src", "surface.ts")));
  expect(discovered.get("@niwa-labs/surface/contract")).toBe(realpathSync(resolve(WORKSPACE_ROOT, "packages", "surface", "src", "contract.ts")));
  expect(discovered.get("@niwa-labs/surface/encoders")).toBe(realpathSync(resolve(WORKSPACE_ROOT, "packages", "surface", "src", "encoders.ts")));
  expect(discovered.get("@niwa-labs/sandbox/profiles")).toBe(realpathSync(resolve(WORKSPACE_ROOT, "packages", "sandbox", "src", "profiles.ts")));
  expect(discovered.get("@niwa-labs/script/api")).toBe(realpathSync(resolve(WORKSPACE_ROOT, "packages", "script", "src", "script-api.ts")));
  expect(discovered.get("@niwa-labs/harness-mcode/shared")).toBe(realpathSync(resolve(WORKSPACE_ROOT, "packages", "harness-mcode", "src", "shared.ts")));
  expect(discovered.get("@niwa-labs/history/flow")).toBe(realpathSync(resolve(WORKSPACE_ROOT, "packages", "history", "src", "flow.ts")));
  expect(discovered.get("@niwa-labs/upstream-map/cli")).toBe(realpathSync(resolve(WORKSPACE_ROOT, "packages", "upstream-map", "src", "cli.ts")));
  expect(discovered.get("@niwa-labs/niwa")).toBe(realpathSync(resolve(WORKSPACE_ROOT, "packages", "niwa", "src", "index.ts")));
  expect(discovered.get("niwa")).toBe(discovered.get("@niwa-labs/niwa"));
  expect(discovered.get("zod")).toBeDefined();

  // Non-JS asset exports are skipped, while the package root stays pinned.
  expect(discovered.get("@niwa-labs/ui-kit")).toBe(realpathSync(resolve(WORKSPACE_ROOT, "packages", "ui-kit", "src", "index.ts")));
  expect(discovered.has("@niwa-labs/ui-kit/theme.css")).toBe(false);

  // External packages not in niwa/packages/ must never be pinned.
  for (const external of [
    "@niwa-labs/pstack",
    "@niwa-labs/rin",
    "@niwa-labs/triage",
    "@niwa-labs/memory",
    "@niwa-labs/forge",
    "@niwa-labs/mcode-stack",
  ]) {
    expect(discovered.has(external)).toBe(false);
  }
});

test("pinHostModules prevents dual-module loading against competing node_modules while preserving external packages and default exports", () => {
  const dir = mkdtempSync(join(tmpdir(), "niwa-module-pin-"));
  try {
    const { consumerPath } = writeFakeCompetingTree(dir);

    const probeScript = join(dir, "probe.ts");
    writeFileSync(
      probeScript,
      [
        `import { CatchableError as HostCatchableError, DeniedError as HostDeniedError } from ${JSON.stringify(CORE_INDEX_PATH)};`,
        `import { openJournal as HostOpenJournal } from ${JSON.stringify(CORE_JOURNAL_PATH)};`,
        `import { pinHostModules } from ${JSON.stringify(MODULE_PIN_PATH)};`,
        `const hostZodPath = Bun.resolveSync("zod", ${JSON.stringify(dirname(MODULE_PIN_PATH))});`,
        `const { z: HostZ } = await import(hostZodPath);`,
        ``,
        `if (process.env.PIN === "1") {`,
        `  // Calling twice verifies idempotency.`,
        `  pinHostModules();`,
        `  pinHostModules();`,
        `}`,
        ``,
        `const loaded = await import(${JSON.stringify(consumerPath)});`,
        `const loadedDenied = new loaded.DeniedError("refused");`,
        `const hostDenied = new HostDeniedError("refused");`,
        `const baseCatchable = new HostCatchableError("base");`,
        `const loadedSub = new loaded.LoadedCatchableSub("sub");`,
        ``,
        `console.log(JSON.stringify({`,
        `  deniedSame: loaded.DeniedError === HostDeniedError,`,
        `  niwaDeniedSame: loaded.NiwaDeniedError === HostDeniedError,`,
        `  externalDeniedSame: loaded.ExternalDeniedError === HostDeniedError,`,
        `  externalCatchableSame: loaded.ExternalCatchableError === HostCatchableError,`,
        `  loadedDeniedInstanceofHost: loadedDenied instanceof HostDeniedError,`,
        `  hostDeniedInstanceofLoaded: hostDenied instanceof loaded.DeniedError,`,
        `  baseCatchableInstanceofRefused: baseCatchable instanceof loaded.RecordRefused,`,
        `  baseCatchableInstanceofCancelled: baseCatchable instanceof loaded.StepCancelled,`,
        `  baseCatchableInstanceofLoadedSub: baseCatchable instanceof loaded.LoadedCatchableSub,`,
        `  loadedSubInstanceofHostCatchable: loadedSub instanceof HostCatchableError,`,
        `  openJournalSame: loaded.openJournal === HostOpenJournal,`,
        `  zodNamedSame: loaded.z === HostZ,`,
        `  zodDefaultSame: loaded.defZ === HostZ,`,
        `  zodExternalSame: loaded.externalZ === HostZ,`,
        `  zodCjsSame: loaded.cjsZ === HostZ,`,
        `  externalMarker: loaded.externalMarker,`,
        `  externalDefault: loaded.externalDefault,`,
        `}));`,
        "",
      ].join("\n"),
    );

    // Control run WITHOUT pinHostModules(): competing node_modules/@niwa-labs/core wins and breaks identity.
    const unpinned = Bun.spawnSync([process.execPath, probeScript], {
      cwd: dir,
      env: { ...process.env, PIN: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(unpinned.exitCode).toBe(0);
    const unpinnedResult = JSON.parse(unpinned.stdout.toString().trim()) as Record<string, unknown>;
    expect(unpinnedResult["deniedSame"]).toBe(false);
    expect(unpinnedResult["loadedDeniedInstanceofHost"]).toBe(false);
    expect(unpinnedResult["zodNamedSame"]).toBe(false);

    // Pinned run WITH pinHostModules(): every host module is single-copy, native instanceof works,
    // superclass instances are never misclassified as subclasses, and external packages still load.
    const pinned = Bun.spawnSync([process.execPath, probeScript], {
      cwd: dir,
      env: { ...process.env, PIN: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (pinned.exitCode !== 0) {
      throw new Error(`pinned probe failed:\n${pinned.stderr.toString()}\n${pinned.stdout.toString()}`);
    }
    const pinnedResult = JSON.parse(pinned.stdout.toString().trim()) as Record<string, unknown>;
    expect(pinnedResult).toEqual({
      deniedSame: true,
      niwaDeniedSame: true,
      externalDeniedSame: true,
      externalCatchableSame: true,
      loadedDeniedInstanceofHost: true,
      hostDeniedInstanceofLoaded: true,
      baseCatchableInstanceofRefused: false,
      baseCatchableInstanceofCancelled: false,
      baseCatchableInstanceofLoadedSub: false,
      loadedSubInstanceofHostCatchable: true,
      openJournalSame: true,
      zodNamedSame: true,
      zodDefaultSame: true,
      zodExternalSame: true,
      zodCjsSame: true,
      externalMarker: "external-ok",
      externalDefault: "external-default",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pinHostModules preserves both default and named exports for pinned workspace packages", () => {
  const dir = mkdtempSync(join(tmpdir(), "niwa-pin-exports-"));
  try {
    const ws = join(dir, "workspace");
    const pkgDir = join(ws, "packages", "dual-export");
    mkdirSync(join(pkgDir, "src"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "@niwa-labs/dual-export",
        type: "module",
        exports: {
          ".": { bun: "./src/index.ts", default: "./src/index.ts" },
          "./default-only": "./src/default-only.ts",
          "./style.css": "./src/style.css",
          "./types": "./src/types.d.ts",
        },
      }),
    );
    writeFileSync(join(pkgDir, "src", "index.ts"), `export const named = "host-named"; export default { tag: "host-default" };\n`);
    writeFileSync(join(pkgDir, "src", "default-only.ts"), `export default function onlyDefault() { return "host-only"; }\n`);
    writeFileSync(join(pkgDir, "src", "style.css"), `body { color: black; }\n`);
    writeFileSync(join(pkgDir, "src", "types.d.ts"), `export type Foo = string;\n`);

    const discovered = discoverHostModules(ws);
    expect(discovered.has("@niwa-labs/dual-export")).toBe(true);
    expect(discovered.has("@niwa-labs/dual-export/default-only")).toBe(true);
    expect(discovered.has("@niwa-labs/dual-export/style.css")).toBe(false);
    expect(discovered.has("@niwa-labs/dual-export/types")).toBe(false);

    // Competing fake copy beside consumer.
    const consumerDir = join(dir, "consumer");
    const fakePkgDir = join(consumerDir, "node_modules", "@niwa-labs", "dual-export");
    mkdirSync(fakePkgDir, { recursive: true });
    writeFileSync(
      join(fakePkgDir, "package.json"),
      JSON.stringify({
        name: "@niwa-labs/dual-export",
        type: "module",
        exports: { ".": "./index.ts", "./default-only": "./default-only.ts" },
      }),
    );
    writeFileSync(join(fakePkgDir, "index.ts"), `export const named = "fake-named"; export default { tag: "fake-default" };\n`);
    writeFileSync(join(fakePkgDir, "default-only.ts"), `export default function onlyDefault() { return "fake-only"; }\n`);

    const consumerFile = join(consumerDir, "use.ts");
    writeFileSync(
      consumerFile,
      [
        `import defVal, { named } from "@niwa-labs/dual-export";`,
        `import onlyDefault from "@niwa-labs/dual-export/default-only";`,
        `export { defVal, named, onlyDefault };`,
        "",
      ].join("\n"),
    );

    const runner = join(dir, "run.ts");
    writeFileSync(
      runner,
      [
        `import { pinHostModules } from ${JSON.stringify(MODULE_PIN_PATH)};`,
        `import hostDefault, { named as hostNamed } from ${JSON.stringify(join(pkgDir, "src", "index.ts"))};`,
        `import hostOnlyDefault from ${JSON.stringify(join(pkgDir, "src", "default-only.ts"))};`,
        `pinHostModules(${JSON.stringify(ws)});`,
        `const loaded = await import(${JSON.stringify(consumerFile)});`,
        `console.log(JSON.stringify({`,
        `  named: loaded.named,`,
        `  namedSame: loaded.named === hostNamed,`,
        `  defaultSame: loaded.defVal === hostDefault,`,
        `  onlyDefaultSame: loaded.onlyDefault === hostOnlyDefault,`,
        `  onlyDefaultResult: loaded.onlyDefault(),`,
        `}));`,
        "",
      ].join("\n"),
    );

    const result = Bun.spawnSync([process.execPath, runner], { cwd: consumerDir, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) {
      throw new Error(`dual-export probe failed:\n${result.stderr.toString()}\n${result.stdout.toString()}`);
    }
    expect(JSON.parse(result.stdout.toString().trim())).toEqual({
      named: "host-named",
      namedSame: true,
      defaultSame: true,
      onlyDefaultSame: true,
      onlyDefaultResult: "host-only",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plugin.install pins host modules before importing a dynamic plugin next to competing node_modules", async () => {
  const home = await tempHome();
  const pluginDir = mkdtempSync(join(tmpdir(), "niwa-dyn-plugin-"));
  const niwa = createNiwa({ home: home.path });
  niwa.use(plugin("base", () => {}));
  await niwa.serve();
  const owner = await connectAsOwner(home.path);
  try {
    // Competing fake @niwa-labs/core beside the dynamic plugin file.
    const fakeCoreDir = join(pluginDir, "node_modules", "@niwa-labs", "core");
    mkdirSync(fakeCoreDir, { recursive: true });
    writeFileSync(
      join(fakeCoreDir, "package.json"),
      JSON.stringify({ name: "@niwa-labs/core", type: "module", exports: { ".": "./index.ts" } }),
    );
    writeFileSync(
      join(fakeCoreDir, "index.ts"),
      [
        `export class DeniedError extends Error { override name = "Denied"; readonly code = "Denied"; readonly fake = true; }`,
        `export function action() { throw new Error("fake action"); }`,
        `export function actionName(s: string) { return s; }`,
        `export function grantId(s: string) { return s; }`,
        "",
      ].join("\n"),
    );

    const pluginFile = join(pluginDir, "pinned-plugin.ts");
    writeFileSync(
      pluginFile,
      [
        `import { DeniedError, action, actionName, grantId } from "@niwa-labs/core";`,
        `import { plugin } from "@niwa-labs/plugin";`,
        `import { z } from "zod";`,
        ``,
        `export default plugin("pinned-dyn", (api) => {`,
        `  api.action(action(actionName("pinned.deny"), {`,
        `    description: "Throws a DeniedError imported from @niwa-labs/core",`,
        `    input: z.object({}),`,
        `    output: z.object({}),`,
        `    recovery: "repeat",`,
        `    effect: "read",`,
        `    world: "niwa",`,
        `    run() {`,
        `      throw new DeniedError("blocked dynamically", { grant: grantId("g-dyn"), missing: "call:pinned.deny" });`,
        `    },`,
        `  }));`,
        `}, { version: "1.0.0" });`,
        "",
      ].join("\n"),
    );

    await owner.call(actionName("plugin.install"), { plugin: "pinned-dyn", module: pluginFile });

    // Calling directly on the host proves native `instanceof DeniedError` without Symbol.for.
    let caught: unknown;
    try {
      await niwa.call(actionName("pinned.deny"), {});
    } catch (error) {
      caught = error;
    }
    expect(caught instanceof DeniedError).toBe(true);
    expect(caught instanceof CatchableError).toBe(false);
    expect((caught as DeniedError).denied).toEqual({
      grant: grantId("g-dyn"),
      missing: "call:pinned.deny",
    });

    // Also verify base CatchableError is not an instance of its subclasses in the same process.
    const base = new CatchableError("base");
    expect(base instanceof RecordRefused).toBe(false);
    expect(base instanceof StepCancelled).toBe(false);
  } finally {
    await owner.close();
    await niwa.close();
    await home.cleanup();
    rmSync(pluginDir, { recursive: true, force: true });
  }
});
