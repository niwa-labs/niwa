import { open, stat } from "node:fs/promises";

import { InputNotSent, Unavailable, Unsupported, requireAttachments } from "@niwa-labs/harness";
import type { AttachmentCapabilities, HarnessId, PromptAttachment } from "@niwa-labs/harness";

/** Multimodal attachment kinds supported by Claude harnesses. */
export const CLAUDE_ATTACHMENTS: AttachmentCapabilities = {
  image: true,
  file: false,
};

export type ClaudeImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

export interface ResolvedClaudeImage {
  readonly mime: ClaudeImageMediaType;
  readonly base64: string;
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function normalizeImageMime(mime: string): ClaudeImageMediaType | undefined {
  const lower = mime.trim().toLowerCase();
  if (lower === "image/jpg" || lower === "image/jpeg") return "image/jpeg";
  if (lower === "image/png" || lower === "image/gif" || lower === "image/webp") return lower;
  return undefined;
}

function sniffImageMime(bytes: Uint8Array): ClaudeImageMediaType | undefined {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return undefined;
}

async function readBoundedImageFile(
  harness: HarnessId,
  ability: "start" | "send" | "resume",
  filePath: string,
): Promise<{ readonly bytes: Buffer; readonly mime: ClaudeImageMediaType }> {
  const readError = (reason: string): Error => {
    const message = `failed to read image attachment "${filePath}": ${reason}`;
    return ability === "send"
      ? new InputNotSent(harness, "send", message)
      : new Unavailable(harness, "control", ability, message);
  };
  let preStat;
  try {
    preStat = await stat(filePath);
  } catch (error) {
    throw readError(error instanceof Error ? error.message : String(error));
  }
  if (!preStat.isFile()) {
    throw new Unsupported(harness, "control", ability, `image attachment "${filePath}" is not a regular file`);
  }
  if (preStat.size > MAX_IMAGE_BYTES) {
    throw new Unsupported(
      harness,
      "control",
      ability,
      `image attachment "${filePath}" exceeds the ${MAX_IMAGE_BYTES} byte limit`,
    );
  }
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch (error) {
    throw readError(error instanceof Error ? error.message : String(error));
  }
  let bytes: Buffer;
  try {
    const fstat = await handle.stat();
    if (!fstat.isFile()) {
      throw new Unsupported(harness, "control", ability, `image attachment "${filePath}" is not a regular file`);
    }
    if (fstat.size > MAX_IMAGE_BYTES) {
      throw new Unsupported(
        harness,
        "control",
        ability,
        `image attachment "${filePath}" exceeds the ${MAX_IMAGE_BYTES} byte limit`,
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(4096, fstat.size || 4096));
    while (true) {
      const remaining = MAX_IMAGE_BYTES + 1 - total;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_IMAGE_BYTES) {
        throw new Unsupported(
          harness,
          "control",
          ability,
          `image attachment "${filePath}" exceeds the ${MAX_IMAGE_BYTES} byte limit`,
        );
      }
      chunks.push(buf.subarray(0, bytesRead));
    }
    bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } catch (error) {
    if (error instanceof Unsupported) throw error;
    throw readError(error instanceof Error ? error.message : String(error));
  } finally {
    await handle.close().catch(() => undefined);
  }
  const mime = sniffImageMime(bytes);
  if (mime === undefined) {
    throw new Unsupported(
      harness,
      "control",
      ability,
      `image attachment "${filePath}" is not a recognized image (expected PNG, JPEG, GIF, or WebP magic bytes)`,
    );
  }
  return { bytes, mime };
}

/**
 * Validate and resolve image `PromptAttachment` entries into base64 payloads for Claude's
 * Messages API (`image` content blocks) or ACP (`image` content blocks).
 */
export async function resolveClaudeImages(
  harness: HarnessId,
  ability: "start" | "send" | "resume",
  attachments: readonly PromptAttachment[] | undefined,
): Promise<ResolvedClaudeImage[]> {
  requireAttachments(harness, ability, CLAUDE_ATTACHMENTS, attachments);
  if (attachments === undefined || attachments.length === 0) return [];
  const images: ResolvedClaudeImage[] = [];
  for (const attachment of attachments) {
    if ("base64" in attachment.source) {
      const mime = normalizeImageMime(attachment.source.mime);
      if (mime === undefined) {
        throw new Unsupported(harness, "control", ability, `unsupported image mime type "${attachment.source.mime}"`);
      }
      images.push({ mime, base64: attachment.source.base64 });
      continue;
    }
    if ("path" in attachment.source) {
      const { bytes, mime } = await readBoundedImageFile(harness, ability, attachment.source.path);
      images.push({ mime, base64: bytes.toString("base64") });
      continue;
    }
    throw new Unsupported(
      harness,
      "control",
      ability,
      "artifact attachment sources must be resolved to a path or base64 before delivery",
    );
  }
  return images;
}
