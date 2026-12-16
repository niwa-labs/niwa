/**
 * update/index.ts — public barrel for the `niwa update` subsystem.
 */

export {
  NiwaUpdateApplication,
  type CliPlanStatus,
  type CliUpdatePlan,
  type HomePackagePlanItem,
  type HomePackageStatus,
  type HomeUpdatePlan,
  type NiwaUpdateApplicationOptions,
  type NiwaUpdateApplyOptions,
  type NiwaUpdateDependencies,
  type NiwaUpdateOutcome,
  type NiwaUpdatePlan,
  type UpdatePhase,
  type UpdateScope,
} from "./application.ts";
export {
  applyClientUpdate,
  pruneStagedClientReleases,
  type ApplyClientUpdateOptions,
  type ClientUpdateResult,
} from "./client-update.ts";
export {
  UPDATE_USAGE,
  UpdateUsageError,
  parseUpdateArgs,
  renderUpdateOutcomeHuman,
  renderUpdatePlanAgent,
  renderUpdatePlanHuman,
  runUpdateCommand,
  type ParsedUpdateArgs,
  type RunUpdateCommandOptions,
} from "./command.ts";
export {
  inspectRunningHost,
  restartHostAfterUpdate,
  type RestartHostOptions,
  type RestartHostResult,
  type RunningHostStatus,
} from "./daemon.ts";
export {
  acquireUpdateLock,
  applyHomeUpdate,
  inspectHomeWorkspace,
  readInstalledHomePackageVersion,
  type ApplyHomeUpdateOptions,
  type HomeDependencySection,
  type HomePackageEntry,
  type HomePackageTarget,
  type HomeWorkspaceSnapshot,
} from "./home-update.ts";
export {
  NIWA_PACKAGE_NAME,
  NIWA_PLUGIN_PREFIX,
  buildGlobalUpdateCommand,
  classifyGlobalInstallPath,
  detectCliInstallSource,
  isManagedNiwaPackage,
  resolveNiwaPackageIdentity,
  stableBunExecutable,
  type CliInstallSource,
  type DetectCliInstallSourceOptions,
  type GlobalPackageManagerSource,
  type PackageManagerCommand,
} from "./install-source.ts";
export {
  DEFAULT_NPM_REGISTRY,
  normalizeRegistryUrl,
  resolveLatestRegistryVersion,
  resolveRegistryUrl,
  resolveRegistryVersions,
  type FetchVersionOptions,
  type PackageVersionResolution,
  type ResolveRegistryOptions,
} from "./registry.ts";
export {
  classifyDependencySpec,
  compareVersions,
  formatUpdatedSpec,
  isDistTag,
  isSemverVersion,
  parseVersion,
  type DependencySpecClassification,
  type RegistryRangePrefix,
} from "./version.ts";
