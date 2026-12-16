/**
 * Every wait of the DeepSeek adapter, in milliseconds, in one place.
 *
 * The transport (`protocol.ts`) and the control side (`control.ts`) each take a default from here
 * when the caller names none.
 */

/** How long one call waits for its answer. */
export const CALL_TIMEOUT_MS = 60_000;

/** How long the handshake waits: it is one round trip, not a turn. */
export const HANDSHAKE_TIMEOUT_MS = 30_000;

/** How long the closing round trip waits in the transport on its own. */
export const CLOSE_TIMEOUT_MS = 10_000;

/** How long a graceful stop waits before the hard kill in the transport on its own. */
export const STOP_GRACE_MS = 5_000;

/** How long the control side waits for the transport to confirm that a prompt was written. */
export const PROMPT_WRITE_CONFIRM_MS = 30_000;

/** How long the control side waits for a cancelled turn to end before it drops the connection. */
export const CANCEL_GRACE_MS = 5_000;

/** How long the control side waits, per session, for the closing round trip. */
export const SESSION_CLOSE_TIMEOUT_MS = 5_000;

/** How long the control side lets a session's process stop before the hard kill. */
export const SESSION_STOP_GRACE_MS = 500;

/** How long `dsh --profile acp --dump-config` waits before being killed. */
export const MODEL_LIST_TIMEOUT_MS = 10_000;

/** How long a cached cold model listing stays fresh. */
export const MODEL_CACHE_MS = 60_000;
