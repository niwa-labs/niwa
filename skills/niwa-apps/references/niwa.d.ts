/**
 * Ambient TypeScript declarations for the Niwa Apps client bridge (`window.niwa`).
 *
 * Copy into any `.ts` / `.tsx` Niwa App folder (or reference via `/// <reference path="./niwa.d.ts" />`)
 * for full editor and type-checker support. Matches `@niwa-labs/web`'s `/a/_/niwa.js` bridge.
 */

/** Frozen metadata describing the running app version (bootstrapped from `window.__NIWA_APP__`). */
interface NiwaAppMeta {
  readonly id: string;
  readonly version: string;
  readonly title: string;
  /** Session ID that published this version, when published by an agent session. */
  readonly author?: string;
  /** Map of bundle workflow stem (e.g. `"review"`) to registered workflow ID (`"wf-..."`). */
  readonly workflows: Readonly<Record<string, string>>;
}

/** Stored journal record delivered by `niwa.records.read`, `niwa.records.on`, and session streams. */
interface BridgeRecord {
  readonly id: string;
  readonly seq: number;
  readonly stream: string;
  readonly type: string;
  readonly schema: number;
  readonly root: string;
  readonly cause: string | null;
  readonly at: number;
  readonly actor: { readonly kind: "host" | "client" | "handler"; readonly [key: string]: unknown };
  readonly data: unknown;
}

/** Client- and server-side filter for journal reads and live subscriptions. */
interface BridgeRecordQuery {
  /** Exact record types or wildcard prefixes ending with `.*` (e.g. `["commitment.*", "task.finished"]`). */
  readonly types?: readonly string[];
  /** Equality match against `record.data` fields (supports dotted paths). */
  readonly filter?: Readonly<Record<string, unknown>>;
  /** Restrict to a single journal stream. */
  readonly stream?: string;
  /** Starting journal sequence number (non-negative integer). */
  readonly from?: number;
  /** Optional client-side predicate applied after wire filtering. */
  readonly where?: (record: BridgeRecord) => boolean;
}

/** Change notification emitted by `niwa.state.on` for keys in `app:<id>`. */
interface BridgeStateChange {
  readonly key: string;
  readonly value?: unknown;
  readonly version?: number;
  readonly deleted?: boolean;
}

/** Metadata for a persistent file stored under `/api/apps/<id>/files`. */
interface BridgeFileInfo {
  readonly name: string;
  readonly size: number;
  readonly contentType: string;
  readonly updatedAt: number;
  readonly url: string;
}

/** Authenticated viewer info and grant checker returned by `niwa.viewer()`. */
interface BridgeViewer {
  readonly id: string;
  readonly owner: boolean;
  readonly actions: ReadonlySet<string>;
  can(action: string | { readonly name: string }): boolean;
}

type BridgeTheme = "light" | "dark";

/** Event delivered by `niwa.sessions.stream` (and live frames in `niwa.sessions.on(..., { live: true })`). */
type BridgeSessionStreamEvent =
  | { readonly kind: "record"; readonly record: BridgeRecord }
  | { readonly kind: "frame"; readonly channel: string; readonly data: unknown };

/** Error raised by `niwa.call` and bridge helpers when the host or web gateway refuses a request. */
declare class NiwaCallError extends Error {
  override readonly name: "NiwaCallError";
  readonly status: number;
  readonly action?: string;
  constructor(status: number, message: string, action?: string);
}

/** Global `window.niwa` bridge auto-injected at `/a/_/niwa.js`. */
interface NiwaBridge {
  readonly app: NiwaAppMeta;
  readonly CallError: typeof NiwaCallError;

  /** Invoke any permitted host or plugin action via `POST /api/call`. */
  call<T = unknown>(action: string, input?: unknown): Promise<T>;

  /** Read journal history and subscribe to live journal records over one multiplexed SSE stream. */
  readonly records: {
    read(query?: BridgeRecordQuery): Promise<BridgeRecord[]>;
    on(fn: (record: BridgeRecord) => void): () => void;
    on(query: BridgeRecordQuery, fn: (record: BridgeRecord) => void): () => void;
    on(
      query: BridgeRecordQuery | ((record: BridgeRecord) => void),
      fn?: (record: BridgeRecord) => void,
    ): () => void;
  };

  /** Persistent JSON state backed by `kv.*` in namespace `app:<id>`. */
  readonly state: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    set(
      key: string,
      value: unknown,
      opts?: { readonly expectedVersion?: number },
    ): Promise<{ version: number }>;
    delete(key: string, opts?: { readonly expectedVersion?: number }): Promise<void>;
    list(prefix?: string): Promise<Array<{ key: string; value: unknown; version: number }>>;
    on(fn: (change: BridgeStateChange) => void): () => void;
  };

  /** Persistent binary/file storage under `/api/apps/<id>/files` (up to 25 MiB per file). */
  readonly files: {
    list(): Promise<BridgeFileInfo[]>;
    upload(
      fileOrBlob: Blob | ArrayBuffer | Uint8Array | string,
      name?: string,
    ): Promise<BridgeFileInfo>;
    url(name: string): string;
    delete(name: string): Promise<{ deleted: boolean }>;
  };

  /** Start a bundled app workflow (by stem name or `wf-...` ID) and await its final output. */
  run<T = unknown>(name: string, input?: unknown): Promise<T>;

  /** Start a bundled app workflow (by stem name or `wf-...` ID) without waiting for completion. */
  start(name: string, input?: unknown): Promise<{ run: string }>;

  /** Launch, message, read, and live-stream Niwa agent sessions. */
  readonly sessions: {
    start(
      opts: Record<string, unknown>,
    ): Promise<{ session: string; ref?: string; [key: string]: unknown }>;
    send(session: string, text: string, opts?: Record<string, unknown>): Promise<unknown>;
    read(session: string, opts?: Record<string, unknown>): Promise<unknown>;
    on(
      session: string,
      fn: (event: BridgeRecord | BridgeSessionStreamEvent) => void,
      opts?: { readonly live?: boolean },
    ): () => void;
    stream(session: string, fn: (event: BridgeSessionStreamEvent) => void): () => void;
  };

  /** Read and settle open owner/child requests (`request.open`, `request.answer`). */
  readonly requests: {
    open(opts?: Record<string, unknown>): Promise<unknown[]>;
    answer(id: string, answer: unknown): Promise<unknown>;
  };

  /** Inspect the current authenticated viewer and check permitted actions. */
  viewer(): Promise<BridgeViewer>;

  /** Cockpit theme sync and deep-link navigation helpers. */
  readonly ui: {
    readonly theme: BridgeTheme;
    onTheme(fn: (theme: BridgeTheme) => void): () => void;
    navigate(path: string): void;
    openApp(id: string, path?: string): void;
    openSession(id: string): void;
    openRun(id: string): void;
  };
}

declare const niwa: NiwaBridge;

interface Window {
  readonly niwa: NiwaBridge;
  readonly NiwaCallError: typeof NiwaCallError;
  readonly __NIWA_APP__?: Partial<NiwaAppMeta>;
}

interface WindowEventMap {
  "niwa:path": CustomEvent<{ readonly path: string }>;
}
