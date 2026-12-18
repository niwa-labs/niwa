/**
 * Keeping a turn's large text out of the journal: text past the artifact threshold goes to the
 * host's artifact store and the record holds a bounded text that names the artifact, plus its
 * reference. Reading hydrates from the reference, which wins over any inline value; legacy
 * inline turns stay whole.
 */

import { keptText, storedText } from "@niwa-labs/core";
import type { ArtifactRef, ArtifactStore } from "@niwa-labs/core";

import type { AgentTurnQueued } from "./records.ts";

type QueuedTurn = ReturnType<typeof AgentTurnQueued.schema.parse>;

function bytesOf(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** The first part of a text, cut on a character boundary. */
function previewOf(text: string, max: number): string {
  if (text.length <= max) return text;
  let kept = "";
  for (const character of text) {
    if (kept.length + character.length > max) break;
    kept += character;
  }
  return kept;
}

/** Where the host keeps the bytes of an artifact: `<home>/artifacts/<digest without sha256:>`. */
function artifactPath(ref: ArtifactRef): string {
  return `<home>/artifacts/${ref.digest.slice("sha256:".length)}`;
}

/** What a bounded text says about the whole one: its full size and how to read it. */
function boundedTurnText(text: string, ref: ArtifactRef): string {
  const total = bytesOf(text);
  return `${previewOf(text, 160)}… [${String(total)} bytes total; full text is kept as artifact ${artifactPath(ref)} (${String(ref.size)} bytes); the whole turn is delivered to the agent and the artifact file can be read under the host home]`;
}

/** The turn as a record keeps it: a text past the artifact threshold goes to the store, and the record keeps a bounded text and its reference. */
export function keptTurn(turn: QueuedTurn, artifacts: ArtifactStore | undefined): QueuedTurn {
  if (turn.textArtifact !== undefined) return turn;
  const kept = keptText(turn.text, artifacts);
  const artifact = kept.artifact;
  if (artifact === undefined) return turn;
  return { ...turn, text: boundedTurnText(turn.text, artifact), textArtifact: artifact };
}

/** The whole turn a record holds: the artifact wins over the bounded text it was stored with. */
export function hydratedTurn(turn: QueuedTurn, artifacts: ArtifactStore | undefined): QueuedTurn {
  const ref = turn.textArtifact;
  if (ref === undefined) return turn;
  const { textArtifact: _artifact, ...rest } = turn;
  return { ...rest, text: storedText(turn.text, ref, artifacts) };
}
