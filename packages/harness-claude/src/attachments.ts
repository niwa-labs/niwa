import { readFile } from "node:fs/promises";
import { extname } from "node:path";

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

const MIME_BY_EXT: Readonly<Record<string, ClaudeImageMediaType>> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function normalizeImageMime(mime: string): ClaudeImageMediaType | undefined {
  const lower = mime.trim().toLowerCase();
  if (lower === "image/jpg" || lower === "image/jpeg") return "image/jpeg";
  if (lower === "image/png" || lower === "image/gif" || lower === "image/webp") return lower;
  return undefined;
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
      const ext = extname(attachment.source.path).toLowerCase();
      const mime = MIME_BY_EXT[ext];
      if (mime === undefined) {
        throw new Unsupported(harness, "control", ability, `unsupported image extension "${ext || "(none)"}"`);
      }
      let data: Buffer;
      try {
        data = await readFile(attachment.source.path);
      } catch (error) {
        const message = `failed to read image attachment "${attachment.source.path}": ${error instanceof Error ? error.message : String(error)}`;
        throw ability === "send"
          ? new InputNotSent(harness, "send", message)
          : new Unavailable(harness, "control", ability, message);
      }
      images.push({ mime, base64: data.toString("base64") });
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
