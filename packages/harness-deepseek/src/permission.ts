/**
 * What DeepSeek's ACP bridge asks of its client in the middle of a turn, as niwa's common
 * questions ("reverse requests"). Pure mapping: the wiring (who is asked, when the wait is over,
 * what is written back) is the control side's.
 *
 * The bridge offers one-shot choices only. Its `approval/request` waterfall offers exactly two
 * options — `allow-once` (`allow_once`) and `reject-once` (`reject_once`) — and never infers a
 * durable grant from an unknown client response. So a lasting choice (`allow_always`,
 * `reject_always`) is never picked here either: only the once-only ones are offered to a person,
 * and only an explicit permission picks `allow_once`.
 *
 * The request itself carries the tool call and the options the bridge offered. Nothing else of the
 * agent's own protocol reaches niwa: DeepSeek's ACP bridge has no elicitation, no filesystem
 * request and no terminal request, and the permission it asks is the whole of what it asks.
 */

import { ACP_PERMISSION_CANCELLED, acpPermissionAsk } from "@niwa-labs/acp";
import type { AcpPermissionAsk, AcpPermissionOutcome } from "@niwa-labs/acp";

/**
 * What an answer to `session/request_permission` is, in the agent's words.
 *
 * `cancelled` is the refusal of the request itself: the agent is told nobody answered, so it must
 * not go on with the call. `selected` names one of the options the agent offered.
 */
export type PermissionOutcome = AcpPermissionOutcome;

/** A permission request, as a question, and how an answer to it goes back. */
export type PermissionAsk = AcpPermissionAsk;

/** The outcome of a permission request that ends without an answer. */
export const CANCELLED: PermissionOutcome = ACP_PERMISSION_CANCELLED;

/**
 * The question of a `session/request_permission` request, and how its answer goes back.
 *
 * The options the agent offered are the options a person picks, and only the once-only ones are
 * ever offered: DeepSeek's bridge offers no lasting choice, and niwa never sends one back.
 */
export function permissionAsk(params: unknown): PermissionAsk {
  return acpPermissionAsk(params);
}
