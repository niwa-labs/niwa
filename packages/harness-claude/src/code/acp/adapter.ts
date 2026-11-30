/**
 * The ACP adapter niwa runs for Claude Code: `@zed-industries/claude-code-acp`, with a few things
 * changed.
 *
 * The adapter switches `AskUserQuestion` off for every session, and carries no way to ask the
 * client a question: its permission request has nowhere to put an answer. niwa answers the
 * questions of its sessions, so this entry:
 *
 * - lets a session that asks for it (`_meta.niwa.askUserQuestion` in `session/new` or
 *   `session/load`) keep the tool; every other session has it off as before;
 * - sends the tool's questions to the client as the extension request `_niwa/ask_user_question`
 *   and hands the client's answers to the tool; when the tool call is aborted it says so with the
 *   notification `_niwa/cancel_request`;
 * - tells the client the model the session really runs, with the notification `_niwa/session_model`:
 *   the `system/init` message of the program names it, and the adapter drops that message;
 * - gives a session the built-in tools `_meta.niwa.tools` names, and only those, where the adapter
 *   gives every session Claude Code's whole preset: an allow-list, and with none named only the
 *   tools of the MCP servers the session was given.
 *
 * - denies, before it runs, a call of a tool a restricted session is not held to: a built-in tool
 *   its allow-list leaves out, and a tool of an MCP server the session was not given (`tool-guard.ts`);
 *
 * The tools are changed by lines of the adapter's source, replaced as the adapter loads
 * (`adapter-patch.ts`). The adapter is pinned to one version, and a version that does not have a
 * line fails to start: a session must never run with a tool on by accident, or off silently.
 */


import { BUILTIN_TOOL_NAMES } from "@anthropic-ai/claude-agent-sdk";

import { StartupDiagnostics } from "../../startup-diagnostics.ts";
import { patchAdapter } from "./adapter-patch.ts";
import { installTurnForwarding } from "./forward.ts";
import { toolGuardHooks } from "./tool-guard.ts";

// The patched adapter reads its guard from here: a build that lacks it fails the session's start.
Object.assign(globalThis, {
  NiwaClaudeStartupDiagnostics: StartupDiagnostics,
  niwaToolGuardHooks: (niwa: Parameters<typeof toolGuardHooks>[0]) => toolGuardHooks(niwa, BUILTIN_TOOL_NAMES),
});

Bun.plugin({
  name: "niwa-claude-code-adapter",
  setup(build) {
    build.onLoad({ filter: /claude-code-acp\/dist\/acp-agent\.js$/ }, async ({ path }) => ({
      contents: patchAdapter(await Bun.file(path).text(), path),
      loader: "js",
    }));
  },
});

const { ClaudeAcpAgent, applyEnvironmentSettings, loadManagedSettings, runAcp } = await import("@zed-industries/claude-code-acp");

/** What the client answers to the questions of one tool call. */
interface QuestionAnswers {
  readonly answers?: Readonly<Record<string, string>>;
  readonly cancelled?: boolean;
}

const canUseTool = ClaudeAcpAgent.prototype.canUseTool;

ClaudeAcpAgent.prototype.canUseTool = function (this: InstanceType<typeof ClaudeAcpAgent>, sessionId) {
  const adapters = canUseTool.call(this, sessionId);
  return async (toolName, input, options) => {
    if (toolName !== "AskUserQuestion") return await adapters(toolName, input, options);
    const questions: unknown = input.questions;
    const cancelled = (): void => {
      void this.client.extNotification("_niwa/cancel_request", { sessionId, toolCallId: options.toolUseID }).catch(() => {});
    };
    options.signal.addEventListener("abort", cancelled, { once: true });
    try {
      const reply = (await this.client.extMethod("_niwa/ask_user_question", {
        sessionId,
        toolCallId: options.toolUseID,
        questions,
      })) as QuestionAnswers;
      if (reply.cancelled === true || reply.answers === undefined) {
        return { behavior: "deny", message: "The user did not answer the question." };
      }
      return { behavior: "allow", updatedInput: { ...input, answers: reply.answers } };
    } catch (error) {
      return { behavior: "deny", message: `The question could not be asked: ${error instanceof Error ? error.message : String(error)}` };
    } finally {
      options.signal.removeEventListener("abort", cancelled);
    }
  };
};

installTurnForwarding(ClaudeAcpAgent.prototype);

interface TeardownSession {
  readonly input?: { end?: () => unknown };
  readonly query?: { close?: () => unknown; return?: () => unknown };
}

interface TeardownAgent {
  readonly sessions?: Record<string, TeardownSession | undefined>;
  readonly backgroundTerminals?: Record<string, { kill?: () => unknown; release?: () => unknown } | undefined>;
}

const activeAgents = new Set<TeardownAgent>();
const originalInitialize = ClaudeAcpAgent.prototype.initialize;
ClaudeAcpAgent.prototype.initialize = async function (this: InstanceType<typeof ClaudeAcpAgent>, request) {
  activeAgents.add(this as unknown as TeardownAgent);
  return await originalInitialize.call(this, request);
};

let shuttingDown = false;
function shutdownAdapter(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  const closing: Promise<unknown>[] = [];
  for (const agent of activeAgents) {
    for (const session of Object.values(agent.sessions ?? {})) {
      if (session === undefined) continue;
      try {
        session.input?.end?.();
      } catch {
        // Ignore already-closed input stream.
      }
      try {
        const result = session.query?.close ? session.query.close() : session.query?.return?.();
        if (result !== undefined && typeof (result as PromiseLike<unknown>).then === "function") {
          closing.push(Promise.resolve(result).catch(() => {}));
        }
      } catch {
        // Ignore already-closed query.
      }
    }
    for (const term of Object.values(agent.backgroundTerminals ?? {})) {
      if (term === undefined) continue;
      try {
        term.kill?.();
        term.release?.();
      } catch {
        // Ignore already-closed terminal.
      }
    }
  }
  activeAgents.clear();
  const exit = (): void => {
    process.exit(0);
  };
  const force = setTimeout(exit, 250);
  force.unref?.();
  void Promise.allSettled(closing).then(() => {
    clearTimeout(force);
    exit();
  });
}

// What the adapter's own entry does before it serves: the managed settings, and stdout kept for ACP.
const managedSettings = loadManagedSettings();
if (managedSettings) applyEnvironmentSettings(managedSettings);
console.log = console.error;
console.info = console.error;
console.warn = console.error;
console.debug = console.error;
process.on("unhandledRejection", () => {
  console.error("Unhandled rejection in the Claude ACP adapter");
});
// Exit cleanly and tear down child Claude sessions if the parent dies (stdin EOF / broken pipe)
// or signals us directly, so detached adapter processes never leak as orphans.
process.stdin.once("end", shutdownAdapter);
process.stdin.once("close", shutdownAdapter);
process.stdout.once("error", shutdownAdapter);
process.stdout.once("close", shutdownAdapter);
process.once("SIGTERM", shutdownAdapter);
process.once("SIGINT", shutdownAdapter);
runAcp();
process.stdin.resume();
