import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";

import { actionName, seq } from "@niwa-labs/core";
import type { StoredRecord } from "@niwa-labs/core";
import type { NiwaApi } from "@niwa-labs/client";

const HEX_SHA256 = /^[a-f0-9]{64}$/;
const Script = z.object({ file: z.string(), hash: z.string().regex(HEX_SHA256) });
const ManifestSchema = z.object({
  entry: z.string().min(1),
  files: z.record(z.string().min(1), z.string().regex(HEX_SHA256)),
});
const WorkflowVersionSchema = z.object({
  version: z.string().regex(HEX_SHA256),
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

async function readBoundedBytes(path: string): Promise<Buffer | undefined> {
  if (!isAbsolute(path)) return undefined;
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
      if (bytesRead === 0) return bytes.subarray(0, offset);
      offset += bytesRead;
    }
  } catch {
    // The file cannot be read cleanly.
  } finally {
    await file.close();
  }
  return undefined;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function singleFileClosureHash(entryName: string, bytes: Buffer): string {
  return createHash("sha256").update(`${entryName}\0`).update(bytes).update("\0").digest("hex");
}

async function verifyStoredClosure(entryPath: string, entryBytes: Buffer, expectedHash: string): Promise<boolean> {
  const dir = dirname(entryPath);
  if (basename(dir) !== expectedHash) return false;
  const manifestBytes = await readBoundedBytes(`${dir}.json`);
  if (!manifestBytes) return false;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    return false;
  }
  const manifest = ManifestSchema.safeParse(parsedJson);
  if (!manifest.success) return false;
  const entryName = basename(entryPath);
  if (manifest.data.entry !== entryName) return false;
  const entryDigest = sha256(entryBytes);
  if (manifest.data.files[entryName] !== entryDigest) return false;

  const hash = createHash("sha256");
  const root = resolve(dir);
  const paths = Object.keys(manifest.data.files).sort((a, b) => a.localeCompare(b));
  for (const rel of paths) {
    const target = resolve(root, rel);
    const relCheck = relative(root, target);
    if (relCheck === "" || relCheck.startsWith("..") || relCheck.includes(`..${sep}`) || isAbsolute(relCheck)) {
      return false;
    }
    const bytes = rel === entryName ? entryBytes : await readBoundedBytes(target);
    if (!bytes) return false;
    if (sha256(bytes) !== manifest.data.files[rel]) return false;
    hash.update(`${rel}\0`).update(bytes).update("\0");
  }
  return hash.digest("hex") === expectedHash;
}

async function readBoundedSource(path: string, expectedHash?: string): Promise<string | undefined> {
  if (!isAbsolute(path) || !SCRIPT_EXT.test(path)) return undefined;
  const bytes = await readBoundedBytes(path);
  if (!bytes) return undefined;
  if (expectedHash !== undefined) {
    const ok =
      sha256(bytes) === expectedHash ||
      singleFileClosureHash(basename(path), bytes) === expectedHash ||
      (await verifyStoredClosure(path, bytes, expectedHash));
    if (!ok) return undefined;
  }
  return bytes.toString("utf8");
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
    raw = await api.call(
      actionName("workflow.get"),
      version !== undefined ? { id, version, includeSchemas: false } : { id, includeSchemas: false },
    );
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
