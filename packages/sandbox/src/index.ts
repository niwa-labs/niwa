/**
 * The sandbox module: `Sandbox { name, class, available, manifest,
 * launch }` over the `BoxSpec`. The process class is built (srt, nono, bwrap); microVMs are not.
 *
 * The `spawnAgent` funnel (`launch.ts`) is here too: the one place an agent process is born, boxed
 * or not.
 */

export { BoxPathSchema, BoxSpecSchema, EnvNameSchema, LoopbackListenSchema, NetHostSchema, UnixSocketBindSchema, boxSpec } from "./spec.ts";
export type { BoxPath, BoxSpec, BoxSpecInput, EnvName, ListenNeed, LoopbackListen, NetHost, UnixSocketBind } from "./spec.ts";
export { BoxRefused, SandboxUnavailable, requireSandbox } from "./sandbox.ts";
export type { BoxPolicy, BoxRefusal, LaunchedBox, Reproduction, Sandbox, SandboxClass, SandboxManifest, SandboxName } from "./sandbox.ts";
export {
  ALWAYS_CLOSED,
  AccessItemSchema,
  BoxAccessSchema,
  SessionBoxDefaultSchema,
  SessionBoxSchema,
  BoxManifestSchema,
  BoxPolicySchema,
  HARNESS_BOX_RULE,
  PLAIN_CHILD_RULE,
  admit,
  boxManifest,
  itemOf,
  itemText,
  lintProfiles,
  placeTarget,
  sandbox,
  planSpec,
} from "./access.ts";
export type {
  AccessItem,
  AccessItemInput,
  BoxAccess,
  BoxAccessInput,
  SessionBoxDefault,
  SessionBoxDefaultInput,
  SessionBoxInput,
  BoxManifest,
  BoxPlan,
  BoxProfileInfo,
  BoxProfiles,
  Origin,
  PathNeed,
  PlanInput,
  ProfileName,
  ProfileSource,
  SandboxHost,
  SandboxOptions,
  Skipped,
} from "./access.ts";
export { MAX_HINTS, DenialHintSchema, explain, denialHints, reproduce, shellLine, shellWord } from "./diagnose.ts";
export type { BoxView, DenialHint } from "./diagnose.ts";
export { HARNESS_BOX, UNBOXED, confinementOf, nodeResolution } from "./confinement.ts";
export type { AncestorProbe, Confinement } from "./confinement.ts";
export { programPaths, realPlace, resolveProfile } from "./profile.ts";
export type { BoxProfile, HostProfile, ProfileContext, ProfilePaths, ResolvedProfile } from "./profile.ts";
export { srt } from "./srt.ts";
export type { SrtManifest, SrtOptions, SrtSettings } from "./srt.ts";
export { nono } from "./nono.ts";
export type { NonoManifest, NonoOptions, NonoProfile } from "./nono.ts";
export { bwrap } from "./bwrap.ts";
export type { BwrapManifest, BwrapOptions } from "./bwrap.ts";
export {
  LIVE_PROCESS_REFUSAL,
  homePath,
  onBoxManifest,
  onSpawn,
  prepareBox,
  recordedArgv,
  requireBox,
  sandboxOf,
  spawnAgent,
  spawnAgentNow,
  useSandbox,
} from "./launch.ts";
export type {
  AgentLaunch,
  AgentProcess,
  BoxRecord,
  BoxRequest,
  BoxSandboxName,
  SpawnEvent,
} from "./launch.ts";
export { DEFAULT_STOP_GRACE_MS, signalProcessGroup, stopProcessGroup, trackDetachedPid } from "./process.ts";
export type { SignalableProcess, StopProcessGroupOptions, StoppableProcess } from "./process.ts";
