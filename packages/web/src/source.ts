import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";

import { actionName, seq } from "@niwa-labs/core";
import type { StoredRecord } from "@niwa-labs/core";
import type { NiwaApi } from "@niwa-labs/client";

const Script = z.object({ file: z.string(), hash: z.string().regex(/^[a-f0-9]{64}$/) });
const WorkflowVersionSchema = z.object({
  version: z.string().regex(/^[a-f0-9]{64}$/),
  file: z.string(),
  stored: z.string().optional(),
  candidate: z.boolean().optional(),
  superseded: z.boolean().optional(),
});
const WorkflowEntitySchema = z.object({
  id: z.string().min(1),
  versions: z.array(WorkflowVersionSchema),
});
const SCRIPT_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const MAX_SOURCE_BYTES = 1024 * 1024;

function isWorkflowActor(actor: StoredRecord["actor"]): boolean {
  if (actor.kind === "host") return true;
  if (actor.kind === "handler" && actor.handler.startsWith("workflow/")) return true;
  return false;
}

async function readBoundedSource(path: string, expectedSha256?: string): Promise<string | undefined> {
  if (!isAbsolute(path) || !SCRIPT_EXT.test(path)) return undefined;
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return undefined;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return undefined;
    // The extra byte distinguishes EOF from a file that grew after stat.
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) {
        const source = bytes.subarray(0, offset);
        if (expectedSha256 !== undefined && createHash("sha256").update(source).digest("hex") !== expectedSha256) {
          return undefined;
        }
        return source.toString("utf8");
      }
      offset += bytesRead;
    }
  } catch {
    // The recorded version cannot be read from this file anymore.
  } finally {
    await file.close();
  }
  return undefined;
}

/** Only return the exact bytes witnessed by the workflow plugin when this run started. */
export async function runSource(api: NiwaApi, position: number): Promise<string | undefined> {
  const [record] = await api.records.read({ from: seq(position - 1), limit: 1 });
  if (record?.seq !== position || record.type !== "workflow.run.started" || !isWorkflowActor(record.actor)) return;
  const data = Script.safeParse(record.data);
  if (!data.success) return;
  return readBoundedSource(data.data.file, data.data.hash);
}

/** Return the stored (or registered) script file of a registered workflow version, for the owner. */
export async function workflowSource(api: NiwaApi, id: string, version?: string): Promise<string | undefined> {
  let raw: unknown;
  try {
    raw = await api.call(actionName("workflow.get"), { id });
  } catch {
    return undefined;
  }
  const parsed = WorkflowEntitySchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const chosen =
    version !== undefined
      ? parsed.data.versions.find((entry) => entry.version === version)
      : parsed.data.versions.filter((entry) => !entry.candidate && !entry.superseded).at(-1) ?? parsed.data.versions.at(-1);
  if (!chosen) return undefined;
  if (chosen.stored !== undefined) {
    const stored = await readBoundedSource(chosen.stored);
    if (stored !== undefined) return stored;
  }
  return readBoundedSource(chosen.file);
}
