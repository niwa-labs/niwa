/**
 * The catalog: what niwa knows about the sessions there are, without copying any of them.
 *
 * It holds a pointer and an index per session. The harness's own transcript is never in here: a
 * reader asks the reading side for it. Whom a session serves is not a field of the session: the
 * attachments are kept apart, each with its source.
 */

import { Address } from "@niwa-labs/core";
import type { ContextMode, McpServerStatus, UsageTotals } from "@niwa-labs/harness";

import type { Goal } from "./contracts.ts";
import type { NiwaSessionId, SessionRef } from "./identity.ts";
import type { LifeState } from "./life.ts";
import type { BelongingSource } from "./records.ts";

/** What niwa knows about one session. Every field but the pointer may be absent. */
export interface SessionEntry {
  readonly ref: SessionRef;
  /** The id niwa gave the session; absent for a session niwa did not start. */
  readonly id?: NiwaSessionId;
  /** The session that started this one, when it was spawned inside another session. */
  readonly parent?: string;
  /** Whether this session was spawned as a subagent inside another session. */
  readonly isSubagent?: boolean;
  /** A readable title, as the reading side gives it. */
  readonly title?: string;
  readonly run?: string | undefined;
  readonly cwd?: string;
  /** The model the harness named for the session; absent until it names one. */
  readonly model?: string;
  /** The reasoning effort chosen for the session, when set. */
  readonly effort?: string;
  /** Ambient workspace/user context isolation mode persisted for this session. */
  readonly context?: ContextMode;
  readonly startedAt?: number;
  /** The last sign of life, when one is known. */
  readonly lastActivityAt?: number;
  /** Aggregated token, cache and USD spend totals across turns that reported usage. */
  readonly usage?: UsageTotals;
  /** Latest known status of each MCP server reported inside this session. */
  readonly mcpServers?: McpServerStatus[];
  /** The session's goal as last persisted: the goal, or null when it was cleared; absent when it never had one. */
  readonly goal?: Goal | null;
  readonly state: LifeState;
}

/** One attachment of a session, from a record of its own. */
export interface Belonging {
  readonly session: SessionRef;
  /** The address the session serves, as a tagged value. */
  readonly to: Address;
  readonly source: BelongingSource;
}

/** The sessions niwa knows: from its own records, and from what the reading sides list. */
export class SessionCatalog {
  private readonly entries = new Map<SessionRef, SessionEntry>();
  private readonly attachments: Belonging[] = [];

  /** Every session, in the order of the pointer. */
  all(): SessionEntry[] {
    return [...this.entries.values()].sort((a, b) => a.ref.localeCompare(b.ref));
  }

  get(ref: SessionRef): SessionEntry | undefined {
    return this.entries.get(ref);
  }

  /** The attachments of the given sessions. */
  belongings(refs: ReadonlySet<SessionRef>): Belonging[] {
    return this.attachments.filter((belonging) => refs.has(belonging.session));
  }

  /** Attach a belonging directly (used when hydrating the catalog from indexed Drizzle tables). */
  addBelonging(belonging: Belonging): void {
    this.attachments.push(belonging);
  }

  /** Put a session in. What is already known is kept: an absent fact never replaces a known one. */
  remember(entry: SessionEntry): void {
    const known = this.entries.get(entry.ref);
    if (known === undefined) {
      this.entries.set(entry.ref, entry);
      return;
    }
    const parent = known.parent ?? entry.parent;
    const isSubagent = known.isSubagent ?? entry.isSubagent;
    this.entries.set(entry.ref, {
      ref: known.ref,
      ...(parent === undefined ? {} : { parent }),
      ...(isSubagent === undefined ? {} : { isSubagent }),
      ...(known.run ?? entry.run ? { run: known.run ?? entry.run } : {}),
      id: known.id ?? entry.id,
      title: known.title ?? entry.title,
      cwd: known.cwd ?? entry.cwd,
      model: known.model ?? entry.model,
      ...(known.effort ?? entry.effort ? { effort: known.effort ?? entry.effort } : {}),
      ...(known.context ?? entry.context ? { context: known.context ?? entry.context } : {}),
      startedAt: known.startedAt ?? entry.startedAt,
      lastActivityAt: known.lastActivityAt ?? entry.lastActivityAt,
      ...(known.usage ?? entry.usage ? { usage: known.usage ?? entry.usage } : {}),
      ...(known.mcpServers ?? entry.mcpServers ? { mcpServers: known.mcpServers ?? entry.mcpServers } : {}),
      ...(known.goal !== undefined || entry.goal !== undefined ? { goal: known.goal !== undefined ? known.goal : entry.goal } : {}),
      state: known.state === "unknown" ? entry.state : known.state,
    });
  }
}
