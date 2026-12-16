
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NOTICE_ASSET } from "../scripts/third-party-notices.ts";
import { ARTIFACT, BUILD_SOURCES, buildCockpit, cockpitApp, fingerprint, importsOf, PACKAGE_ROOT, SHARED_MODULES } from "../src/index.ts";
import { parseSearch, stringifySearch } from "../src/router.tsx";
import { entryName } from "../src/shared-modules.ts";
import { fetching, json } from "./support.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(): string {
  const made = mkdtempSync(join(tmpdir(), "niwa-cockpit-"));
  folders.push(made);
  return made;
}

function manifestOf(root: string, entries: Record<string, { file: string; name: string; isEntry: boolean }>): void {
  mkdirSync(join(root, ".vite"), { recursive: true });
  writeFileSync(join(root, ".vite", "manifest.json"), JSON.stringify(entries));
}

test("the query of a page is read as strings and written back", () => {
  expect(parseSearch("?n=1&tab=plan")).toEqual({ n: "1", tab: "plan" });
  expect(stringifySearch({ n: 1, tab: "plan", gone: undefined })).toBe("?n=1&tab=plan");
  expect(stringifySearch({})).toBe("");
});

test("the import map names each shared module by the entry that serves it", () => {
  const root = folder();
  expect(importsOf(root)).toBeUndefined();
  const manifest = Object.fromEntries(SHARED_MODULES.map((one) => [one.name, { file: `assets/${entryName(one.name)}-abc.js`, name: entryName(one.name), isEntry: true }]));
  manifestOf(root, manifest);
  const imports = importsOf(root);
  const expectedImportKeys = SHARED_MODULES.flatMap((one) => [one.name, ...(one.aliases ?? [])]).sort();
  expect(Object.keys(imports ?? {}).sort()).toEqual(expectedImportKeys);
  expect(imports?.react).toBe("/assets/shared-react-abc.js");
  expect(imports?.["@niwa-labs/niwa/ui"]).toBe(imports?.["@niwa-labs/ui"]);
  expect(imports?.["@niwa-labs/niwa/ui-kit"]).toBe(imports?.["@niwa-labs/ui-kit"]);
  expect(imports?.["@niwa-labs/niwa/surface/contract"]).toBe(imports?.["@niwa-labs/surface/contract"]);

  // A build that lacks one of the shared modules is no app: a module would fail to import it.
  const { zod: _left, ...fewer } = manifest as Record<string, never>;
  manifestOf(root, fewer);
  expect(importsOf(root)).toBeUndefined();
});

/** A builder that makes the smallest app that names every shared module, and counts its builds. */
function fakeBuilder(): { builder: (outDir: string) => Promise<void>; built: string[] } {
  const built: string[] = [];
  return {
    built,
    builder: async (outDir) => {
      built.push(outDir);
      mkdirSync(join(outDir, "assets"), { recursive: true });
      writeFileSync(join(outDir, "index.html"), `<html>${String(built.length)}</html>`);
      writeFileSync(join(outDir, "assets", "app.js"), `// build ${String(built.length)}`);
      manifestOf(
        outDir,
        Object.fromEntries(SHARED_MODULES.map((one) => [one.name, { file: `assets/${entryName(one.name)}-${String(built.length)}.js`, name: entryName(one.name), isEntry: true }])),
      );
    },
  };
}

test("the name of a state of the sources follows their content, not when they were written", () => {
  const source = folder();
  writeFileSync(join(source, "page.tsx"), "export {}");
  const before = fingerprint([source]);
  utimesSync(join(source, "page.tsx"), new Date(2030, 0, 1), new Date(2030, 0, 1));
  expect(fingerprint([source])).toBe(before);
  writeFileSync(join(source, "page.tsx"), "export const a = 1");
  expect(fingerprint([source])).not.toBe(before);
  writeFileSync(join(source, "other.tsx"), "");
  expect(fingerprint([source])).not.toBe(fingerprint([folder()]));
});

test("the app is also built from every folder its stylesheet scans for the classes of the plugins' pages", () => {
  const packages = join(PACKAGE_ROOT, "..");
  const scanned = readdirSync(packages)
    .map((name) => join(packages, name, "src", "ui"))
    .filter((path) => existsSync(path));
  expect(scanned.length).toBeGreaterThan(0);
  const named = BUILD_SOURCES.map((source) => source.replace(/\/+$/, ""));
  for (const path of scanned) expect(named, path).toContain(path);
});

test("a checkout builds the app once for a state of its sources, and a change of the sources is a build of its own that leaves the old one alone", async () => {
  const sources = folder();
  const builds = folder();
  writeFileSync(join(sources, "page.tsx"), "export {}");
  const made = fakeBuilder();
  const options = { builds, sources: [sources], builder: made.builder };

  const first = await cockpitApp(options);
  expect(made.built).toHaveLength(1);
  expect(first.root.startsWith(builds)).toBe(true);
  expect((await cockpitApp(options)).root).toBe(first.root);
  expect(made.built).toHaveLength(1);

  // A server that started with the first build keeps its files while the sources change and another server starts.
  writeFileSync(join(sources, "page.tsx"), "export const changed = true");
  const second = await cockpitApp(options);
  expect(made.built).toHaveLength(2);
  expect(second.root).not.toBe(first.root);
  expect(second.imports.react).not.toBe(first.imports.react);
  expect(readFileSync(join(first.root, "assets", "app.js"), "utf8")).toBe("// build 1");
  expect(importsOf(first.root)).toEqual(first.imports);

  // Nothing is left beside the builds that were made, and a build that is asked for again is a folder of its own.
  const forced = await cockpitApp({ ...options, rebuild: true });
  expect(forced.root).not.toBe(second.root);
  expect(readdirSync(builds)).toHaveLength(3);
});

test("a build is moved into place only when it is complete", async () => {
  const sources = folder();
  const builds = folder();
  writeFileSync(join(sources, "page.tsx"), "export {}");
  const incomplete = async (outDir: string) => {
    manifestOf(outDir, {});
  };
  await expect(cockpitApp({ builds, sources: [sources], builder: incomplete })).rejects.toThrow("without every shared module");
  expect(readdirSync(builds)).toEqual([]);
  const failing = async () => {
    throw new Error("the build failed");
  };
  await expect(cockpitApp({ builds, sources: [sources], builder: failing })).rejects.toThrow("the build failed");
  expect(readdirSync(builds)).toEqual([]);
});

test("an installed package serves the app it was packed with, and builds nothing", async () => {
  const installed = folder();
  const artifact = join(installed, "dist", "app");
  await fakeBuilder().builder(artifact);
  expect(existsSync(join(installed, "vite.config.ts"))).toBe(false);
  const never = async () => {
    throw new Error("an installed package has nothing to build from");
  };
  const app = await cockpitApp({ packageRoot: installed, builder: never });
  expect(app.root).toBe(artifact);
  expect(Object.keys(app.imports).sort()).toEqual(SHARED_MODULES.flatMap((one) => [one.name, ...(one.aliases ?? [])]).sort());

  // A package packed without the app says so.
  await expect(cockpitApp({ packageRoot: folder(), builder: never })).rejects.toThrow("was not built");
});

test("preferArtifact uses prebuilt dist/app without invoking Vite even when vite.config.ts exists", async () => {
  const checkout = folder();
  const artifact = join(checkout, "dist", "app");
  writeFileSync(join(checkout, "vite.config.ts"), "export default {};\n");
  await fakeBuilder().builder(artifact);

  const never = async () => {
    throw new Error("preferArtifact must not invoke Vite when dist/app is ready");
  };
  const app = await cockpitApp({ packageRoot: checkout, preferArtifact: true, builder: never });
  expect(app.root).toBe(artifact);
  expect(Object.keys(app.imports).sort()).toEqual(SHARED_MODULES.flatMap((one) => [one.name, ...(one.aliases ?? [])]).sort());

  // When dist/app is missing, preferArtifact falls back to building from sources in a checkout.
  const emptyCheckout = folder();
  const builds = folder();
  const sources = folder();
  writeFileSync(join(emptyCheckout, "vite.config.ts"), "export default {};\n");
  writeFileSync(join(sources, "page.tsx"), "export {};\n");
  const made = fakeBuilder();
  const built = await cockpitApp({
    packageRoot: emptyCheckout,
    preferArtifact: true,
    builds,
    sources: [sources],
    builder: made.builder,
  });
  expect(made.built).toHaveLength(1);
  expect(built.root.startsWith(builds)).toBe(true);
});

test("packing builds the app and ships it, with the entry that serves it and nothing that builds it", () => {
  const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as { files: string[]; scripts: Record<string, string> };
  expect(manifest.scripts.prepack).toBe(manifest.scripts.build);
  expect(manifest.files).toContain("dist/app");
  expect(manifest.files).toContain("src/index.ts");
  expect(manifest.files).not.toContain("vite.config.ts");
  // The app is built where the package ships it from.
  expect(readFileSync(join(PACKAGE_ROOT, "scripts", "build.ts"), "utf8")).toContain("outDir: ARTIFACT");
  expect(ARTIFACT).toBe(join(PACKAGE_ROOT, "dist", "app"));
});

test("the production app carries permission and attribution for its bundled code and assets", async () => {
  const output = folder();
  const buildRun = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { buildCockpit } from ${JSON.stringify(join(PACKAGE_ROOT, "src", "index.ts"))}; await buildCockpit({ outDir: ${JSON.stringify(output)} });`,
    ],
    { cwd: PACKAGE_ROOT, stderr: "pipe" },
  );
  expect(buildRun.exitCode, buildRun.stderr.toString().slice(-1400)).toBe(0);
  const smoke = Bun.spawnSync([process.execPath, join(import.meta.dir,"built-app.mjs"), output], {stderr:"pipe"});
  expect(smoke.exitCode,smoke.stderr.toString().slice(-1400)).toBe(0);
  const assetDir = join(output, "assets");
  const css = readdirSync(assetDir).filter(name => name.endsWith(".css"))
    .map(name => readFileSync(join(assetDir, name), "utf8")).join("\n");
  for (const selector of [".shell-footer", ".cpm-strip", ".cpm-tree", ".cpm-track", ".cpm-forecast", ".nw-code-ln", ".desk-time-bar",
    ".nw-stat-row", ".nw-rin-chat", ".desk-metrics", ".nw-track-horizontal", ".min-h-\\[480px\\]",
    ".space-y-4", ".border-primary", ".break-all", ".w-auto"]) {
    expect(css.includes(selector), selector).toBe(true);
  }
  const report = readFileSync(join(output, NOTICE_ASSET), "utf8");
  const app = await cockpitApp({ root: output });
  expect(app.fontStylesheet).toMatch(/^\/assets\/fonts-.*\.css$/);
  const fonts = readFileSync(join(output, app.fontStylesheet!), "utf8");
  for (const family of ["golos-text", "jetbrains-mono"]) {
    expect(report).toContain("@fontsource-variable/" + family);
    expect(fonts).toContain(family + "-cyrillic-wght-normal");
  }
  expect(report).toContain("## react - ");
  expect(report).toContain("Copyright (c) Meta Platforms, Inc. and affiliates.");
  expect(report).toMatch(/## tailwindcss - .+ \(MIT\)/);
  expect(report).toContain("Copyright (c) Tailwind Labs, Inc.");
  expect(report).toMatch(/## @pierre\/highlights - .+ \(NOTICE\.md\)/);
  expect(report).toMatch(/## @pierre\/theme - .+ \(NOTICE\.md\)/);
  expect(report).toContain("Copyright (c) 2015 - present Microsoft Corporation");
  expect(report).toContain("Copyright (c) 2020 Primer");
  expect(report).not.toMatch(/^Files:.*(?:ada|ahk2|aurora-x|bird2|glsl|hcl|terraform)\.json/m);
  const files = JSON.parse(readFileSync(join(output, ".vite", "manifest.json"), "utf8")) as Record<string, { file: string }>;
  const assets = Object.values(files).map((entry) => entry.file);
  for (const language of ["typescript", "tsx", "javascript", "jsx", "json", "yaml", "shellscript", "python", "diff"]) {
    expect(assets.some((file) => file.startsWith("assets/" + language + "-"))).toBe(true);
  }
  expect(assets.filter((file) =>
    /^assets\/(?:ada|ahk2|aurora-x|bird2|dax|dream-maker|glsl|gnuplot|hcl|nginx|org|racket|tcl|terraform)-/.test(file)
  )).toEqual([]);

  for (const file of [
    "textmate-source-revisions.txt",
    "textmate-bundle-grants.NOTICE",
    "vscode-grammar-attribution.NOTICE",
    "vscode-oniguruma-1.7.0.LICENSE.txt",
    "vscode-oniguruma-1.7.0.NOTICES.txt",
  ]) {
    expect(report).toContain(readFileSync(join(PACKAGE_ROOT, "notices", file), "utf8"));
  }
}, 30_000);

test("a server that does not say who is looking stops the start", async () => {
  const registered = typeof globalThis.document === "undefined";
  if (registered) GlobalRegistrator.register({ url: "http://localhost:4000/" });
  try {
    const { bootCockpit } = await import("../src/boot.tsx");
    const fetchStub = fetching({ "/api/viewer": json({ nobody: true }), "/api/info": json({ actions: [] }), "/api/catalogue": json({ modules: [] }) }, []);
    await expect(bootCockpit({ fetch: fetchStub })).rejects.toThrow("the server did not say who is looking");
  } finally {
    if (registered) await GlobalRegistrator.unregister();
  }
});

test("the app is built from the kit and the SDK too, so a change in either makes it stale", () => {
  const named = BUILD_SOURCES.map((source) => source.replace(/\/+$/, ""));
  expect(named.some((source) => source.endsWith("/ui/src"))).toBe(true);
  expect(named.some((source) => source.endsWith("/ui-kit/src"))).toBe(true);
  expect(named.every((source) => existsSync(source))).toBe(true);
});

test("index.html declares an inline SVG favicon so browsers do not log a 404 for /favicon.ico", () => {
  const html = readFileSync(join(PACKAGE_ROOT, "index.html"), "utf8");
  expect(html).toContain('rel="icon"');
  expect(html).toContain('href="data:image/svg+xml,');
});
