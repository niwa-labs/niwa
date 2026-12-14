/**
 * NDJSON framing for the niwa wire: zero external dependencies so both the full client and the
 * lightweight socket client share the exact same line decoder and safety limits.
 */

/** The largest pending line the decoder accepts, in characters: a UTF-8 char takes up to 4 bytes. */
export const DEFAULT_MAX_LINE_LENGTH = 8 * 1024 * 1024;

/** What the decoder does with a line it could not use. */
export interface LineDecoderOptions {
  /** Called for a line that is not valid JSON. The line is dropped: the framing is intact. */
  onError?: (error: Error, line: string) => void;
  /** The largest pending line accepted, in characters. Default 8 MiB; past that the decoder gives up. */
  maxLineLength?: number;
}

/**
 * A decoder: bytes in, messages out. Chunks arrive in whatever sizes the socket chose, so a
 * message can be split across several of them and several messages can arrive in one; the
 * decoder buffers what is left of a line and hands over one message per complete line.
 */
export function lineDecoder(
  onMessage: (m: unknown) => void,
  opts?: LineDecoderOptions,
): (chunk: Uint8Array | string) => void {
  const maxLineLength = opts?.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH;
  const onError = opts?.onError;
  const decoder = new TextDecoder();
  let pending = "";
  let scanned = 0; // the part of `pending` that is known to hold no newline
  let stopped = false;

  return (chunk: Uint8Array | string): void => {
    if (stopped) return;
    pending += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let start = 0;
    for (;;) {
      const end = pending.indexOf("\n", Math.max(start, scanned));
      if (end === -1) break;
      const line = pending.slice(start, end);
      start = end + 1;
      if (line.length > maxLineLength) {
        // The limit holds for a line however the socket cut it: a complete line is judged like its remainder.
        stopped = true;
        pending = "";
        onError?.(new Error(`a wire line longer than ${maxLineLength} characters was refused`), line.slice(0, 200));
        return;
      }
      const text = line.trim();
      if (text.length === 0) continue; // a blank line is a keep-alive, not a message
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch (error) {
        onError?.(error instanceof Error ? error : new Error("not valid JSON"), line);
        continue;
      }
      onMessage(value);
    }
    pending = pending.slice(start);
    scanned = pending.length;
    if (pending.length > maxLineLength) {
      stopped = true;
      const head = pending.slice(0, 200);
      pending = "";
      onError?.(new Error(`a wire line longer than ${maxLineLength} characters was refused`), head);
    }
  };
}
