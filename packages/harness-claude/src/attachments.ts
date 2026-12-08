import { Unsupported, readBoundedImageFile, requireAttachments } from "@niwa-labs/harness";
import type { AttachmentCapabilities, HarnessId, PromptAttachment, SafeImageMime } from "@niwa-labs/harness";

/** Multimodal attachment kinds supported by Claude harnesses. */
export const CLAUDE_ATTACHMENTS: AttachmentCapabilities = {
  image: true,
  file: false,
};

export type ClaudeImageMediaType = SafeImageMime;

export interface ResolvedClaudeImage {
  readonly mime: ClaudeImageMediaType;
  readonly base64: string;
}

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
      const { base64, mime } = await readBoundedImageFile(harness, ability, attachment.source.path);
      images.push({ mime, base64 });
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
