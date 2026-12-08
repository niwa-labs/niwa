/**
 * Safe local attachment file reading with regular-file verification, strict byte caps, and
 * magic-byte image sniffing.
 */

import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";

import { Unavailable, Unsupported } from "./capabilities.ts";
import { InputNotSent } from "./delivery.ts";
import type { Harness } from "./instance.ts";

/** Default maximum bytes read for a single attachment file (20 MiB). */
export const DEFAULT_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** Recognized image MIME types detected from magic bytes. */
export type SafeImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** Options for {@link readSafeAttachmentFile}. */
export interface ReadSafeAttachmentOptions {
  /** Maximum permitted file size in bytes. Default: 20 MiB (`20 * 1024 * 1024`). */
  readonly maxBytes?: number;
  /** When `true`, requires magic bytes to match PNG, JPEG, GIF, or WebP and narrows `mime`. */
  readonly expectImage?: boolean;
}

/** Options for {@link readBoundedImageFile}. */
export interface ReadBoundedImageOptions {
  /** Maximum permitted file size in bytes. Default: 20 MiB (`DEFAULT_MAX_ATTACHMENT_BYTES`). */
  readonly maxBytes?: number;
  /** Path label used in error messages (e.g. caller-relative path when `filePath` was resolved against `cwd`). */
  readonly displayPath?: string;
}

/** Validated attachment bytes and sniffed image MIME (when recognized). */
export interface SafeAttachmentFile<Mime extends SafeImageMime | undefined = SafeImageMime | undefined> {
  readonly data: Buffer;
  readonly base64: string;
  readonly mime: Mime;
  readonly size: number;
}

/** Internal marker for policy/format rejections (non-regular file, size cap, invalid magic bytes). */
class AttachmentValidationError extends Error {}

/**
 * Sniff an image MIME type strictly from magic bytes:
 * - PNG: `89 50 4E 47`
 * - JPEG: `FF D8 FF`
 * - GIF: `47 49 46 38` (`GIF8`)
 * - WebP: `RIFF....WEBP`
 *
 * Returns `undefined` for any other content; never falls back to a default MIME type.
 */
export function sniffImageMime(bytes: Uint8Array): SafeImageMime | undefined {
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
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

/**
 * Safely read a local attachment file into memory:
 * 1. Verifies the target is a regular file via `stat` before opening (avoiding FIFO/device hangs)
 *    and again via `fstat` on the opened descriptor (preventing TOCTOU swaps to non-regular files).
 * 2. Enforces `maxBytes` (default 20 MiB) both before reading and incrementally while reading so
 *    host memory is strictly bounded.
 * 3. Sniffs real magic bytes when `expectImage: true` — never trusts file extensions and never
 *    defaults unknown content to `"image/png"`.
 */
export function readSafeAttachmentFile(
  filePath: string,
  opts: ReadSafeAttachmentOptions & { readonly expectImage: true },
): Promise<SafeAttachmentFile<SafeImageMime>>;
export function readSafeAttachmentFile(
  filePath: string,
  opts?: ReadSafeAttachmentOptions,
): Promise<SafeAttachmentFile<SafeImageMime | undefined>>;
export async function readSafeAttachmentFile(
  filePath: string,
  opts: ReadSafeAttachmentOptions = {},
): Promise<SafeAttachmentFile<SafeImageMime | undefined>> {
  return readAttachmentCore(filePath, opts, filePath);
}

/**
 * Read and validate a local image attachment for a harness control operation, mapping policy
 * rejections (non-regular file, exceeding `maxBytes`, or unrecognized magic bytes) to `Unsupported`
 * and file-system read failures to `InputNotSent` (for `"send"`) or `Unavailable` (for `"start"` / `"resume"`).
 */
export async function readBoundedImageFile(
  harness: Harness["id"],
  ability: "start" | "send" | "resume",
  filePath: string,
  opts: ReadBoundedImageOptions = {},
): Promise<SafeAttachmentFile<SafeImageMime>> {
  const label = opts.displayPath ?? filePath;
  try {
    return (await readAttachmentCore(
      filePath,
      { expectImage: true, maxBytes: opts.maxBytes },
      label,
    )) as SafeAttachmentFile<SafeImageMime>;
  } catch (error) {
    if (error instanceof AttachmentValidationError) {
      throw new Unsupported(harness, "control", ability, `image ${error.message}`);
    }
    if (error instanceof RangeError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    const detail = `could not read image attachment "${label}": ${reason}`;
    throw ability === "send"
      ? new InputNotSent(harness, "send", detail)
      : new Unavailable(harness, "control", ability, detail);
  }
}

async function readAttachmentCore(
  filePath: string,
  opts: ReadSafeAttachmentOptions,
  label: string,
): Promise<SafeAttachmentFile<SafeImageMime | undefined>> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError(`maxBytes must be a non-negative finite number, got ${String(maxBytes)}`);
  }

  // Stat before open so FIFOs or blocking device nodes are rejected without blocking `open()`.
  const preStat = await stat(filePath);
  if (!preStat.isFile()) {
    throw new AttachmentValidationError(`attachment "${label}" is not a regular file`);
  }
  if (preStat.size > maxBytes) {
    throw new AttachmentValidationError(
      `attachment "${label}" is ${String(preStat.size)} bytes, exceeding the ${String(maxBytes)} byte limit`,
    );
  }

  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
  const handle = await open(filePath, flags);
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      throw new AttachmentValidationError(`attachment "${label}" is not a regular file`);
    }
    if (fdStat.size > maxBytes) {
      throw new AttachmentValidationError(
        `attachment "${label}" is ${String(fdStat.size)} bytes, exceeding the ${String(maxBytes)} byte limit`,
      );
    }

    // Read in bounded chunks so a growing file or pseudo-file cannot exceed `maxBytes`.
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(1, maxBytes + 1));
    const scratch = Buffer.allocUnsafe(chunkSize);
    for (;;) {
      const remainingAllowance = maxBytes - total + 1;
      const toRead = Math.min(scratch.length, remainingAllowance);
      const { bytesRead } = await handle.read(scratch, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new AttachmentValidationError(
          `attachment "${label}" exceeds the ${String(maxBytes)} byte limit`,
        );
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }

    const data = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    const mime = sniffImageMime(data);
    if (opts.expectImage === true && mime === undefined) {
      throw new AttachmentValidationError(
        `attachment "${label}" is not a recognized image (magic bytes did not match PNG, JPEG, GIF, or WebP)`,
      );
    }

    return {
      data,
      base64: data.toString("base64"),
      mime,
      size: data.byteLength,
    };
  } finally {
    await handle.close();
  }
}
