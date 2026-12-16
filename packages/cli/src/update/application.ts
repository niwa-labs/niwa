/**
 * application.ts — inspect and apply coordinated updates across the `niwa` CLI binary,
 * the Niwa home workspace (`<home>/package.json` core + `@niwa-labs/niwa-*` plugins), and
 * optionally restart the running host daemon.
 */

import { join, resolve } from "node:path";

import { applyClientUpdate, type ApplyClientUpdateOptions, type ClientUpdateResult } from "./client-update.ts";
import {
  inspectRunningHost,
  restartHostAfterUpdate,
  type RestartHostOptions,
  type RestartHostResult,
  type RunningHostStatus,
} from "./daemon.ts";
import {
  applyHomeUpdate,
  inspectHomeWorkspace,
  type ApplyHomeUpdateOptions,
  type HomeDependencySection,
  type HomePackageTarget,
  type HomeWorkspaceSnapshot,
} from "./home-update.ts";
import {
  buildGlobalUpdateCommand,
  detectCliInstallSource,
  NIWA_PACKAGE_NAME,
  stableBunExecutable,
  type CliInstallSource,
} from "./install-source.ts";
import {
  resolveRegistryUrl,
  resolveRegistryVersions,
  type PackageVersionResolution,
} from "./registry.ts";
import { compareVersions, isDistTag } from "./version.ts";

export type UpdateScope = "all" | "cli" | "home" | "core" | "plugins";

export type UpdatePhase =
  | "checking"
  | "staging"
  | "installing"
  | "validating"
  | "activating"
  | "restarting"
  | "completed";

export type CliPlanStatus =
  | "update"
  | "current"
  | "ahead"
  | "covered-by-home"
  | "skipped-source"
  | "skipped-manual"
  | "excluded"
  | "error";

export interface CliUpdatePlan {
  readonly source: CliInstallSource;
  readonly status: CliPlanStatus;
  readonly currentVersion: string;
  readonly targetVersion?: string;
  readonly command?: string;
  readonly reason?: string;
}

export type HomePackageStatus = "update" | "current" | "ahead" | "local-override" | "excluded" | "error";

export interface HomePackagePlanItem {
  readonly name: string;
  readonly section: HomeDependencySection;
  readonly role: "core" | "plugin";
  readonly spec: string;
  readonly currentVersion?: string;
  readonly targetVersion?: string;
  readonly status: HomePackageStatus;
  readonly reason?: string;
}

export interface HomeUpdatePlan {
  readonly home: string;
  readonly present: boolean;
  readonly manifestPath: string;
  readonly compositionFile?: string;
  readonly packages: readonly HomePackagePlanItem[];
}

export interface NiwaUpdatePlan {
  readonly tag: string;
  readonly registry: string;
  readonly only: UpdateScope;
  readonly force: boolean;
  readonly cli: CliUpdatePlan;
  readonly home: HomeUpdatePlan;
  readonly host: RunningHostStatus;
  readonly hasUpdates: boolean;
}

export interface NiwaUpdateOutcome {
  readonly applied: boolean;
  readonly updatedHomePackages: readonly { readonly name: string; readonly from?: string; readonly to: string }[];
  readonly cliUpdated: boolean;
  readonly cliVersion?: string;
  readonly hostRestart?: RestartHostResult;
  readonly restartRecommended: boolean;
  readonly restartCommand?: string;
  readonly hostVersionBefore?: string;
  readonly hostPid?: number;
}

export interface NiwaUpdateApplicationOptions {
  readonly home: string;
  readonly tag?: string;
  readonly only?: UpdateScope;
  readonly registry?: string;
  readonly force?: boolean;
  readonly compositionFile?: string;
  readonly extraPackages?: readonly string[];
  readonly entryFile?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}

export interface NiwaUpdateApplyOptions {
  readonly restart?: boolean;
  readonly force?: boolean;
  readonly onPhase?: (phase: UpdatePhase) => void;
  readonly onOutput?: (chunk: string) => void;
}

export interface NiwaUpdateDependencies {
  readonly detectCliSource: () => Promise<CliInstallSource>;
  readonly inspectHome: () => HomeWorkspaceSnapshot;
  readonly resolveVersions: (
    packages: readonly string[],
    tag: string,
    registry: string,
  ) => Promise<Map<string, PackageVersionResolution>>;
  readonly inspectHost: (home: string) => Promise<RunningHostStatus>;
  readonly applyHome: (options: ApplyHomeUpdateOptions) => Promise<void>;
  readonly applyClient: (options: ApplyClientUpdateOptions) => Promise<ClientUpdateResult>;
  readonly restartHost: (options: RestartHostOptions) => Promise<RestartHostResult>;
}

function includesCli(only: UpdateScope): boolean {
  return only === "all" || only === "cli" || only === "core";
}

function includesHomePackage(only: UpdateScope, role: "core" | "plugin"): boolean {
  if (only === "all" || only === "home") return true;
  if (only === "core") return role === "core";
  if (only === "plugins") return role === "plugin";
  return false;
}

function defaultLauncherFor(source: CliInstallSource, home: string, bunExe: string): readonly string[] {
  if (source.kind === "staged-client") return [source.clientBin];
  if (source.kind === "home-local") {
    return [bunExe, join(source.homeDir, "node_modules", "@niwa-labs", "niwa", "bin", "niwa.ts")];
  }
  if (source.packageRoot) {
    return [bunExe, join(source.packageRoot, "bin", "niwa.ts")];
  }
  return [bunExe, join(home, "node_modules", "@niwa-labs", "niwa", "bin", "niwa.ts")];
}

export class NiwaUpdateApplication {
  private readonly home: string;
  private readonly tag: string;
  private readonly only: UpdateScope;
  private readonly registry: string;
  private readonly force: boolean;
  private readonly compositionFileOverride?: string;
  private readonly entryFile?: string;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly platform: NodeJS.Platform;
  private readonly deps: NiwaUpdateDependencies;

  constructor(
    options: NiwaUpdateApplicationOptions,
    dependencies: Partial<NiwaUpdateDependencies> = {},
  ) {
    this.home = resolve(options.home);
    const tag = options.tag?.trim() || "latest";
    if (!isDistTag(tag)) {
      throw new Error(`Invalid dist-tag "${tag}"`);
    }
    this.tag = tag;
    this.only = options.only ?? "all";
    this.force = options.force === true;
    this.compositionFileOverride = options.compositionFile ? resolve(options.compositionFile) : undefined;
    this.entryFile = options.entryFile ?? process.argv[1];
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.registry = resolveRegistryUrl({
      registry: options.registry,
      env: this.env,
      home: this.home,
    });

    this.deps = {
      detectCliSource:
        dependencies.detectCliSource ??
        (() =>
          detectCliInstallSource({
            entryFile: this.entryFile,
            home: this.home,
            env: this.env,
            platform: this.platform,
          })),
      inspectHome:
        dependencies.inspectHome ?? (() => inspectHomeWorkspace(this.home, options.extraPackages)),
      resolveVersions:
        dependencies.resolveVersions ??
        ((pkgs, distTag, reg) => resolveRegistryVersions(pkgs, distTag, { registry: reg })),
      inspectHost: dependencies.inspectHost ?? inspectRunningHost,
      applyHome: dependencies.applyHome ?? applyHomeUpdate,
      applyClient: dependencies.applyClient ?? applyClientUpdate,
      restartHost: dependencies.restartHost ?? restartHostAfterUpdate,
    };
  }

  async inspect(): Promise<NiwaUpdatePlan> {
    const [cliSource, homeSnap, host] = await Promise.all([
      this.deps.detectCliSource(),
      Promise.resolve(this.deps.inspectHome()),
      this.deps.inspectHost(this.home),
    ]);

    const namesToQuery = new Set<string>();
    const shouldQueryCli =
      includesCli(this.only) &&
      cliSource.kind !== "source-build" &&
      cliSource.kind !== "manual" &&
      cliSource.kind !== "home-local";
    if (shouldQueryCli) namesToQuery.add(NIWA_PACKAGE_NAME);

    for (const pkg of homeSnap.packages) {
      if (pkg.localOverrideReason !== undefined) continue;
      if (!includesHomePackage(this.only, pkg.role)) continue;
      namesToQuery.add(pkg.name);
    }

    const resolvedMap = await this.deps.resolveVersions([...namesToQuery], this.tag, this.registry);
    const followsRollingTag = this.tag !== "latest";

    // Build home package plans.
    const homePackages: HomePackagePlanItem[] = homeSnap.packages.map((pkg) => {
      if (pkg.localOverrideReason !== undefined) {
        return {
          name: pkg.name,
          section: pkg.section,
          role: pkg.role,
          spec: pkg.spec,
          ...(pkg.installedVersion === undefined ? {} : { currentVersion: pkg.installedVersion }),
          status: "local-override",
          reason: `local ${pkg.localOverrideReason} override`,
        };
      }
      if (!includesHomePackage(this.only, pkg.role)) {
        return {
          name: pkg.name,
          section: pkg.section,
          role: pkg.role,
          spec: pkg.spec,
          ...(pkg.installedVersion === undefined ? {} : { currentVersion: pkg.installedVersion }),
          status: "excluded",
        };
      }
      const res = resolvedMap.get(pkg.name);
      if (res === undefined || !res.ok) {
        return {
          name: pkg.name,
          section: pkg.section,
          role: pkg.role,
          spec: pkg.spec,
          ...(pkg.installedVersion === undefined ? {} : { currentVersion: pkg.installedVersion }),
          status: "error",
          reason: res?.ok === false ? res.error : "version lookup failed",
        };
      }
      const targetVersion = res.version;
      if (pkg.installedVersion === undefined) {
        return {
          name: pkg.name,
          section: pkg.section,
          role: pkg.role,
          spec: pkg.spec,
          targetVersion,
          status: "update",
        };
      }
      const cmp = compareVersions(pkg.installedVersion, targetVersion);
      if (cmp === 0 && !this.force) {
        return {
          name: pkg.name,
          section: pkg.section,
          role: pkg.role,
          spec: pkg.spec,
          currentVersion: pkg.installedVersion,
          targetVersion,
          status: "current",
        };
      }
      if (cmp > 0 && !followsRollingTag && !this.force) {
        return {
          name: pkg.name,
          section: pkg.section,
          role: pkg.role,
          spec: pkg.spec,
          currentVersion: pkg.installedVersion,
          targetVersion,
          status: "ahead",
        };
      }
      return {
        name: pkg.name,
        section: pkg.section,
        role: pkg.role,
        spec: pkg.spec,
        currentVersion: pkg.installedVersion,
        targetVersion,
        status: "update",
      };
    });

    // Build CLI plan.
    let cli: CliUpdatePlan;
    if (!includesCli(this.only)) {
      cli = {
        source: cliSource,
        status: "excluded",
        currentVersion: cliSource.currentVersion,
      };
    } else if (cliSource.kind === "home-local") {
      const homeCore = homePackages.find((p) => p.name === NIWA_PACKAGE_NAME);
      cli = {
        source: cliSource,
        status: "covered-by-home",
        currentVersion: cliSource.currentVersion,
        ...(homeCore?.targetVersion === undefined ? {} : { targetVersion: homeCore.targetVersion }),
        reason: "CLI runs directly from home node_modules",
      };
    } else if (cliSource.kind === "source-build") {
      cli = {
        source: cliSource,
        status: "skipped-source",
        currentVersion: cliSource.currentVersion,
        reason: "Running from a local source checkout; rebuild from source or install globally via bun add -g @niwa-labs/niwa",
      };
    } else if (cliSource.kind === "manual") {
      cli = {
        source: cliSource,
        status: "skipped-manual",
        currentVersion: cliSource.currentVersion,
        command: buildGlobalUpdateCommand("bun-global", this.tag, this.registry, this.platform).display,
        reason: "Could not identify the package manager that owns this CLI binary",
      };
    } else {
      const res = resolvedMap.get(NIWA_PACKAGE_NAME);
      if (res === undefined || !res.ok) {
        cli = {
          source: cliSource,
          status: "error",
          currentVersion: cliSource.currentVersion,
          reason: res?.ok === false ? res.error : "version lookup failed",
        };
      } else {
        const targetVersion = res.version;
        const cmp = compareVersions(cliSource.currentVersion, targetVersion);
        const cmdDisplay =
          cliSource.kind === "staged-client"
            ? `stage ${NIWA_PACKAGE_NAME}@${targetVersion} -> ${cliSource.clientBin}`
            : buildGlobalUpdateCommand(cliSource.kind, targetVersion, this.registry, this.platform).display;

        if (cmp === 0 && !this.force) {
          cli = {
            source: cliSource,
            status: "current",
            currentVersion: cliSource.currentVersion,
            targetVersion,
          };
        } else if (cmp > 0 && !followsRollingTag && !this.force) {
          cli = {
            source: cliSource,
            status: "ahead",
            currentVersion: cliSource.currentVersion,
            targetVersion,
          };
        } else {
          cli = {
            source: cliSource,
            status: "update",
            currentVersion: cliSource.currentVersion,
            targetVersion,
            command: cmdDisplay,
          };
        }
      }
    }

    const hasUpdates =
      cli.status === "update" || homePackages.some((pkg) => pkg.status === "update");

    return {
      tag: this.tag,
      registry: this.registry,
      only: this.only,
      force: this.force,
      cli,
      home: {
        home: homeSnap.home,
        present: homeSnap.present,
        manifestPath: homeSnap.manifestPath,
        ...(this.compositionFileOverride ?? homeSnap.compositionFile
          ? { compositionFile: this.compositionFileOverride ?? homeSnap.compositionFile }
          : {}),
        packages: homePackages,
      },
      host,
      hasUpdates,
    };
  }

  async apply(plan: NiwaUpdatePlan, options: NiwaUpdateApplyOptions = {}): Promise<NiwaUpdateOutcome> {
    const homeTargets: HomePackageTarget[] = plan.home.packages
      .filter((pkg): pkg is HomePackagePlanItem & { targetVersion: string } =>
        pkg.status === "update" && pkg.targetVersion !== undefined,
      )
      .map((pkg) => ({
        name: pkg.name,
        section: pkg.section,
        targetVersion: pkg.targetVersion,
      }));

    const updatedHomePackages: { readonly name: string; readonly from?: string; readonly to: string }[] = [];
    if (homeTargets.length > 0) {
      await this.deps.applyHome({
        home: plan.home.home,
        targets: homeTargets,
        registry: plan.registry,
        env: this.env,
        onPhase: options.onPhase,
        onOutput: options.onOutput,
      });
      for (const target of homeTargets) {
        const before = plan.home.packages.find((p) => p.name === target.name)?.currentVersion;
        updatedHomePackages.push({
          name: target.name,
          ...(before === undefined ? {} : { from: before }),
          to: target.targetVersion,
        });
      }
    }

    let cliUpdated = false;
    let cliVersion: string | undefined;
    let launcherCommand: readonly string[] = defaultLauncherFor(
      plan.cli.source,
      plan.home.home,
      stableBunExecutable(),
    );

    if (plan.cli.status === "update" && plan.cli.targetVersion !== undefined) {
      const result = await this.deps.applyClient({
        source: plan.cli.source,
        targetVersion: plan.cli.targetVersion,
        registry: plan.registry,
        env: this.env,
        platform: this.platform,
        entryFile: this.entryFile,
        onPhase: options.onPhase,
        onOutput: options.onOutput,
      });
      cliUpdated = result.updated;
      cliVersion = plan.cli.targetVersion;
      launcherCommand = result.launcherCommand;
    }

    const applied = updatedHomePackages.length > 0 || cliUpdated;
    let hostRestart: RestartHostResult | undefined;

    if (applied && options.restart === true && plan.host.running) {
      const compositionFile = plan.home.compositionFile ?? join(plan.home.home, "host.ts");
      options.onPhase?.("restarting");
      hostRestart = await this.deps.restartHost({
        home: plan.home.home,
        compositionFile,
        launcherCommand,
        force: options.force ?? this.force,
      });
    }

    options.onPhase?.("completed");

    const restartRecommended = applied && plan.host.running && hostRestart?.restarted !== true;
    const compositionHint = plan.home.compositionFile ?? join(plan.home.home, "host.ts");
    const restartCommand = restartRecommended
      ? `niwa stop && niwa serve -d ${compositionHint}`
      : undefined;

    return {
      applied,
      updatedHomePackages,
      cliUpdated,
      ...(cliVersion === undefined ? {} : { cliVersion }),
      ...(hostRestart === undefined ? {} : { hostRestart }),
      restartRecommended,
      ...(restartCommand === undefined ? {} : { restartCommand }),
      ...(plan.host.version === undefined ? {} : { hostVersionBefore: plan.host.version }),
      ...(plan.host.pid === undefined ? {} : { hostPid: plan.host.pid }),
    };
  }
}
