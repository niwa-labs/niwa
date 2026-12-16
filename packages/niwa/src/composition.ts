/**
 * composition.ts — the default composition: the plugins most hosts run, in the order they are installed.
 *
 * A composition file may export `defaultComposition({ ... })` as it is, or take it and add to it. The
 * order matters: a plugin that offers a built-in workflow or declares the record types one starts on is
 * installed before the workflow module that reads them, and the agents module after sessions, whose
 * binding it wraps so that an agent's sessions speak as the agent.
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { agents as agentsModule } from "@niwa-labs/agent";
import type { AgentOptions } from "@niwa-labs/agent";
import { git, linkedCheckoutReads, worktreeGrantsFor } from "@niwa-labs/git";
import type { GitOptions } from "@niwa-labs/git";
import type { HarnessInstanceRegistry } from "@niwa-labs/harness";
import { history } from "@niwa-labs/history";
import { kv } from "@niwa-labs/kv";
import { messages } from "@niwa-labs/messages";
import { plugin } from "@niwa-labs/plugin";
import type { CallerBinding, Plugin } from "@niwa-labs/plugin";
import { sandbox } from "@niwa-labs/sandbox";
import type { BoxAccess, BoxProfile, SandboxHost, SessionBoxDefault } from "@niwa-labs/sandbox";
import { boxRules, proc } from "@niwa-labs/proc";
import { requests } from "@niwa-labs/requests";
import { insertPlugin, sessions } from "@niwa-labs/sessions";
import type { EnvironmentContextOptions, Quotas, SessionsOptions } from "@niwa-labs/sessions";
import { surfaces } from "@niwa-labs/surface";
import type { SurfacesOptions } from "@niwa-labs/surface";
import { tasks } from "@niwa-labs/tasks";
import { timers } from "@niwa-labs/timer";
import { createWebEndpointAction } from "@niwa-labs/web";
import { workflow } from "@niwa-labs/workflow";
import type { WorkflowOptions } from "@niwa-labs/workflow";

import { NIWA_CLI } from "./inserts.ts";

/**
 * Plugin registering the non-journaling `web.endpoint` snapshot read action that resolves
 * the active web origin & target path from `<home>/run/web.json` (never exposing login secrets).
 */
export function webEndpointPlugin(home?: string): Plugin {
  return plugin(
    "web-endpoint",
    (api) => {
      api.action(createWebEndpointAction(() => home ?? api.home()));
    },
    { summary: "Active web surface endpoint discovery (web.endpoint)" },
  );
}

/** What the default composition is made with. */
export interface DefaultCompositionOptions {
  readonly profiles?: SessionsOptions["profiles"];
  readonly mcpTurnFenceFor?: SessionsOptions["mcpTurnFenceFor"];
  /** The home of the host: the niwa MCP server of a session connects to it. */
  readonly home: string;
  /**
   * The harness installations, each bound by its kind to its own options (`claudeCodeKind.bind({ id:
   * "claude-haiku", model: "haiku" })`): sessions start on them and history reads each in its own home.
   */
  readonly harnesses: HarnessInstanceRegistry;
  /**
   * The host's sandbox (`sandbox({ adapter, profiles, closed })`): the adapter boxes run in and the
   * profiles a box may take besides the catalog. Every installation's profile is given to it.
   * Default: srt and the catalog.
   */
  readonly sandbox?: SandboxHost;
  /**
   * What a box has when its call asks for nothing: a session's (default `{ allow: ["project", "toolchains", "git"] }`
   * or `"harness"`), optional per-harness session defaults (`sessionsByHarness`), and a `proc.run`'s
   * (default `{ allow: ["toolchains", "git"] }`).
   */
  readonly box?: {
    readonly sessions?: SessionBoxDefault;
    readonly sessionsByHarness?: Readonly<Record<string, SessionBoxDefault>>;
    readonly proc?: BoxAccess;
  };
  /** The agents of the host, the harness of each role and the default agent of `niwa agent attach`. */
  readonly agents?: AgentOptions;
  /** Enable the sessions launch environment context for this host. */
  readonly environmentContext?: EnvironmentContextOptions;
  /** Host-wide subscription pools, nested lanes, and `(harness, model?)` routing rules forwarded to `sessions()`. */
  readonly quotas?: Quotas;
  /** Per-harness concurrency ceilings forwarded unchanged to `sessions()`. */
  readonly caps?: SessionsOptions["caps"];
  /** Warm process pool settings (`maxWarm`, idle eviction timeout, clock) forwarded unchanged to `sessions()`. */
  readonly pool?: SessionsOptions["pool"];
  /** Options for `@niwa-labs/git` (worktree cleanup schedule and declarative `roots` checkout registry). */
  readonly git?: GitOptions;
  readonly workflow?: WorkflowOptions;
  /**
   * Optional surface engine configuration. Omit when passing `surfaces(...)` separately to `compose([...])`.
   */
  readonly surface?: SurfacesOptions;
  /**
   * Wraps the binding of callers to addresses that messages, requests and tasks are given: the sessions'
   * binding under the agents'. A surface that speaks for the owner gives its own here
   * (`(fallback) => surface.bind(fallback)`), so that what it does is the owner's.
   */
  readonly bind?: (fallback: CallerBinding) => CallerBinding;
}

/**
 * The plugins of the default composition: kv, messages, requests, tasks, timers, git, history, the inserts'
 * reports (so a harness can say a session ended), sessions, proc and the rules that widen a box (sharing
 * one sandbox, so a run finds every installation's places closed), the agents module and workflow.
 */
export function defaultComposition(options: DefaultCompositionOptions): Plugin[] {
  const boxes = options.sandbox ?? sandbox();
  const client = installedClient();
  const made = sessions({
    ...(options.profiles === undefined ? {} : { profiles: options.profiles }),
    harnesses: options.harnesses,
    environmentContext: options.environmentContext,
    mcpTurnFenceFor: options.mcpTurnFenceFor,
    sandbox: boxes,
    grantsFor: worktreeGrantsFor,
    linkedCheckoutReads,
    ...(options.quotas === undefined ? {} : { quotas: options.quotas }),
    ...(options.caps === undefined ? {} : { caps: options.caps }),
    ...(options.pool === undefined ? {} : { pool: options.pool }),
    ...(options.box?.sessions === undefined ? {} : { box: options.box.sessions }),
    ...(options.box?.sessionsByHarness === undefined ? {} : { boxByHarness: options.box.sessionsByHarness }),
    // The server declares what it reads in a box itself: a host needs no `niwa-mcp` profile for it.
    niwaMcp: client
      ? { command: client.bin, args: ["--home", options.home, "mcp"], box: niwaMcpProfile() }
      : { command: process.execPath, args: [NIWA_CLI, "--home", options.home, "mcp"], box: niwaMcpProfile() },
  });
  const agents = agentsModule({
    ...options.agents,
    messages: { bind: (caller) => bind(caller) ?? options.agents?.messages?.bind?.(caller) },
  });
  const bound = agents.bind(made.bind());
  const bind: CallerBinding = options.bind === undefined ? bound : options.bind(bound);
  return [
    kv(),
    messages({ bind }),
    requests({ bind }),
    tasks({ messages: { bind } }),
    timers([]),
    git(options.git),
    history({ harnesses: options.harnesses }),
    insertPlugin(),
    made,
    proc({ sandbox: boxes, grantsFor: worktreeGrantsFor, ...(options.box?.proc === undefined ? {} : { box: options.box.proc }) }),
    boxRules(),
    agents,
    webEndpointPlugin(options.home),
    workflow(options.workflow),
    ...(options.surface === undefined ? [] : [surfaces(options.surface)]),
  ];
}

/**
 * The installed client the host was started from, when its launcher names both its command and
 * its release. A launcher that names no release is not used: its files could not be opened to a box.
 */
function installedClient(env: NodeJS.ProcessEnv = process.env): { readonly bin: string; readonly root: string } | undefined {
  const bin = env.NIWA_CLIENT_BIN?.trim();
  const root = env.NIWA_CLIENT_ROOT?.trim();
  return bin && root ? { bin, root } : undefined;
}

/**
 * The box profile of niwa's own MCP server: what it reads inside a session's box, the installed
 * client the host runs it from, else this checkout. The server's spec carries it, and sessions add
 * it to the box of every session that is given the server. A host that still names the `niwa-mcp`
 * profile (`~/.niwa/host.ts`) may keep it: it is redundant, as the server declares this itself.
 */
export function niwaMcpProfile(env: NodeJS.ProcessEnv = process.env): BoxProfile {
  const client = installedClient(env);
  if (client !== undefined) return { read: [client.bin, client.root] };
  const pkgRoot = resolve(dirname(NIWA_CLI), "..");
  const checkout = resolve(pkgRoot, "../..");
  if (existsSync(join(checkout, "packages", "niwa", "package.json"))) {
    return { read: [join(checkout, "packages"), join(checkout, "node_modules")] };
  }
  const read = [pkgRoot];
  const marker = `${sep}node_modules${sep}`;
  const at = pkgRoot.lastIndexOf(marker);
  if (at >= 0) read.push(pkgRoot.slice(0, at + marker.length - 1));
  else if (existsSync(join(pkgRoot, "node_modules"))) read.push(join(pkgRoot, "node_modules"));
  return { read };
}
