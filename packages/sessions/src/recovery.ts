import { AccessClosed, actionRef, record } from "@niwa-labs/core";
import type { JournalReader, RecordTypeName, Seq } from "@niwa-labs/core";
import { BoxAccessSchema } from "@niwa-labs/sandbox";
import { z } from "zod";

import { SessionRefInput, SessionTurnHandle } from "./actions.ts";
import { SessionRefSchema } from "./identity.ts";
import {
  DeliveryReceiptSchema, SessionDetached, SessionEnded, SessionInputSending, SessionInputSettled, SessionMarked,
  SessionStarted, SessionTransferred, SessionTurnEnded, SessionTurnStarted,
} from "./records.ts";
import { VisibleActionsInputSchema } from "./visible.ts";

export const SessionRecoveryClaimed = record("session.recovery-claimed", z.object({
  session: SessionRefSchema,
  run: z.string(),
  version: z.number().int().positive(),
  operation: z.string().min(1),
  digest: z.string().min(1),
  evidence: z.string().min(1),
  mark: z.string().min(1),
}), { providerOnly: "sessions" });

const Blocker = z.enum([
  "not-workflow-session", "execution-grant-open", "session-not-ended", "session-grant-open",
  "missing-cwd", "cold-attach-unsupported", "process-still-owned", "attachment-uncertain", "already-recovered",
]);

export const SessionRecoveryDiagnosis = z.object({
  ref: SessionRefSchema,
  version: z.number().int().nonnegative(),
  run: z.string().optional(),
  blockers: z.array(Blocker),
  evidence: z.array(z.object({
    record: z.string(),
    reason: z.enum(["input-unsettled", "input-possibly-sent", "turn-unsettled", "turn-unknown", "turn-interrupted", "turn-failed"]),
    operation: z.string().optional(),
    turn: z.number().int().positive().optional(),
  })),
  previousOperation: z.string().optional(),
});

export const sessionRecoveryInspect = actionRef("session.recovery-inspect", {
  description: "Inspect a workflow session's recovery prerequisites and ambiguous inputs or turns. Owner only.",
  input: z.object({ session: SessionRefInput }),
  output: SessionRecoveryDiagnosis,
});

export const sessionRecover = actionRef("session.recover", {
  description: "Cold-attach this exact ended workflow session as an independent boxed session with new authority, and send a tracked message once under the given operation. Owner only. Supply the version from session.recovery-inspect and the evidence used to reconcile prior effects.",
  input: z.object({
    session: SessionRefInput,
    version: z.number().int().positive(),
    operation: z.string().min(1).max(120),
    evidence: z.string().trim().min(1).max(4096),
    message: z.string().min(1).refine(text => text.trim().length > 0),
    visible: VisibleActionsInputSchema.optional(),
    box: BoxAccessSchema.optional(),
  }).strict(),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("accepted"), ref: SessionRefSchema, receipt: DeliveryReceiptSchema, handle: SessionTurnHandle }),
    z.object({ status: z.enum(["attachment-uncertain", "possibly-sent", "unsent"]), ref: SessionRefSchema, reason: z.string() }),
  ]),
});

export function recoveryFacts(journal: JournalReader, session: z.infer<typeof SessionRefSchema>) {
  const rows = (type: RecordTypeName, after?: Seq) => journal.find({ type, field: "session", equals: session, after });
  const original = rows(SessionStarted.name)[0];
  const latest = rows(SessionStarted.name).at(-1);
  const source = original && SessionStarted.schema.parse(original.data);
  const transferredRow = rows(SessionTransferred.name, original?.seq).at(-1);
  const transferred = transferredRow && SessionTransferred.schema.parse(transferredRow.data);
  const ownerRun = transferred?.toRun ?? source?.run;
  const claimRow = rows(SessionRecoveryClaimed.name).at(-1);
  const claim = claimRow && SessionRecoveryClaimed.schema.parse(claimRow.data);
  const end = rows(SessionEnded.name, original?.seq).at(-1);
  const detached = rows(SessionDetached.name, original?.seq).at(-1);
  const marks = rows(SessionMarked.name);
  const closed = (kind: "run" | "session", id: string) => journal.find({
    type: AccessClosed.name, field: "principal.id", equals: id,
  }).findLast(row => AccessClosed.schema.parse(row.data).principal.kind === kind);
  const runClosed = ownerRun && closed("run", ownerRun);
  const markClosures = marks.map(row => closed("session", SessionMarked.schema.parse(row.data).mark));
  const diagnosis: z.infer<typeof SessionRecoveryDiagnosis> = {
    ref: session, version: Math.max(latest?.seq ?? 0, end?.seq ?? 0, detached?.seq ?? 0, transferredRow?.seq ?? 0,
      runClosed ? runClosed.seq : 0, claimRow?.seq ?? 0, ...marks.map(row => row.seq), ...markClosures.map(row => row?.seq ?? 0)),
    run: ownerRun, blockers: [], evidence: [], previousOperation: claim?.operation,
  };
  if (ownerRun === undefined) diagnosis.blockers.push("not-workflow-session");
  if (source?.cwd === undefined) diagnosis.blockers.push("missing-cwd");
  if (!runClosed) diagnosis.blockers.push("execution-grant-open");
  if (end === undefined) diagnosis.blockers.push("session-not-ended");
  if (marks.length === 0 || markClosures.some(row => row === undefined)) diagnosis.blockers.push("session-grant-open");
  if (claimRow !== undefined) diagnosis.blockers.push(latest?.seq !== original?.seq ? "already-recovered" : "attachment-uncertain");

  const settlements = new Map(rows(SessionInputSettled.name).map(row => {
    const data = SessionInputSettled.schema.parse(row.data);
    return [data.operation, { row, data }] as const;
  }));
  const endings = new Map(rows(SessionTurnEnded.name).map(row => {
    const data = SessionTurnEnded.schema.parse(row.data);
    return [data.turn, { row, data }] as const;
  }));
  const turns = new Map(rows(SessionTurnStarted.name).map(row => [SessionTurnStarted.schema.parse(row.data).turn, row] as const));
  for (const row of rows(SessionInputSending.name)) {
    const { operation } = SessionInputSending.schema.parse(row.data);
    const settled = settlements.get(operation);
    if (settled === undefined || settled.row.seq < row.seq) {
      diagnosis.evidence.push({ reason: "input-unsettled", record: row.id, operation });
    } else if (settled.data.outcome.status === "possibly-sent") {
      diagnosis.evidence.push({ reason: "input-possibly-sent", record: settled.row.id, operation });
    } else if (settled.data.outcome.status === "accepted" && settled.data.outcome.receipt.turn !== undefined) {
      if (!turns.has(settled.data.outcome.receipt.turn)) turns.set(settled.data.outcome.receipt.turn, settled.row);
    }
    diagnosis.version = Math.max(diagnosis.version, row.seq);
  }
  for (const [turn, row] of turns) {
    const ended = endings.get(turn);
    if (ended === undefined) diagnosis.evidence.push({ reason: "turn-unsettled", record: row.id, turn });
    diagnosis.version = Math.max(diagnosis.version, row.seq);
  }
  for (const [turn, { row, data: { how } }] of endings) {
    if (how !== undefined && how !== "completed") diagnosis.evidence.push({ reason: `turn-${how}`, record: row.id, turn });
    diagnosis.version = Math.max(diagnosis.version, row.seq);
  }
  for (const { row } of settlements.values()) diagnosis.version = Math.max(diagnosis.version, row.seq);
  return { diagnosis, source, latest, claim };
}
