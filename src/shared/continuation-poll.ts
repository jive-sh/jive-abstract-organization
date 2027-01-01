import { Option, Predicate } from "effect";

/**
 * Client-safe, connector-agnostic polling helper for stateless `start()` -> `continuationToken` -> `poll(continuationToken)`
 * interactive flows (device-code sign-in, OAuth PKCE, SSH-key setup, npm trust/passkey approval).
 *
 * Contains zero Node, Bun, or Convex server-runtime imports so `jive-sh/jive` (CLI + daemon) and `jive-sh/app`
 * share one polling implementation with token rotation, `slowDown` backoff, deadline enforcement, cancellation,
 * and automatic redaction of continuation tokens from all error and status messages.
 */

/** Default initial polling interval between continuation polls (5 seconds, matching RFC 8628 device auth). */
export const DEFAULT_CONTINUATION_POLL_INTERVAL_MS = 5_000;

/** Default upper bound on polling interval after server hints or `slowDown` backoff (30 seconds). */
export const DEFAULT_CONTINUATION_MAX_INTERVAL_MS = 30_000;

/** Default additive backoff increment applied when a `pending` poll asks the client to slow down (5 seconds, RFC 8628). */
export const DEFAULT_CONTINUATION_SLOW_DOWN_STEP_MS = 5_000;

/** Default maximum consecutive transient errors retried before returning `"failed"` (`0` = fail immediately unless opted in). */
export const DEFAULT_CONTINUATION_MAX_TRANSIENT_ERRORS = 0;

/** Placeholder replacing redacted continuation tokens in sanitized error and status messages. */
export const REDACTED_CONTINUATION_TOKEN = "[REDACTED_CONTINUATION_TOKEN]";

const DEFAULT_EXPIRED_REASON = "Continuation polling timed out before completion.";
const DEFAULT_CANCELLED_REASON = "Continuation polling was cancelled.";
const DEFAULT_FAILED_REASON = "Continuation polling failed.";
const SEALED_CONTINUATION_TOKEN_PATTERN = /\bjive-cont-v\d+\.[A-Za-z0-9_-]+/g;

/** Injectable clock returning epoch time in milliseconds. */
export type ContinuationClock = () => number;

/** Injectable sleep function accepting duration in milliseconds and an optional `AbortSignal`. */
export type ContinuationSleep = (ms: number, maybeSignal: Option.Option<AbortSignal>) => Promise<void>;

/** Context passed to each `poll` invocation alongside the current opaque `continuationToken`. */
export interface ContinuationPollContext {
  /** 1-based poll attempt counter. */
  readonly attempt: number;
  /** Optional `AbortSignal` forwarded from polling options so underlying RPC/HTTP calls can abort cleanly. */
  readonly maybeSignal: Option.Option<AbortSignal>;
}

/** Progress event emitted after each `"pending"` poll outcome before sleeping for the next attempt. */
export interface ContinuationPollProgress {
  readonly attempt: number;
  readonly nextIntervalMs: number;
  readonly slowDown: boolean;
  readonly rotated: boolean;
  readonly maybeExpiresAt: Option.Option<number>;
}

/** Event passed to `maybeOnStarted` when `runContinuationFlow`'s `start()` returns `"pending"`. */
export interface ContinuationStartedEvent<TStartMeta> {
  readonly metadata: TStartMeta;
  readonly intervalMs: number;
  readonly maybeExpiresAt: Option.Option<number>;
}

/** Pending single-poll outcome indicating the flow is still waiting on the user or external system. */
export interface ContinuationPollPendingOutcome {
  readonly status: "pending";
  /** Rotated continuation token to send on the next `poll()` call; when `Option.none()`, the previous token is reused. */
  readonly maybeContinuationToken: Option.Option<string>;
  /** Server-requested minimum delay before the next poll in milliseconds (e.g. `pollAfterMs`). */
  readonly maybeIntervalMs: Option.Option<number>;
  /** Updated deadline epoch timestamp in milliseconds, if supplied by the server. */
  readonly maybeExpiresAt: Option.Option<number>;
  /** When `true`, increases the polling interval by `slowDownStepMs` (RFC 8628 `slow_down` backoff), capped at `maxIntervalMs`. */
  readonly slowDown: boolean;
}

/** Completed single-poll or start outcome carrying the flow's typed result. */
export interface ContinuationPollCompletedOutcome<TResult> {
  readonly status: "completed";
  readonly result: TResult;
}

/** Expired single-poll or start outcome indicating the challenge or continuation token timed out. */
export interface ContinuationPollExpiredOutcome {
  readonly status: "expired";
  readonly maybeReason: Option.Option<string>;
}

/** Denied single-poll or start outcome indicating a fatal user or server refusal. */
export interface ContinuationPollDeniedOutcome {
  readonly status: "denied";
  readonly reason: string;
}

/** Cancelled single-poll or start outcome indicating the flow was cancelled. */
export interface ContinuationPollCancelledOutcome {
  readonly status: "cancelled";
  readonly maybeReason: Option.Option<string>;
}

/** Failed single-poll or start outcome indicating an error (`retryable: true` for transient errors, `false` for fatal failures). */
export interface ContinuationPollFailedOutcome {
  readonly status: "failed";
  readonly reason: string;
  readonly retryable: boolean;
}

/** Discriminated union returned by a single `poll(continuationToken)` invocation. */
export type ContinuationPollOutcome<TResult> =
  | ContinuationPollPendingOutcome
  | ContinuationPollCompletedOutcome<TResult>
  | ContinuationPollExpiredOutcome
  | ContinuationPollDeniedOutcome
  | ContinuationPollCancelledOutcome
  | ContinuationPollFailedOutcome;

/** Pending `start()` outcome carrying the initial `continuationToken` and flow metadata (e.g. user code / verification URL). */
export interface ContinuationStartPendingOutcome<TStartMeta> {
  readonly status: "pending";
  readonly continuationToken: string;
  readonly maybeIntervalMs: Option.Option<number>;
  readonly maybeExpiresAt: Option.Option<number>;
  readonly metadata: TStartMeta;
}

/** Discriminated union returned by `start()` in `runContinuationFlow`: either waiting on a `continuationToken` or already terminal. */
export type ContinuationStartOutcome<TResult, TStartMeta = Record<string, never>> =
  | ContinuationStartPendingOutcome<TStartMeta>
  | ContinuationPollCompletedOutcome<TResult>
  | ContinuationPollExpiredOutcome
  | ContinuationPollDeniedOutcome
  | ContinuationPollCancelledOutcome
  | ContinuationPollFailedOutcome;

/** Terminal completed result produced by `pollContinuation` or `runContinuationFlow`. */
export interface ContinuationFlowCompletedResult<TResult> {
  readonly status: "completed";
  readonly result: TResult;
  readonly attempts: number;
}

/** Terminal expired result produced by `pollContinuation` or `runContinuationFlow`. */
export interface ContinuationFlowExpiredResult {
  readonly status: "expired";
  readonly maybeReason: Option.Option<string>;
  readonly attempts: number;
}

/** Terminal denied result produced by `pollContinuation` or `runContinuationFlow`. */
export interface ContinuationFlowDeniedResult {
  readonly status: "denied";
  readonly reason: string;
  readonly attempts: number;
}

/** Terminal cancelled result produced by `pollContinuation` or `runContinuationFlow`. */
export interface ContinuationFlowCancelledResult {
  readonly status: "cancelled";
  readonly maybeReason: Option.Option<string>;
  readonly attempts: number;
}

/** Terminal failed result produced by `pollContinuation` or `runContinuationFlow`. */
export interface ContinuationFlowFailedResult {
  readonly status: "failed";
  readonly reason: string;
  readonly retryable: boolean;
  readonly attempts: number;
}

/** Terminal discriminated union returned by `pollContinuation` and `runContinuationFlow`. */
export type ContinuationFlowResult<TResult> =
  | ContinuationFlowCompletedResult<TResult>
  | ContinuationFlowExpiredResult
  | ContinuationFlowDeniedResult
  | ContinuationFlowCancelledResult
  | ContinuationFlowFailedResult;

/** Shared timing, backoff, deadline, cancellation, and clock options for continuation polling. */
export interface ContinuationPollOptions {
  /** Initial polling interval in milliseconds (defaults to `DEFAULT_CONTINUATION_POLL_INTERVAL_MS`, 5,000 ms). */
  readonly intervalMs: number;
  /** Maximum polling interval in milliseconds after server hints or `slowDown` backoff (defaults to `DEFAULT_CONTINUATION_MAX_INTERVAL_MS`, 30,000 ms). */
  readonly maxIntervalMs: number;
  /** Additive backoff increment in milliseconds applied on `slowDown: true` or retryable transient errors (defaults to 5,000 ms). */
  readonly slowDownStepMs: number;
  /** Optional absolute deadline as epoch milliseconds (e.g. from `start()`'s `expiresAt`). */
  readonly maybeExpiresAt: Option.Option<number>;
  /** Optional relative timeout in milliseconds measured from when polling begins. */
  readonly maybeTimeoutMs: Option.Option<number>;
  /** When `true`, sleeps `intervalMs` before the first `poll()` call (useful for RFC 8628 device-code flows). */
  readonly waitBeforeFirstPoll: boolean;
  /** Maximum consecutive transient errors allowed before failing (defaults to `0`). */
  readonly maxTransientErrors: number;
  /** Predicate classifying thrown errors from `start()`/`poll()` as transient (eligible for retry up to `maxTransientErrors`) vs fatal. */
  readonly isTransientError: (error: unknown) => boolean;
  /** Optional `AbortSignal` to cancel polling before start, during sleep, or between polls. */
  readonly maybeSignal: Option.Option<AbortSignal>;
  /** Optional synchronous cancellation predicate checked alongside `maybeSignal`. */
  readonly maybeIsCancelled: Option.Option<() => boolean>;
  /** Optional callback invoked after each `"pending"` poll with next interval and rotation/backoff details. */
  readonly maybeOnPending: Option.Option<(progress: ContinuationPollProgress) => void | Promise<void>>;
  /** Injectable sleep implementation (defaults to `defaultContinuationSleep`). */
  readonly sleep: ContinuationSleep;
  /** Injectable clock returning epoch milliseconds (defaults to `Date.now`). */
  readonly now: ContinuationClock;
}

/** Input to `pollContinuation` for polling an already-started stateless `continuationToken` until a terminal outcome. */
export interface PollContinuationInput<TResult> extends ContinuationPollOptions {
  /** Initial opaque `continuationToken` returned by `start()`. */
  readonly continuationToken: string;
  /** Polls the server with the latest `continuationToken` and returns a typed `ContinuationPollOutcome`. */
  readonly poll: (continuationToken: string, context: ContinuationPollContext) => Promise<ContinuationPollOutcome<TResult>>;
}

/** Input to `runContinuationFlow` combining `start()`, optional `maybeOnStarted` notification, and the `poll()` loop. */
export interface RunContinuationFlowInput<TResult, TStartMeta = Record<string, never>> extends ContinuationPollOptions {
  /** Starts the interactive flow, returning either a `"pending"` `continuationToken` + metadata or an immediate terminal outcome. */
  readonly start: (maybeSignal: Option.Option<AbortSignal>) => Promise<ContinuationStartOutcome<TResult, TStartMeta>>;
  /** Optional callback invoked once when `start()` returns `"pending"` (e.g. to render a device user code or verification URL). */
  readonly maybeOnStarted: Option.Option<(event: ContinuationStartedEvent<TStartMeta>) => void | Promise<void>>;
  /** Polls the server with the latest `continuationToken` until a terminal outcome is reached. */
  readonly poll: (continuationToken: string, context: ContinuationPollContext) => Promise<ContinuationPollOutcome<TResult>>;
}

/** Default optional fields for a `"pending"` `ContinuationPollOutcome`. Spread before setting `status: "pending"` and overrides. */
export const CONTINUATION_PENDING_DEFAULTS: Omit<ContinuationPollPendingOutcome, "status"> = {
  maybeContinuationToken: Option.none(),
  maybeIntervalMs: Option.none(),
  maybeExpiresAt: Option.none(),
  slowDown: false,
};

/** Default optional fields for a `"pending"` `ContinuationStartOutcome`. Spread before setting required fields and overrides. */
export const CONTINUATION_START_PENDING_DEFAULTS: Pick<ContinuationStartPendingOutcome<never>, "maybeIntervalMs" | "maybeExpiresAt"> = {
  maybeIntervalMs: Option.none(),
  maybeExpiresAt: Option.none(),
};

/** Default timer-based sleep using standard Web APIs that resolves promptly if `maybeSignal` aborts. */
export const defaultContinuationSleep: ContinuationSleep = (ms, maybeSignal) => {
  return new Promise<void>((resolve) => {
    if (Option.exists(maybeSignal, (signal) => signal.aborted)) {
      resolve();
      return;
    }
    const delayMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (Option.isSome(maybeSignal)) {
        maybeSignal.value.removeEventListener("abort", onAbort);
      }
      resolve();
    }, delayMs);
    if (Option.isSome(maybeSignal)) {
      maybeSignal.value.addEventListener("abort", onAbort, { once: true });
    }
  });
};

/** Default options for `pollContinuation`. Spread before supplying `continuationToken`, `poll`, and any overrides. */
export const CONTINUATION_POLL_OPTIONS_DEFAULTS: ContinuationPollOptions = {
  intervalMs: DEFAULT_CONTINUATION_POLL_INTERVAL_MS,
  maxIntervalMs: DEFAULT_CONTINUATION_MAX_INTERVAL_MS,
  slowDownStepMs: DEFAULT_CONTINUATION_SLOW_DOWN_STEP_MS,
  maybeExpiresAt: Option.none(),
  maybeTimeoutMs: Option.none(),
  waitBeforeFirstPoll: false,
  maxTransientErrors: DEFAULT_CONTINUATION_MAX_TRANSIENT_ERRORS,
  isTransientError: () => true,
  maybeSignal: Option.none(),
  maybeIsCancelled: Option.none(),
  maybeOnPending: Option.none(),
  sleep: defaultContinuationSleep,
  now: () => Date.now(),
};

/** Default option values for `runContinuationFlow` (`ContinuationPollOptions` plus `maybeOnStarted: Option.none()`). */
export interface ContinuationFlowOptionsDefaults extends ContinuationPollOptions {
  readonly maybeOnStarted: Option.Option<never>;
}

/** Default options for `runContinuationFlow`. Spread before supplying `start`, `poll`, and any overrides. */
export const CONTINUATION_FLOW_OPTIONS_DEFAULTS: ContinuationFlowOptionsDefaults = {
  ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
  maybeOnStarted: Option.none(),
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const extractErrorMessage = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message.trim().length > 0 ? error.message : error.name;
  }
  if (typeof error === "string") {
    return error.trim().length > 0 ? error : DEFAULT_FAILED_REASON;
  }
  if (Predicate.isObject(error) && Predicate.hasProperty(error, "message")) {
    const messageValue = error["message"];
    if (typeof messageValue === "string" && messageValue.trim().length > 0) {
      return messageValue;
    }
  }
  return DEFAULT_FAILED_REASON;
};

/**
 * Redacts all known continuation tokens (raw, trimmed, and URI-encoded) and sealed `jive-cont-v*.*` tokens
 * from `message` in a single pass so continuation tokens never leak into error messages, logs, or UI copy.
 */
export const redactContinuationTokens = (message: string, knownTokens: ReadonlyArray<string> = []): string => {
  const candidates = new Set<string>();
  for (const token of knownTokens) {
    if (token.length === 0) continue;
    candidates.add(token);
    const trimmed = token.trim();
    if (trimmed.length > 0) candidates.add(trimmed);
    const encoded = encodeURIComponent(token);
    if (encoded.length > 0) candidates.add(encoded);
  }
  const ordered = [...candidates].sort((left, right) => right.length - left.length);
  let redacted = message;
  if (ordered.length > 0) {
    const tokenPattern = new RegExp(ordered.map(escapeRegExp).join("|"), "g");
    redacted = redacted.replace(tokenPattern, REDACTED_CONTINUATION_TOKEN);
  }
  redacted = redacted.replace(SEALED_CONTINUATION_TOKEN_PATTERN, REDACTED_CONTINUATION_TOKEN);
  return redacted;
};

/** Extracts a readable error message from an unknown thrown value and redacts any continuation tokens. */
export const sanitizeContinuationError = (error: unknown, knownTokens: ReadonlyArray<string> = []): string => {
  const redacted = redactContinuationTokens(extractErrorMessage(error), knownTokens).trim();
  return redacted.length > 0 ? redacted : DEFAULT_FAILED_REASON;
};

const normalizeMaxInterval = (valueMs: number): number => (Number.isFinite(valueMs) && valueMs >= 0 ? valueMs : DEFAULT_CONTINUATION_MAX_INTERVAL_MS);

const normalizeNonNegativeMs = (valueMs: number, fallbackMs: number): number => (Number.isFinite(valueMs) && valueMs >= 0 ? valueMs : fallbackMs);

const normalizeMaxTransientErrors = (value: number): number => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);

const clampInterval = (valueMs: number, maxIntervalMs: number): number => {
  const safeValue = Number.isFinite(valueMs) && valueMs >= 0 ? valueMs : 0;
  return Math.min(safeValue, maxIntervalMs);
};

const normalizeDeadline = (maybeValue: Option.Option<number>): Option.Option<number> => Option.filter(maybeValue, (value) => Number.isFinite(value));

const computeTimeoutDeadline = (startedAt: number, maybeTimeoutMs: Option.Option<number>): Option.Option<number> => {
  const maybeFiniteTimeout = Option.filter(maybeTimeoutMs, (timeoutMs) => Number.isFinite(timeoutMs));
  return Option.map(maybeFiniteTimeout, (timeoutMs) => startedAt + Math.max(0, timeoutMs));
};

const computeEffectiveDeadline = (maybeTimeoutDeadline: Option.Option<number>, maybeServerExpiresAt: Option.Option<number>): Option.Option<number> => {
  if (Option.isSome(maybeTimeoutDeadline) && Option.isSome(maybeServerExpiresAt)) {
    return Option.some(Math.min(maybeTimeoutDeadline.value, maybeServerExpiresAt.value));
  }
  return Option.isSome(maybeTimeoutDeadline) ? maybeTimeoutDeadline : maybeServerExpiresAt;
};

interface NextIntervalInput {
  readonly currentIntervalMs: number;
  readonly maybeHintIntervalMs: Option.Option<number>;
  readonly slowDown: boolean;
  readonly slowDownStepMs: number;
  readonly maxIntervalMs: number;
}

const computeNextInterval = (input: NextIntervalInput): number => {
  const maybeValidHint = Option.filter(input.maybeHintIntervalMs, (value) => Number.isFinite(value) && value >= 0);
  if (input.slowDown) {
    const steppedMs = input.currentIntervalMs + input.slowDownStepMs;
    const candidateMs = Option.match(maybeValidHint, {
      onNone: () => steppedMs,
      onSome: (hintMs) => Math.max(hintMs, steppedMs),
    });
    return clampInterval(candidateMs, input.maxIntervalMs);
  }
  return Option.match(maybeValidHint, {
    onNone: () => clampInterval(input.currentIntervalMs, input.maxIntervalMs),
    onSome: (hintMs) => clampInterval(hintMs, input.maxIntervalMs),
  });
};

const isFlowCancelled = (maybeSignal: Option.Option<AbortSignal>, maybeIsCancelled: Option.Option<() => boolean>): boolean => {
  return Option.exists(maybeSignal, (signal) => signal.aborted) || Option.exists(maybeIsCancelled, (check) => check());
};

const cancelledResult = (attempts: number): ContinuationFlowCancelledResult => ({
  status: "cancelled",
  maybeReason: Option.some(DEFAULT_CANCELLED_REASON),
  attempts,
});

const expiredResult = (attempts: number): ContinuationFlowExpiredResult => ({
  status: "expired",
  maybeReason: Option.some(DEFAULT_EXPIRED_REASON),
  attempts,
});

type StepResult<TValue> = { readonly ok: true; readonly value: TValue } | { readonly ok: false; readonly error: unknown };

const runSafely = async <TValue>(operation: () => Promise<TValue>): Promise<StepResult<TValue>> => {
  try {
    return { ok: true, value: await operation() };
  } catch (error) {
    return { ok: false, error };
  }
};

const pollContinuationWithCeiling = async <TResult>(
  input: PollContinuationInput<TResult>,
  maybeCeilingDeadline: Option.Option<number>,
): Promise<ContinuationFlowResult<TResult>> => {
  const knownTokens = new Set<string>();
  const rememberToken = (token: string): void => {
    if (token.length > 0) {
      knownTokens.add(token);
    }
  };
  const redact = (message: string): string => redactContinuationTokens(message, [...knownTokens]);
  const redactMaybe = (maybeMessage: Option.Option<string>): Option.Option<string> => Option.map(maybeMessage, redact);

  rememberToken(input.continuationToken);

  if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
    return cancelledResult(0);
  }
  if (input.continuationToken.trim().length === 0) {
    return {
      status: "failed",
      reason: "Continuation token must be a non-empty string.",
      retryable: false,
      attempts: 0,
    };
  }

  const maxIntervalMs = normalizeMaxInterval(input.maxIntervalMs);
  const slowDownStepMs = normalizeNonNegativeMs(input.slowDownStepMs, DEFAULT_CONTINUATION_SLOW_DOWN_STEP_MS);
  const maxTransientErrors = normalizeMaxTransientErrors(input.maxTransientErrors);
  let currentIntervalMs = clampInterval(input.intervalMs, maxIntervalMs);

  const startedAt = input.now();
  const maybeTimeoutDeadline = computeEffectiveDeadline(maybeCeilingDeadline, computeTimeoutDeadline(startedAt, input.maybeTimeoutMs));
  let maybeServerExpiresAt = normalizeDeadline(input.maybeExpiresAt);
  let currentToken = input.continuationToken;
  let attempts = 0;
  let consecutiveTransientErrors = 0;

  const waitForNextAttempt = async (delayMs: number): Promise<Option.Option<ContinuationFlowResult<TResult>>> => {
    if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
      return Option.some(cancelledResult(attempts));
    }
    const maybeDeadline = computeEffectiveDeadline(maybeTimeoutDeadline, maybeServerExpiresAt);
    let sleepMs = delayMs;
    if (Option.isSome(maybeDeadline)) {
      const remainingMs = maybeDeadline.value - input.now();
      if (remainingMs <= 0) {
        return Option.some(expiredResult(attempts));
      }
      sleepMs = Math.min(delayMs, remainingMs);
    }
    const slept = await runSafely(() => input.sleep(sleepMs, input.maybeSignal));
    if (!slept.ok) {
      if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
        return Option.some(cancelledResult(attempts));
      }
      return Option.some({
        status: "failed",
        reason: sanitizeContinuationError(slept.error, [...knownTokens]),
        retryable: false,
        attempts,
      });
    }
    if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
      return Option.some(cancelledResult(attempts));
    }
    const maybeDeadlineAfterSleep = computeEffectiveDeadline(maybeTimeoutDeadline, maybeServerExpiresAt);
    if (Option.isSome(maybeDeadlineAfterSleep) && input.now() >= maybeDeadlineAfterSleep.value) {
      return Option.some(expiredResult(attempts));
    }
    return Option.none();
  };

  if (input.waitBeforeFirstPoll) {
    const maybeStop = await waitForNextAttempt(currentIntervalMs);
    if (Option.isSome(maybeStop)) {
      return maybeStop.value;
    }
  }

  for (;;) {
    if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
      return cancelledResult(attempts);
    }
    const maybeDeadline = computeEffectiveDeadline(maybeTimeoutDeadline, maybeServerExpiresAt);
    if (Option.isSome(maybeDeadline) && input.now() >= maybeDeadline.value) {
      return expiredResult(attempts);
    }

    attempts += 1;
    const polled = await runSafely(() => input.poll(currentToken, { attempt: attempts, maybeSignal: input.maybeSignal }));
    if (!polled.ok) {
      if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
        return cancelledResult(attempts);
      }
      const transient = input.isTransientError(polled.error);
      if (transient) {
        consecutiveTransientErrors += 1;
        if (consecutiveTransientErrors <= maxTransientErrors) {
          currentIntervalMs = clampInterval(currentIntervalMs + slowDownStepMs, maxIntervalMs);
          const maybeStop = await waitForNextAttempt(currentIntervalMs);
          if (Option.isSome(maybeStop)) {
            return maybeStop.value;
          }
          continue;
        }
      }
      return {
        status: "failed",
        reason: sanitizeContinuationError(polled.error, [...knownTokens]),
        retryable: transient,
        attempts,
      };
    }

    const outcome = polled.value;
    switch (outcome.status) {
      case "completed":
        return {
          status: "completed",
          result: outcome.result,
          attempts,
        };
      case "expired":
        return {
          status: "expired",
          maybeReason: redactMaybe(outcome.maybeReason),
          attempts,
        };
      case "denied":
        return {
          status: "denied",
          reason: redact(outcome.reason),
          attempts,
        };
      case "cancelled":
        return {
          status: "cancelled",
          maybeReason: redactMaybe(outcome.maybeReason),
          attempts,
        };
      case "failed": {
        if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
          return cancelledResult(attempts);
        }
        if (outcome.retryable) {
          consecutiveTransientErrors += 1;
          if (consecutiveTransientErrors <= maxTransientErrors) {
            currentIntervalMs = clampInterval(currentIntervalMs + slowDownStepMs, maxIntervalMs);
            const maybeStop = await waitForNextAttempt(currentIntervalMs);
            if (Option.isSome(maybeStop)) {
              return maybeStop.value;
            }
            continue;
          }
        }
        return {
          status: "failed",
          reason: redact(outcome.reason),
          retryable: outcome.retryable,
          attempts,
        };
      }
      case "pending": {
        consecutiveTransientErrors = 0;
        let rotated = false;
        if (Option.isSome(outcome.maybeContinuationToken)) {
          const nextToken = outcome.maybeContinuationToken.value;
          if (nextToken.trim().length === 0) {
            return {
              status: "failed",
              reason: "Rotated continuation token must be a non-empty string.",
              retryable: false,
              attempts,
            };
          }
          rememberToken(nextToken);
          rotated = nextToken !== currentToken;
          currentToken = nextToken;
        }
        if (Option.isSome(outcome.maybeExpiresAt) && Number.isFinite(outcome.maybeExpiresAt.value)) {
          maybeServerExpiresAt = Option.some(outcome.maybeExpiresAt.value);
        }
        currentIntervalMs = computeNextInterval({
          currentIntervalMs,
          maybeHintIntervalMs: outcome.maybeIntervalMs,
          slowDown: outcome.slowDown,
          slowDownStepMs,
          maxIntervalMs,
        });
        if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
          return cancelledResult(attempts);
        }
        if (Option.isSome(input.maybeOnPending)) {
          const onPending = input.maybeOnPending.value;
          const notified = await runSafely(async () => {
            await onPending({
              attempt: attempts,
              nextIntervalMs: currentIntervalMs,
              slowDown: outcome.slowDown,
              rotated,
              maybeExpiresAt: computeEffectiveDeadline(maybeTimeoutDeadline, maybeServerExpiresAt),
            });
          });
          if (!notified.ok) {
            if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
              return cancelledResult(attempts);
            }
            return {
              status: "failed",
              reason: sanitizeContinuationError(notified.error, [...knownTokens]),
              retryable: false,
              attempts,
            };
          }
          if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
            return cancelledResult(attempts);
          }
        }
        const maybeStop = await waitForNextAttempt(currentIntervalMs);
        if (Option.isSome(maybeStop)) {
          return maybeStop.value;
        }
        break;
      }
    }
  }
};

/**
 * Polls an already-started stateless `continuationToken` until a terminal outcome (`completed`, `expired`, `denied`,
 * `cancelled`, or `failed`), handling token rotation, `slowDown` interval backoff, deadline clamping, cancellation,
 * transient error retries, and token redaction in all returned error messages.
 */
export const pollContinuation = <TResult>(input: PollContinuationInput<TResult>): Promise<ContinuationFlowResult<TResult>> => {
  return pollContinuationWithCeiling(input, Option.none());
};

/**
 * Runs a complete stateless `start()` -> `continuationToken` -> `poll(continuationToken)` flow.
 *
 * When `start()` finishes immediately (e.g. direct credential sign-in or already-completed setup step), returns the
 * terminal outcome with `attempts: 0` without polling. When `start()` returns `"pending"`, invokes `maybeOnStarted`
 * (e.g. to display a device user code, verification URL, OAuth authorization URL, or passkey prompt) and drives the
 * polling loop until a terminal outcome is reached.
 */
export const runContinuationFlow = async <TResult, TStartMeta = Record<string, never>>(
  input: RunContinuationFlowInput<TResult, TStartMeta>,
): Promise<ContinuationFlowResult<TResult>> => {
  if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
    return cancelledResult(0);
  }

  const startedAt = input.now();
  const maybeTimeoutDeadline = computeTimeoutDeadline(startedAt, input.maybeTimeoutMs);
  const maybeInitialExpiresAt = normalizeDeadline(input.maybeExpiresAt);
  const maybeInitialDeadline = computeEffectiveDeadline(maybeTimeoutDeadline, maybeInitialExpiresAt);
  if (Option.isSome(maybeInitialDeadline) && startedAt >= maybeInitialDeadline.value) {
    return expiredResult(0);
  }

  const startedStep = await runSafely(() => input.start(input.maybeSignal));
  if (!startedStep.ok) {
    if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
      return cancelledResult(0);
    }
    return {
      status: "failed",
      reason: sanitizeContinuationError(startedStep.error, []),
      retryable: input.isTransientError(startedStep.error),
      attempts: 0,
    };
  }

  const started = startedStep.value;
  switch (started.status) {
    case "completed":
      return {
        status: "completed",
        result: started.result,
        attempts: 0,
      };
    case "expired":
      return {
        status: "expired",
        maybeReason: Option.map(started.maybeReason, (reason) => redactContinuationTokens(reason, [])),
        attempts: 0,
      };
    case "denied":
      return {
        status: "denied",
        reason: redactContinuationTokens(started.reason, []),
        attempts: 0,
      };
    case "cancelled":
      return {
        status: "cancelled",
        maybeReason: Option.map(started.maybeReason, (reason) => redactContinuationTokens(reason, [])),
        attempts: 0,
      };
    case "failed":
      return {
        status: "failed",
        reason: redactContinuationTokens(started.reason, []),
        retryable: started.retryable,
        attempts: 0,
      };
    case "pending": {
      if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
        return cancelledResult(0);
      }
      if (started.continuationToken.trim().length === 0) {
        return {
          status: "failed",
          reason: "Continuation token must be a non-empty string.",
          retryable: false,
          attempts: 0,
        };
      }

      const maxIntervalMs = normalizeMaxInterval(input.maxIntervalMs);
      const maybeStartInterval = Option.filter(started.maybeIntervalMs, (value) => Number.isFinite(value) && value >= 0);
      const effectiveIntervalMs = Option.match(maybeStartInterval, {
        onNone: () => clampInterval(input.intervalMs, maxIntervalMs),
        onSome: (hintMs) => clampInterval(hintMs, maxIntervalMs),
      });
      const maybeServerExpiresAt = computeEffectiveDeadline(maybeInitialExpiresAt, normalizeDeadline(started.maybeExpiresAt));
      const maybeEffectiveDeadline = computeEffectiveDeadline(maybeTimeoutDeadline, maybeServerExpiresAt);
      if (Option.isSome(maybeEffectiveDeadline) && input.now() >= maybeEffectiveDeadline.value) {
        return expiredResult(0);
      }

      if (Option.isSome(input.maybeOnStarted)) {
        const onStarted = input.maybeOnStarted.value;
        const notified = await runSafely(async () => {
          await onStarted({
            metadata: started.metadata,
            intervalMs: effectiveIntervalMs,
            maybeExpiresAt: maybeEffectiveDeadline,
          });
        });
        if (!notified.ok) {
          if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
            return cancelledResult(0);
          }
          return {
            status: "failed",
            reason: sanitizeContinuationError(notified.error, [started.continuationToken]),
            retryable: false,
            attempts: 0,
          };
        }
        if (isFlowCancelled(input.maybeSignal, input.maybeIsCancelled)) {
          return cancelledResult(0);
        }
      }

      return await pollContinuationWithCeiling(
        {
          intervalMs: effectiveIntervalMs,
          maxIntervalMs,
          slowDownStepMs: input.slowDownStepMs,
          maybeExpiresAt: maybeServerExpiresAt,
          maybeTimeoutMs: Option.none(),
          waitBeforeFirstPoll: input.waitBeforeFirstPoll,
          maxTransientErrors: input.maxTransientErrors,
          isTransientError: input.isTransientError,
          maybeSignal: input.maybeSignal,
          maybeIsCancelled: input.maybeIsCancelled,
          maybeOnPending: input.maybeOnPending,
          sleep: input.sleep,
          now: input.now,
          continuationToken: started.continuationToken,
          poll: input.poll,
        },
        maybeTimeoutDeadline,
      );
    }
  }
};
