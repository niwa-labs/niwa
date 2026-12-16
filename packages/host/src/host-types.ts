// How a host is opened, and what a host is.
import type { Database } from "bun:sqlite";
import type { AccessScope, Caller, Clock, EmitBatch, EmitOptions, Grant, PluginName, Principal, RecordType, ScopePolicyFn, StoredRecord, Token } from "@niwa-labs/core";
import type { AppliedMigration, DrizzleDb, Plugin, SyncResult } from "@niwa-labs/plugin";
import type { NiwaApi } from "@niwa-labs/client";

/** Synchronous Drizzle + SQLite transaction handle on the host itself. */
export interface HostDbTransaction extends Omit<DrizzleDb, "transaction"> {
  readonly client: DrizzleDb;
  readonly sqlite: Database;
  emit<T>(type: RecordType<T>, data: T, opts?: EmitOptions): StoredRecord;
  emitAll<const T extends readonly RecordType<any>[]>(entries: EmitBatch<T, EmitOptions>): StoredRecord[];
  transaction<T>(fn: (tx: HostDbTransaction) => T & SyncResult<T>): T;
}

/** Host-level database surface over `<home>/journal.db` (or `:memory:`). */
export interface HostDb {
  readonly client: DrizzleDb;
  readonly drizzle: DrizzleDb;
  readonly sqlite: Database;
  readonly open: boolean;
  transaction<T>(fn: (tx: HostDbTransaction) => T & SyncResult<T>): T;
  appliedMigrations(plugin?: string): AppliedMigration[];
}

/** How a host is opened. */
export interface HostOptions {
  /** The home of the host: where its journal, its socket and its state live. */
  home: string;
  /**
   * Optional SQLite database override: pass `":memory:"` for an in-memory SQLite database
   * (used by fast tests; socket and keys still live under `home`).
   */
  database?: ":memory:";
  /** Take the journal even from a living holder. */
  takeover?: boolean;
  /** What `niwa.host.stop` does. Default: close the host. A process that serves it ends itself here. */
  onStop?: () => void;
  /**
   * The clock of this host.
   *
   * One host has one clock: everything that asks what time it is, or that waits for a moment to
   * come, asks it. The default is the real clock; a test may give the host a clock it moves by
   * hand, so that a week of work is watched without a week of waiting.
   */
  clock?: Clock;
}

export interface Host extends NiwaApi {
  /**
   * Install or replace plugins, in the order given (same name = replace).
   *
   * Stops at the first plugin that cannot be installed and throws `PluginInstallFailed` naming it:
   * the plugins before it stay installed, the ones after it are not tried.
   */
  use(...plugins: Plugin[]): void;
  /** Remove a plugin's registrations. Its records stay. */
  unload(name: PluginName): void;
  /** The plugin that is installed under this name, as it was given to `use`. */
  installed(name: PluginName): Plugin | undefined;
  /** Open the journal as the only writer, resume work, catch up, listen for clients. */
  serve(): Promise<void>;
  /** Shared SQLite + Drizzle ORM database surface of this host. */
  readonly db: HostDb;
  /**
   * Make a token for a principal, for a process that connects by itself (a plugin that lives out
   * of process, an external client). In-process only: nothing over the wire makes tokens.
   */
  issueToken(principal: Principal, opts?: { grant?: Grant; parent?: Caller }): Token;
  /** Host-only control, outside the action catalogue. Session ids come from session.start/resume. */
  mcpTurnFenceOf(sessionId: string): "protected" | "legacy" | undefined;
  beginMcpTurn(sessionId: string): import("@niwa-labs/core").McpTurn;
  /** Returns false for a closed or superseded turn. */
  endMcpTurn(turn: import("@niwa-labs/core").McpTurn): boolean;
  /**
   * A principal held to its standing grant and to a live policy at once (see `PluginApi.scope`).
   * In-process only: the policy is code.
   */
  scope(principal: Principal, policy: ScopePolicyFn): AccessScope;
  /**
   * Hold every call of a principal to a live policy while the returned binding stands: a session or
   * run turn's direct `niwa.call`, its MCP and the calls nested under it are all held to it. A policy
   * that throws denies the call. Call the returned function to release the binding.
   */
  bindScope(principal: Principal, policy: ScopePolicyFn): () => void;
  /** Declare a principal scoped: with no policy bound, every call it makes is denied. */
  requireScope(principal: Principal): () => void;
}
