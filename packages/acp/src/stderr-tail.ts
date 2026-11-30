/**
 * Bounded UTF-8 ring-buffer for capturing the tail of a child process's stderr.
 *
 * Keeps at most `maxBytes` of the most recent bytes written so a noisy agent process can never
 * grow memory without bound while preserving the tail needed for failure diagnostics and artifacts.
 */

/** Default byte cap for {@link StderrTail} (64 KiB). */
export const DEFAULT_STDERR_TAIL_BYTES = 64 * 1024;

/** Bounded byte ring-buffer that retains the tail of UTF-8 stderr output. */
export class StderrTail {
  readonly maxBytes: number;
  #chunks: Array<Buffer | undefined> = [];
  #start = 0;
  #bytes = 0;
  #truncated = false;

  constructor(maxBytes: number = DEFAULT_STDERR_TAIL_BYTES) {
    if (!Number.isFinite(maxBytes) || maxBytes < 0) {
      throw new RangeError(`maxBytes must be a non-negative finite number, got ${String(maxBytes)}`);
    }
    this.maxBytes = Math.floor(maxBytes);
  }

  /** Number of bytes currently retained in the buffer. */
  get bytes(): number {
    return this.#bytes;
  }

  /** Whether older bytes were evicted to stay within `maxBytes`. */
  get truncated(): boolean {
    return this.#truncated;
  }

  /** Append a string or byte chunk, evicting the oldest bytes past `maxBytes`. */
  push(chunk: string | Uint8Array): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    if (buf.length === 0) return;
    if (this.maxBytes === 0) {
      this.#truncated = true;
      return;
    }
    if (buf.length >= this.maxBytes) {
      if (buf.length > this.maxBytes || this.#bytes > 0) this.#truncated = true;
      this.#chunks = [Buffer.from(buf.subarray(buf.length - this.maxBytes))];
      this.#start = 0;
      this.#bytes = this.maxBytes;
      return;
    }
    this.#chunks.push(buf);
    this.#bytes += buf.length;
    while (this.#bytes > this.maxBytes) {
      this.#truncated = true;
      const overflow = this.#bytes - this.maxBytes;
      const head = this.#chunks[this.#start];
      if (head === undefined) break;
      if (head.length <= overflow) {
        this.#bytes -= head.length;
        this.#chunks[this.#start] = undefined;
        this.#start += 1;
      } else {
        this.#chunks[this.#start] = Buffer.from(head.subarray(overflow));
        this.#bytes -= overflow;
      }
    }
    if (this.#start > 32 && this.#start * 2 >= this.#chunks.length) {
      this.#chunks = this.#chunks.slice(this.#start);
      this.#start = 0;
    }
  }

  /** Decode the retained tail as UTF-8, skipping any broken leading continuation bytes after eviction. */
  text(): string {
    if (this.#bytes === 0) return "";
    const active = this.#chunks.slice(this.#start).filter((chunk): chunk is Buffer => chunk !== undefined);
    if (active.length === 0) return "";
    const combined = active.length === 1 ? active[0]! : Buffer.concat(active, this.#bytes);
    if (!this.#truncated) return combined.toString("utf8");
    let offset = 0;
    // If eviction cut into the middle of a multi-byte UTF-8 sequence, drop the orphaned continuation bytes (10xxxxxx).
    while (offset < combined.length && (combined[offset]! & 0b1100_0000) === 0b1000_0000) {
      offset += 1;
    }
    return (offset === 0 ? combined : combined.subarray(offset)).toString("utf8");
  }

  /** Discard all buffered bytes and reset truncation state. */
  clear(): void {
    this.#chunks = [];
    this.#start = 0;
    this.#bytes = 0;
    this.#truncated = false;
  }
}
