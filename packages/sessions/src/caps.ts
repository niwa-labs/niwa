/**
 * Host capacity admission facade over the durable `OperationsLedger` and `QuotaPolicy`.
 *
 * Replaces legacy in-memory `HarnessCaps` with multi-scope subscription pool + nested lane +
 * legacy `caps` admission, FIFO fairness, fail-fast `tryAdmit` (`BUSY` / `LIMIT` with
 * `retryAfterMs`), and `AbortSignal` cancellation.
 *
 * Keeps a clean `Slot` handle contract (`beginDispatch`, `reached`, `release`, `fail`, `lease`)
 * so every turn-bearing operation (`session.start` with non-empty prompt, `session.resume` with
 * prompt, `session.send`, `session.turn-send`, `session.turn`, `session.turn-submit`,
 * `session.ask`, provider-backed `session.compact`, and `session.message.send`) routes through
 * ONE admission path while empty starts, `interrupt`, and `end` consume zero capacity.
 */

import { CallError } from "@niwa-labs/core";
import type { DeliveryReceipt } from "@niwa-labs/harness";

import type { OriginKind } from "./contracts.ts";
import type { SessionRef } from "./identity.ts";
import type { OperationsLedger, ReservedLease, StoredOperationPolicy, TryAdmitResult } from "./operations.ts";
import type { QuotaPolicy, RouteSnapshot } from "./quota.ts";

/** One admitted capacity lease held across dispatch and execution until definitive terminal evidence. */
export interface Slot {
  /** Underlying durable reservation lease (absent only for borrowed live-steering/nested-ask slots). */
  readonly lease?: ReservedLease;
  /** Resolved immutable route snapshot for this attempt. */
  readonly route?: RouteSnapshot;
  /** CAS pre-dispatch transition (`reserved -> dispatching`), rechecking cancellation, grants, and gates. */
  beginDispatch?(opts?: { readonly signal?: AbortSignal; readonly checkAuthority?: () => void }): void;
  /** The call reached a session: binds provisional session ref and transitions `dispatching -> running`. */
  reached(ref: SessionRef, receipt: DeliveryReceipt | undefined, adapterId?: string): void;
  /** The call completed or failed before starting a running turn: release the reservation / charge. */
  release(reason?: string): void;
}

/** No-op borrowed slot used ONLY when a nested fallback send borrows an already-held ask or live-steer lease. */
export const BORROWED_SLOT: Slot = {
  reached() {},
  release() {},
};

export interface AdmissionRequest {
  readonly op?: string;
  readonly actor: string;
  readonly clientKey?: string;
  readonly digest?: string;
  readonly action: string;
  readonly harness: string;
  readonly model?: string;
  readonly bindingDefaultModel?: string;
  readonly session?: SessionRef;
  readonly originKind?: OriginKind;
  readonly originLabel?: string;
  readonly run?: string;
  readonly step?: string;
  readonly deadline?: number;
  readonly inputPayload?: unknown;
  readonly grantRef?: string;
  readonly policy?: StoredOperationPolicy;
  readonly signal?: AbortSignal;
}

/**
 * Unified admission controller over `OperationsLedger` + `QuotaPolicy`.
 */
export class Admission {
  readonly #ledger: OperationsLedger;
  readonly #policy: QuotaPolicy;

  constructor(ledger: OperationsLedger, policy: QuotaPolicy) {
    this.#ledger = ledger;
    this.#policy = policy;
  }

  /** Configured legacy per-harness ceiling, if any. */
  capOf(harness: string): number | undefined {
    return this.#policy.capOf(harness);
  }

  /** Resolve `(harness, model?)` into an immutable `RouteSnapshot`. */
  resolve(harness: string, model?: string, bindingDefaultModel?: string): RouteSnapshot {
    return this.#policy.resolve(harness, model, bindingDefaultModel);
  }

  /** Wake the FIFO scheduler when a turn settles, detaches, or a session ends. */
  notify(): void {
    this.#ledger.drain();
  }

  /**
   * Non-blocking fail-fast admission (`session.message.send` and interactive immediate callers).
   * Atomically reserves all required scopes or returns `BUSY` / `LIMIT` (with `retryAfterMs` when known).
   */
  tryAdmit(req: {
    readonly actor: string;
    readonly action: string;
    readonly harness: string;
    readonly model?: string;
    readonly bindingDefaultModel?: string;
    readonly session?: SessionRef;
    readonly originKind?: OriginKind;
    readonly signal?: AbortSignal;
  }): { readonly ok: true; readonly slot: Slot } | Exclude<TryAdmitResult, { readonly ok: true }> {
    const route = this.#policy.resolve(req.harness, req.model, req.bindingDefaultModel);
    const result = this.#ledger.tryAdmit({
      actor: req.actor,
      action: req.action,
      route,
      ...(req.session === undefined ? {} : { session: req.session }),
      ...(req.originKind === undefined ? {} : { originKind: req.originKind }),
      ...(req.signal === undefined ? {} : { signal: req.signal }),
    });
    if (!result.ok) return result;
    return { ok: true, slot: this.#wrapLease(result.lease, req.signal) };
  }

  /**
   * Abort-safe blocking FIFO admission for direct SDK/action calls.
   * Waits until all required scopes (pool, nested lane, legacy cap, smoothing gates) are atomically reserved.
   */
  async admit(req: AdmissionRequest): Promise<Slot> {
    const route = this.#policy.resolve(req.harness, req.model, req.bindingDefaultModel);
    const lease = await this.#ledger.admit({
      ...(req.op === undefined ? {} : { op: req.op }),
      actor: req.actor,
      ...(req.clientKey === undefined ? {} : { clientKey: req.clientKey }),
      ...(req.digest === undefined ? {} : { digest: req.digest }),
      action: req.action,
      ...(req.inputPayload === undefined ? {} : { inputPayload: req.inputPayload }),
      ...(req.grantRef === undefined ? {} : { grantRef: req.grantRef }),
      ...(req.originKind === undefined ? {} : { originKind: req.originKind }),
      ...(req.originLabel === undefined ? {} : { originLabel: req.originLabel }),
      ...(req.run === undefined ? {} : { run: req.run }),
      ...(req.step === undefined ? {} : { step: req.step }),
      ...(req.session === undefined ? {} : { session: req.session }),
      route,
      ...(req.deadline === undefined ? {} : { deadline: req.deadline }),
      ...(req.policy === undefined ? {} : { policy: req.policy }),
      ...(req.signal === undefined ? {} : { signal: req.signal }),
    });
    return this.#wrapLease(lease, req.signal);
  }

  /**
   * Check whether a live steer (`into: "turn"`) may safely borrow the running attempt's exact lease
   * on the same route (never bypasses for a merely busy session or mismatched route!).
   */
  borrowIfSteerable(session: SessionRef, harness: string, model?: string): Slot | undefined {
    const route = this.#policy.resolve(harness, model);
    const running = this.#ledger.canBorrowRunningAttempt(session, route);
    if (running === undefined) return undefined;
    return BORROWED_SLOT;
  }

  /** Wrap an already-reserved (or already-dispatched) `ReservedLease` in a `Slot`. */
  wrapLease(lease: ReservedLease, signal?: AbortSignal, alreadyDispatched = false): Slot {
    return this.#wrapLease(lease, signal, alreadyDispatched);
  }

  #wrapLease(lease: ReservedLease, defaultSignal?: AbortSignal, alreadyDispatched = false): Slot {
    let dispatched = alreadyDispatched;
    let settled = false;
    let runningBound = false;

    return {
      lease,
      route: lease.route,
      beginDispatch: (opts) => {
        if (dispatched || settled) return;
        const outcome = this.#ledger.beginDispatch(lease, {
          signal: opts?.signal ?? defaultSignal,
          checkAuthority: opts?.checkAuthority,
        });
        if (outcome.status === "dispatched") {
          dispatched = true;
          return;
        }
        settled = true;
        if (outcome.status === "cancelled") {
          const err = new Error(outcome.reason);
          err.name = "AbortError";
          throw err;
        }
        throw new CallError({
          code: outcome.status === "expired" ? "LIMIT" : "BUSY",
          retryable: outcome.status === "requeued",
          message: outcome.reason,
        });
      },
      reached: (ref, receipt, adapterId) => {
        if (settled) return;
        if (!dispatched) {
          // Ensure pre-dispatch CAS committed even for callers that call `reached()` directly.
          const outcome = this.#ledger.beginDispatch(lease, { signal: defaultSignal });
          if (outcome.status !== "dispatched") {
            settled = true;
            return;
          }
          dispatched = true;
        }
        // A message handled immediately without starting a turn, or joined into an already running
        // turn, releases its charge immediately; a started/queued turn keeps its charge until follow() settles it!
        if (receipt === undefined || receipt.status === "handled" || receipt.status === "delivered") {
          settled = true;
          this.#ledger.recordSuccess({ op: lease.op, attempt: lease.attempt, session: ref });
          return;
        }
        runningBound = true;
        this.#ledger.markRunning({
          op: lease.op,
          attempt: lease.attempt,
          session: ref,
          ...(adapterId === undefined ? {} : { adapterId }),
          receiptPayload: receipt,
        });
      },
      release: (reason) => {
        if (settled || runningBound) return;
        settled = true;
        if (!dispatched) {
          this.#ledger.releaseBeforeDelivery(lease.op, lease.attempt, reason ?? "released-before-delivery");
        } else {
          this.#ledger.recordSuccess({ op: lease.op, attempt: lease.attempt });
        }
      },
    };
  }
}

/**
 * Throw a structured `CallError` matching Section 2.2 fail-fast refusal rules (`BUSY` / `LIMIT`,
 * attaching `retryAfterMs` ONLY when a concrete deadline bound is known).
 */
export function failFastError(
  refusal: Exclude<TryAdmitResult, { readonly ok: true }>,
  currentRev?: number,
): CallError {
  return new CallError({
    code: refusal.code,
    retryable: refusal.retryable,
    ...(currentRev === undefined ? {} : { currentRev }),
    ...(refusal.retryAfterMs === undefined ? {} : { retryAfterMs: refusal.retryAfterMs }),
    message: refusal.reason,
  });
}
