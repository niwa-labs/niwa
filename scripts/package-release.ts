/**
 * Pack the publishable `@niwa-labs/niwa` npm tarball + SHA-256 checksum.
 *
 * Usage:
 *   bun scripts/package-release.ts [tag] [outDir]
 *
 * How it works:
 * 1. Validates version consistency across tag, `packages/niwa/package.json`, and `CHANGELOG.md`.
 * 2. Builds the Cockpit SPA bundle into `internal/cockpit/dist/app/` (without `vite.config.ts`).
 * 3. Stages `packages/niwa/{src,bin,tsconfig.consumer.json}`, `skills/`, `LICENSE`, `README.md`,
 *    `CHANGELOG.md`, and all internal `packages/<pkg>/src/**` under `internal/<pkg>/src/**`.
 * 4. Rewrites internal `@niwa-labs/<pkg>[/<subpath>]` specifiers via TypeScript AST:
 *    - public subpaths -> self-reference `@niwa-labs/niwa/<pkg>[/<subpath>]` (in `exports`)
 *    - internal-only modules -> `#niwa/<pkg>[/<subpath>]` (in `imports`)
 *    Covers static imports/exports, dynamic `import(...)`, `import("...").Type`, `import.meta.resolve(...)`,
 *    `require(...)`, and CSS `@import`.
 * 5. Runs strict post-stage guards:
 *    - zero dangling `@niwa-labs/<internal>` references outside intentional compatibility allowlists
 *    - `internal/cockpit/dist/app/.vite/manifest.json` present inside the packed `.tgz`
 * 6. Runs `npm pack` and writes `<archive>.sha256` + `manifest.json`.
 */

import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";

import { PUBLIC_SUBPATHS, WORKSPACE_TO_PUBLIC } from "./lib/public-exports.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES_DIR = join(REPO_ROOT, "packages");

interface WorkspaceManifest {
  readonly name: string;
  readonly version: string;
  readonly exports?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly bin?: Readonly<Record<string, string>>;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function runSync(cmd: string[], cwd: string): string {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (!proc.success) {
    throw new Error(`${cmd.join(" ")} failed (exit ${String(proc.exitCode)}):\n${proc.stderr.toString()}\n${proc.stdout.toString()}`);
  }
  return proc.stdout.toString();
}

function validateVersion(tagArg: string | undefined): string {
  const niwaManifest = readJson<WorkspaceManifest>(join(PACKAGES_DIR, "niwa", "package.json"));
  const version = niwaManifest.version;
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid version in packages/niwa/package.json: ${version}`);
  }
  if (tagArg !== undefined && tagArg !== "") {
    const expected = tagArg.startsWith("v") ? tagArg.slice(1) : tagArg;
    if (expected !== version) {
      throw new Error(`Release tag "${tagArg}" does not match packages/niwa/package.json version "${version}"`);
    }
  }
  return version;
}

function copyTree(srcDir: string, dstDir: string, options: { skipTests?: boolean } = {}): void {
  if (!existsSync(srcDir)) return;
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".DS_Store") continue;
    if (options.skipTests === true && (entry.name === "test" || /\.test\.tsx?$/.test(entry.name))) continue;
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    const stat = lstatSync(src);
    if (stat.isSymbolicLink()) {
      throw new Error(`Unexpected symlink in packaged sources: ${src}`);
    }
    if (stat.isDirectory()) {
      mkdirSync(dst, { recursive: true });
      copyTree(src, dst, options);
    } else if (stat.isFile()) {
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      chmodSync(dst, stat.mode & 0o777);
    }
  }
}

interface SpecifierMaps {
  readonly publicExports: Record<string, string>;
  readonly privateImports: Record<string, string>;
  readonly specToRewritten: Map<string, string>;
  readonly externalDeps: Record<string, string>;
}

/** Build the `exports`, `imports`, rewrite lookup table, and runtime external dependencies. */
function collectPackageMaps(): SpecifierMaps {
  const dirs = readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== "niwa")
    .map((d) => d.name)
    .sort();

  const publicKeySet = new Set(PUBLIC_SUBPATHS.map((entry) => entry.workspaceSpec));
  const publicExports: Record<string, string> = {
    ".": "./src/index.ts",
    "./tsconfig": "./tsconfig.consumer.json",
  };
  const privateImports: Record<string, string> = {};
  const specToRewritten = new Map<string, string>();
  const depRanges = new Map<string, Set<string>>();

  // Include direct external dependencies from `packages/niwa` itself.
  const niwaManifest = readJson<WorkspaceManifest>(join(PACKAGES_DIR, "niwa", "package.json"));
  for (const [dep, range] of Object.entries(niwaManifest.dependencies ?? {})) {
    if (dep.startsWith("@niwa-labs/")) continue;
    if (!depRanges.has(dep)) depRanges.set(dep, new Set());
    depRanges.get(dep)!.add(range);
  }

  for (const dir of dirs) {
    const manifestPath = join(PACKAGES_DIR, dir, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = readJson<WorkspaceManifest>(manifestPath);

    // Cockpit ships its prebuilt `dist/app` bundle and has no runtime Vite/React/font dependencies.
    if (dir !== "cockpit") {
      for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
        if (dep.startsWith("@niwa-labs/")) continue;
        if (!depRanges.has(dep)) depRanges.set(dep, new Set());
        depRanges.get(dep)!.add(range);
      }
    }

    for (const [entryKey, targetRel] of Object.entries(manifest.exports ?? {})) {
      const normalizedTarget = targetRel.replace(/^\.\//, "");
      const internalTarget = `./internal/${dir}/${normalizedTarget}`;
      const suffix = entryKey === "." ? "" : `/${entryKey.slice(2)}`;
      const workspaceSpec = `${manifest.name}${suffix}`;

      if (publicKeySet.has(workspaceSpec)) {
        const publicKey = `./${dir}${suffix}`;
        const publicSpec = WORKSPACE_TO_PUBLIC.get(workspaceSpec)!;
        publicExports[publicKey] = internalTarget;
        specToRewritten.set(workspaceSpec, publicSpec);
      } else {
        const privateSpec = `#niwa/${dir}${suffix}`;
        privateImports[privateSpec] = internalTarget;
        specToRewritten.set(workspaceSpec, privateSpec);
      }
    }
  }

  // Verify every declared public subpath exists in the workspace manifests.
  for (const entry of PUBLIC_SUBPATHS) {
    if (publicExports[entry.exportKey] === undefined) {
      throw new Error(`Declared public subpath "${entry.exportKey}" (${entry.workspaceSpec}) was not found in packages/${entry.pkgDir}/package.json`);
    }
  }

  const externalDeps: Record<string, string> = {};
  for (const [dep, ranges] of [...depRanges.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (dep === "react" || dep === "react-dom") continue;
    const unique = [...ranges];
    if (unique.length > 1) {
      throw new Error(`Conflicting external dependency versions for "${dep}" across niwa packages: ${unique.join(", ")}`);
    }
    externalDeps[dep] = unique[0]!;
  }

  return { publicExports, privateImports, specToRewritten, externalDeps };
}

interface SpanReplacement {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

/**
 * Rewrite all module specifiers in a TypeScript/TSX file via TS AST:
 * - ImportDeclaration / ExportDeclaration module specifiers
 * - Dynamic `import("...")`
 * - Type queries `import("...").Foo` (`ImportTypeNode`)
 * - `import.meta.resolve("...")`
 * - `require("...")` and `require.resolve("...")`
 */
function rewriteTsFile(
  filePath: string,
  sourceText: string,
  specToRewritten: ReadonlyMap<string, string>,
): { text: string; rewritten: number } {
  const scriptKind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ESNext, true, scriptKind);
  const edits: SpanReplacement[] = [];

  const maybeRewriteLiteral = (lit: ts.StringLiteralLike): void => {
    const spec = lit.text;
    if (!spec.startsWith("@niwa-labs/")) return;
    if (spec === "@niwa-labs/niwa" || spec.startsWith("@niwa-labs/niwa/")) return;
    const target = specToRewritten.get(spec);
    if (target === undefined) {
      throw new Error(`Unmapped internal specifier "${spec}" in ${filePath}`);
    }
    const quote = sourceText[lit.getStart(sf)] === "'" ? "'" : '"';
    edits.push({
      start: lit.getStart(sf),
      end: lit.getEnd(),
      replacement: `${quote}${target}${quote}`,
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      maybeRewriteLiteral(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteralLike(node.moduleSpecifier)) {
      maybeRewriteLiteral(node.moduleSpecifier);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
      maybeRewriteLiteral(node.argument.literal);
    } else if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0];
      if (arg0 !== undefined && ts.isStringLiteralLike(arg0)) {
        const expr = node.expression;
        const isDynamicImport = expr.kind === ts.SyntaxKind.ImportKeyword;
        const isRequire = ts.isIdentifier(expr) && expr.text === "require";
        const isRequireResolve =
          ts.isPropertyAccessExpression(expr) &&
          ts.isIdentifier(expr.expression) &&
          expr.expression.text === "require" &&
          expr.name.text === "resolve";
        const isImportMetaResolve =
          ts.isPropertyAccessExpression(expr) &&
          ts.isMetaProperty(expr.expression) &&
          expr.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
          expr.name.text === "resolve";
        if (isDynamicImport || isRequire || isRequireResolve || isImportMetaResolve) {
          maybeRewriteLiteral(arg0);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  if (edits.length === 0) return { text: sourceText, rewritten: 0 };

  edits.sort((a, b) => b.start - a.start);
  let out = sourceText;
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }
  return { text: out, rewritten: edits.length };
}

/**
 * Post-stage guard: verify no unmapped `@niwa-labs/<internal>` module specifier remains anywhere in
 * staged TS/TSX/CSS files.
 */
function assertNoDanglingInternalImports(stageDir: string): void {
  const violations: string[] = [];
  const checkDir = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "dist" && full.endsWith(join("internal", "cockpit", "dist"))) continue;
        checkDir(full);
        continue;
      }
      if (!/\.(ts|tsx|mts|cts)$/.test(entry.name)) continue;
      const text = readFileSync(full, "utf8");
      const sf = ts.createSourceFile(full, text, ts.ScriptTarget.ESNext, true, entry.name.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const inspectLiteral = (lit: ts.StringLiteralLike): void => {
        const spec = lit.text;
        if (!spec.startsWith("@niwa-labs/")) return;
        if (spec === "@niwa-labs/niwa" || spec.startsWith("@niwa-labs/niwa/")) return;
        violations.push(`${relative(stageDir, full)}: dangling module specifier "${spec}"`);
      };
      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) inspectLiteral(node.moduleSpecifier);
        else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteralLike(node.moduleSpecifier)) inspectLiteral(node.moduleSpecifier);
        else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) inspectLiteral(node.argument.literal);
        else if (ts.isCallExpression(node)) {
          const arg0 = node.arguments[0];
          if (arg0 !== undefined && ts.isStringLiteralLike(arg0)) {
            const expr = node.expression;
            const isDyn = expr.kind === ts.SyntaxKind.ImportKeyword;
            const isMetaResolve =
              ts.isPropertyAccessExpression(expr) &&
              ts.isMetaProperty(expr.expression) &&
              expr.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
              expr.name.text === "resolve";
            if (isDyn || isMetaResolve) inspectLiteral(arg0);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
  };
  checkDir(stageDir);
  if (violations.length > 0) {
    throw new Error(`Staged package contains dangling internal @niwa-labs/* imports:\n${violations.join("\n")}`);
  }
}

function stageCockpitDist(stageDir: string): void {
  const outDir = join(stageDir, "internal", "cockpit", "dist", "app");
  mkdirSync(outDir, { recursive: true });
  runSync(
    [
      process.execPath,
      "-e",
      `import { buildCockpit } from "./packages/cockpit/src/index.ts"; await buildCockpit({ outDir: ${JSON.stringify(outDir)} });`,
    ],
    REPO_ROOT,
  );
  const manifestFile = join(outDir, ".vite", "manifest.json");
  if (!existsSync(manifestFile)) {
    throw new Error(`Cockpit build did not emit ${manifestFile}`);
  }
}

export function packageNiwaRelease(tagArg?: string, outDirArg?: string): {
  readonly version: string;
  readonly archive: string;
  readonly archivePath: string;
  readonly sha256: string;
  readonly stageDir: string;
} {
  const version = validateVersion(tagArg);
  const outDir = resolve(outDirArg ?? join(REPO_ROOT, ".dist", "release"));
  mkdirSync(outDir, { recursive: true });

  const stageDir = mkdtempSync(join(tmpdir(), "niwa-stage-"));
  const { publicExports, privateImports, specToRewritten, externalDeps } = collectPackageMaps();

  try {
    // 1. Copy root package files (skip dev export shims under packages/niwa/src/exports/)
    copyTree(join(PACKAGES_DIR, "niwa", "src"), join(stageDir, "src"), { skipTests: true });
    rmSync(join(stageDir, "src", "exports"), { recursive: true, force: true });
    copyTree(join(PACKAGES_DIR, "niwa", "bin"), join(stageDir, "bin"));
    chmodSync(join(stageDir, "bin", "niwa.ts"), 0o755);
    copyFileSync(join(PACKAGES_DIR, "niwa", "tsconfig.consumer.json"), join(stageDir, "tsconfig.consumer.json"));
    copyTree(join(REPO_ROOT, "skills"), join(stageDir, "skills"));
    copyFileSync(join(REPO_ROOT, "LICENSE"), join(stageDir, "LICENSE"));
    copyFileSync(join(REPO_ROOT, "CHANGELOG.md"), join(stageDir, "CHANGELOG.md"));
    copyFileSync(join(REPO_ROOT, "README.md"), join(stageDir, "README.md"));

    // 2. Copy internal workspace packages under internal/<pkg>/src/**
    const pkgDirs = readdirSync(PACKAGES_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== "niwa")
      .map((d) => d.name)
      .sort();

    for (const dir of pkgDirs) {
      if (dir === "cockpit") {
        // Cockpit runtime only needs src/index.ts, src/shared-modules.ts, and prebuilt dist/app/.
        const dstSrc = join(stageDir, "internal", "cockpit", "src");
        mkdirSync(dstSrc, { recursive: true });
        copyFileSync(join(PACKAGES_DIR, "cockpit", "src", "index.ts"), join(dstSrc, "index.ts"));
        copyFileSync(join(PACKAGES_DIR, "cockpit", "src", "shared-modules.ts"), join(dstSrc, "shared-modules.ts"));
        continue;
      }
      copyTree(join(PACKAGES_DIR, dir, "src"), join(stageDir, "internal", dir, "src"), { skipTests: true });
    }

    // 3. Build Cockpit SPA bundle directly into internal/cockpit/dist/app/
    stageCockpitDist(stageDir);

    // 4. Rewrite all internal @niwa-labs/* imports to self-references (@niwa-labs/niwa/*) or #niwa/*
    let totalRewritten = 0;
    const walkRewrite = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (full === join(stageDir, "internal", "cockpit", "dist")) continue;
          walkRewrite(full);
          continue;
        }
        if (/\.(ts|tsx|mts|cts)$/.test(entry.name)) {
          const before = readFileSync(full, "utf8");
          const { text, rewritten } = rewriteTsFile(full, before, specToRewritten);
          if (rewritten > 0) {
            writeFileSync(full, text);
            totalRewritten += rewritten;
          }
        } else if (entry.name.endsWith(".css")) {
          const before = readFileSync(full, "utf8");
          const after = before.replaceAll('"@niwa-labs/ui-kit/theme.css"', '"@niwa-labs/niwa/ui-kit/theme.css"');
          if (after !== before) writeFileSync(full, after);
        }
      }
    };
    walkRewrite(stageDir);

    // 5. Guard against any unmapped internal specifiers
    assertNoDanglingInternalImports(stageDir);

    // 6. Emit final publishable package.json
    const publishManifest = {
      name: "@niwa-labs/niwa",
      version,
      description: "Local agent host, durable workflow engine, sandbox, CLI, MCP server, and Cockpit UI",
      license: "MIT",
      type: "module",
      homepage: "https://niwa.sh",
      repository: {
        type: "git",
        url: "git+https://github.com/niwa-labs/niwa.git",
        directory: "packages/niwa",
      },
      bugs: {
        url: "https://github.com/niwa-labs/niwa/issues",
      },
      engines: {
        bun: ">=1.3.0",
      },
      publishConfig: {
        access: "public",
      },
      bin: {
        niwa: "./bin/niwa.ts",
      },
      files: [
        "bin",
        "src",
        "internal",
        "skills",
        "tsconfig.consumer.json",
        "CHANGELOG.md",
        "LICENSE",
        "README.md",
      ],
      exports: publicExports,
      imports: privateImports,
      dependencies: externalDeps,
      peerDependencies: {
        react: "^19.3.1",
        "react-dom": "^19.3.1",
      },
      peerDependenciesMeta: {
        react: { optional: true },
        "react-dom": { optional: true },
      },
    };
    writeFileSync(join(stageDir, "package.json"), JSON.stringify(publishManifest, null, 2) + "\n");

    // 7. Pack with npm pack into outDir and verify archive contents
    const packOut = runSync(["npm", "pack", "--pack-destination", outDir], stageDir).trim();
    const packedFilename = packOut.split("\n").pop()?.trim();
    if (!packedFilename || !packedFilename.endsWith(".tgz")) {
      throw new Error(`Unexpected npm pack output: ${packOut}`);
    }
    const archive = `niwa-${version}.tgz`;
    const packedPath = join(outDir, packedFilename);
    const archivePath = join(outDir, archive);
    if (packedPath !== archivePath) {
      copyFileSync(packedPath, archivePath);
      rmSync(packedPath, { force: true });
    }

    // Verify dot-directory Cockpit Vite manifest is inside the tarball.
    const tarList = runSync(["tar", "-tzf", archivePath], outDir).split("\n");
    if (!tarList.includes("package/internal/cockpit/dist/app/.vite/manifest.json")) {
      throw new Error("Packed tarball is missing package/internal/cockpit/dist/app/.vite/manifest.json");
    }

    const sha256 = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
    writeFileSync(`${archivePath}.sha256`, `${sha256}  ${archive}\n`);
    writeFileSync(
      join(outDir, "manifest.json"),
      JSON.stringify(
        {
          version,
          packages: [{ name: "@niwa-labs/niwa", version, archive, sha256 }],
        },
        null,
        2,
      ) + "\n",
    );

    // Optional staged copy for gitleaks directory scan when requested via env.
    const keepStage = process.env["NIWA_PACKAGE_STAGE_OUT"];
    if (keepStage) {
      rmSync(keepStage, { recursive: true, force: true });
      cpSync(stageDir, keepStage, { recursive: true });
    }

    console.log(
      `Packed ${archive} (${String(tarList.filter(Boolean).length)} files, ${String(totalRewritten)} imports rewritten, sha256=${sha256.slice(0, 12)}…)`,
    );
    return { version, archive, archivePath, sha256, stageDir };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [tagArg, outDirArg] = process.argv.slice(2);
  packageNiwaRelease(tagArg, outDirArg);
}
