/**
 * What a run that is going waits for, read from the folded `RunStore`: the oldest open step,
 * formatted concisely for status lines and the cockpit.
 */

import { ArtifactMissing } from "@niwa-labs/core";
import type { ArtifactStore, JournalReader } from "@niwa-labs/core";
import { clockOf } from "@niwa-labs/timer/records";

import { SLEEP_NAME, WAIT_NAME } from "./bridge.ts";
import { runStoreOf } from "./run-store.ts";
import type { RunStore } from "./run-store.ts";

const START = "session.start";

/** The text after `label:`, or the key as it is. */
const labelOf = (key: string): string => key.replace(/^label:/, "");

/**
 * What the run waits for: `sleep <label> until HH:MM:SS`, `ask <request>`,
 * `session <harness> <session> turn N`, `wait <type>`, `flow <child>`, or `call <action>`.
 */
export function waitingFor(
  journal: JournalReader,
  run: string,
  requests: readonly string[],
  store?: RunStore,
  artifacts?: ArtifactStore,
): string | undefined {
  const asked = requests[0];
  if (asked !== undefined) return `ask ${asked}`;
  const folded = store ?? runStoreOf(journal, artifacts);
  const state = folded.get(run);
  if (state === undefined || state.finished !== undefined) return undefined;

  // Find the oldest open step (started, not settled, not stopped, not an internal ~ helper).
  let active = undefined;
  for (const step of state.steps.values()) {
    if (step.outcome !== undefined || step.cancelledByStop !== undefined || step.key.includes("~")) continue;
    if (active === undefined || step.startedSeq < active.startedSeq) active = step;
  }
  if (active === undefined) return undefined;

  const { action, key, wait, resource } = active;
  // A metadata-only reader without an artifact store still formats the wait, without the payload.
  const inputOf = (): unknown => {
    try {
      return active.input;
    } catch (error) {
      if (error instanceof ArtifactMissing) return null;
      throw error;
    }
  };
  const inputRecord = (): Record<string, unknown> => {
    const input = inputOf();
    return input !== null && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  };
  if (wait !== undefined) {
    switch (wait.kind) {
      case "timer":
        return `sleep ${labelOf(key)} until ${clockOf(wait.wakeAt)}`;
      case "record":
        return `wait ${wait.type}`;
      case "request":
        return `ask ${wait.requestId}`;
      case "child_run":
        return `flow ${folded.followSuperseded(wait.childRun)}`;
      case "session_turn": {
        const turn = wait.turn === undefined ? "" : ` turn ${String(wait.turn)}`;
        return `session ${wait.session}${turn}`;
      }
      case "session_turns": {
        const first = wait.handles[0];
        return first === undefined ? "session turn" : `session ${first.session}`;
      }
      case "session_operation": {
        const given = inputRecord() as { session?: unknown };
        const sessionTarget =
          resource?.kind === "session"
            ? folded.sessionByRefOrId(resource.ref)
            : typeof given.session === "string"
              ? folded.sessionByRefOrId(given.session)
              : (folded.sessionByOperation(active.operationId) ?? folded.sessionByOperation(wait.op));
        if (sessionTarget !== undefined) {
          const harness = sessionTarget.ref.slice(0, sessionTarget.ref.indexOf(" "));
          const turn = sessionTarget.lastTurn === undefined ? "" : ` turn ${String(sessionTarget.lastTurn)}`;
          return `session ${harness} ${sessionTarget.id}${turn}`;
        }
        return `session operation ${wait.action}`;
      }
      case "any":
        return `wait.any ${labelOf(key)} (${wait.sources.map((s) => s.kind).join("|")})`;
    }
  }

  if (action === "session.turn-wait") {
    const given = inputRecord() as { session?: unknown; turn?: unknown };
    if (typeof given.session === "string") {
      const turn = typeof given.turn === "number" ? ` turn ${String(given.turn)}` : "";
      return `session ${given.session}${turn}`;
    }
  }
  if (action === START || action.startsWith(`${START}.`) || action === "session.ask") {
    const given = inputRecord() as { session?: unknown };
    const sessionTarget =
      resource?.kind === "session"
        ? folded.sessionByRefOrId(resource.ref)
        : typeof given.session === "string"
          ? folded.sessionByRefOrId(given.session)
          : (folded.sessionByOperation(active.operationId) ?? folded.liveSessionsOf(run).at(-1));
    if (sessionTarget === undefined) {
      return action === "session.ask" ? "session turn" : `starting session ${action.slice(START.length + 1)}`.trim();
    }
    const harness = sessionTarget.ref.slice(0, sessionTarget.ref.indexOf(" "));
    const turn = sessionTarget.lastTurn === undefined ? "" : ` turn ${String(sessionTarget.lastTurn)}`;
    return `session ${harness} ${sessionTarget.id}${turn}`;
  }
  if (action === SLEEP_NAME) return `sleep ${labelOf(key)}`;
  if (action === WAIT_NAME) {
    const given = inputRecord();
    return `wait ${typeof given.type === "string" ? given.type : labelOf(key)}`;
  }
  return `call ${action}`;
}
