import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import * as continuationPollClient from "../app/connectors/continuation-poll-client";
import * as appIndex from "../app/index";
import {
  CONTINUATION_FLOW_OPTIONS_DEFAULTS,
  CONTINUATION_PENDING_DEFAULTS,
  CONTINUATION_POLL_OPTIONS_DEFAULTS,
  CONTINUATION_START_PENDING_DEFAULTS,
  DEFAULT_CONTINUATION_MAX_INTERVAL_MS,
  DEFAULT_CONTINUATION_MAX_TRANSIENT_ERRORS,
  DEFAULT_CONTINUATION_POLL_INTERVAL_MS,
  DEFAULT_CONTINUATION_SLOW_DOWN_STEP_MS,
  REDACTED_CONTINUATION_TOKEN,
  defaultContinuationSleep,
  pollContinuation,
  redactContinuationTokens,
  runContinuationFlow,
  sanitizeContinuationError,
  type ContinuationPollOutcome,
  type ContinuationPollProgress,
  type ContinuationSleep,
  type ContinuationStartedEvent,
} from "../app/connectors/continuation-poll-client";
import * as rootIndex from "../src/index";

interface FakeClockHarness {
  readonly now: () => number;
  readonly sleep: ContinuationSleep;
  readonly sleeps: Array<number>;
  readonly advance: (ms: number) => void;
}

const createFakeClock = (initialMs = 1_000_000): FakeClockHarness => {
  let currentMs = initialMs;
  const sleeps: Array<number> = [];
  return {
    now: () => currentMs,
    sleep: async (ms, maybeSignal) => {
      sleeps.push(ms);
      if (Option.exists(maybeSignal, (signal) => signal.aborted)) {
        return;
      }
      currentMs += ms;
    },
    sleeps,
    advance: (ms) => {
      currentMs += ms;
    },
  };
};

describe("continuation-poll exports and defaults", () => {
  test("exports identical constants and helpers from root, app/index, and client-safe continuation-poll-client", () => {
    expect(DEFAULT_CONTINUATION_POLL_INTERVAL_MS).toBe(5_000);
    expect(DEFAULT_CONTINUATION_MAX_INTERVAL_MS).toBe(30_000);
    expect(DEFAULT_CONTINUATION_SLOW_DOWN_STEP_MS).toBe(5_000);
    expect(DEFAULT_CONTINUATION_MAX_TRANSIENT_ERRORS).toBe(0);
    expect(REDACTED_CONTINUATION_TOKEN).toBe("[REDACTED_CONTINUATION_TOKEN]");

    expect(rootIndex.pollContinuation).toBe(continuationPollClient.pollContinuation);
    expect(appIndex.pollContinuation).toBe(continuationPollClient.pollContinuation);
    expect(rootIndex.runContinuationFlow).toBe(continuationPollClient.runContinuationFlow);
    expect(appIndex.runContinuationFlow).toBe(continuationPollClient.runContinuationFlow);
    expect(rootIndex.redactContinuationTokens).toBe(continuationPollClient.redactContinuationTokens);
    expect(appIndex.redactContinuationTokens).toBe(continuationPollClient.redactContinuationTokens);
    expect(rootIndex.sanitizeContinuationError).toBe(continuationPollClient.sanitizeContinuationError);
    expect(appIndex.sanitizeContinuationError).toBe(continuationPollClient.sanitizeContinuationError);
    expect(rootIndex.defaultContinuationSleep).toBe(continuationPollClient.defaultContinuationSleep);
    expect(appIndex.defaultContinuationSleep).toBe(continuationPollClient.defaultContinuationSleep);
    expect(rootIndex.CONTINUATION_POLL_OPTIONS_DEFAULTS).toBe(CONTINUATION_POLL_OPTIONS_DEFAULTS);
    expect(appIndex.CONTINUATION_POLL_OPTIONS_DEFAULTS).toBe(CONTINUATION_POLL_OPTIONS_DEFAULTS);
    expect(rootIndex.CONTINUATION_FLOW_OPTIONS_DEFAULTS).toBe(CONTINUATION_FLOW_OPTIONS_DEFAULTS);
    expect(appIndex.CONTINUATION_FLOW_OPTIONS_DEFAULTS).toBe(CONTINUATION_FLOW_OPTIONS_DEFAULTS);
  });
});

describe("immediate completion and terminal start outcomes", () => {
  test("runContinuationFlow returns immediately when start() completes without polling", async () => {
    const clock = createFakeClock();
    let startedCalled = false;
    let pollCalls = 0;

    const outcome = await runContinuationFlow<{ readonly connectionId: string }, { readonly userCode: string }>({
      ...CONTINUATION_FLOW_OPTIONS_DEFAULTS,
      now: clock.now,
      sleep: clock.sleep,
      start: async () => ({
        status: "completed",
        result: { connectionId: "github:conn-1" },
      }),
      maybeOnStarted: Option.some(() => {
        startedCalled = true;
      }),
      poll: async () => {
        pollCalls += 1;
        return { status: "completed", result: { connectionId: "unreachable" } };
      },
    });

    expect(outcome).toEqual({
      status: "completed",
      result: { connectionId: "github:conn-1" },
      attempts: 0,
    });
    expect(startedCalled).toBe(false);
    expect(pollCalls).toBe(0);
    expect(clock.sleeps).toEqual([]);
  });

  test("pollContinuation returns immediately when the first poll completes", async () => {
    const clock = createFakeClock();
    const seenTokens: Array<string> = [];

    const outcome = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "jive-cont-v1.initialToken",
      poll: async (token, { attempt }) => {
        seenTokens.push(`${attempt}:${token}`);
        return { status: "completed", result: { verified: true } };
      },
    });

    expect(outcome).toEqual({
      status: "completed",
      result: { verified: true },
      attempts: 1,
    });
    expect(seenTokens).toEqual(["1:jive-cont-v1.initialToken"]);
    expect(clock.sleeps).toEqual([]);
  });

  test("runContinuationFlow propagates terminal start outcomes without invoking poll()", async () => {
    const clock = createFakeClock();
    let pollCalls = 0;

    const denied = await runContinuationFlow<string>({
      ...CONTINUATION_FLOW_OPTIONS_DEFAULTS,
      now: clock.now,
      sleep: clock.sleep,
      start: async () => ({ status: "denied", reason: "Owner permission required." }),
      poll: async () => {
        pollCalls += 1;
        return { status: "completed", result: "unused" };
      },
    });

    const expired = await runContinuationFlow<string>({
      ...CONTINUATION_FLOW_OPTIONS_DEFAULTS,
      now: clock.now,
      sleep: clock.sleep,
      start: async () => ({ status: "expired", maybeReason: Option.some("Challenge already expired.") }),
      poll: async () => {
        pollCalls += 1;
        return { status: "completed", result: "unused" };
      },
    });

    expect(denied).toEqual({ status: "denied", reason: "Owner permission required.", attempts: 0 });
    expect(expired).toEqual({ status: "expired", maybeReason: Option.some("Challenge already expired."), attempts: 0 });
    expect(pollCalls).toBe(0);
  });
});

describe("multi-step pending -> completed with token rotation", () => {
  test("feeds rotated continuation tokens into subsequent polls and notifies onStarted and onPending", async () => {
    const clock = createFakeClock(10_000);
    const receivedTokens: Array<string> = [];
    type DeviceStartMeta = { readonly kind: "device-code"; readonly userCode: string; readonly verificationUrl: string };
    const startedEvents: Array<ContinuationStartedEvent<DeviceStartMeta>> = [];
    const progressEvents: Array<ContinuationPollProgress> = [];

    const pollQueue: Array<ContinuationPollOutcome<{ readonly connectionId: string }>> = [
      {
        status: "pending",
        ...CONTINUATION_PENDING_DEFAULTS,
        maybeContinuationToken: Option.some("jive-cont-v1.tokenStep2"),
      },
      {
        status: "pending",
        ...CONTINUATION_PENDING_DEFAULTS,
        maybeContinuationToken: Option.none(),
      },
      {
        status: "pending",
        ...CONTINUATION_PENDING_DEFAULTS,
        maybeContinuationToken: Option.some("jive-cont-v1.tokenStep3"),
        maybeIntervalMs: Option.some(3_000),
      },
      {
        status: "completed",
        result: { connectionId: "npm:conn-42" },
      },
    ];

    const outcome = await runContinuationFlow<{ readonly connectionId: string }, DeviceStartMeta>({
      ...CONTINUATION_FLOW_OPTIONS_DEFAULTS,
      intervalMs: 2_000,
      waitBeforeFirstPoll: true,
      now: clock.now,
      sleep: clock.sleep,
      start: async () => ({
        status: "pending",
        continuationToken: "jive-cont-v1.tokenStep1",
        maybeIntervalMs: Option.some(2_500),
        maybeExpiresAt: Option.some(70_000),
        metadata: {
          kind: "device-code",
          userCode: "WXYZ-9876",
          verificationUrl: "https://example.com/activate",
        },
      }),
      maybeOnStarted: Option.some((event) => {
        startedEvents.push(event);
      }),
      maybeOnPending: Option.some((progress) => {
        progressEvents.push(progress);
      }),
      poll: async (token) => {
        receivedTokens.push(token);
        const maybeNext = Option.fromUndefinedOr(pollQueue.shift());
        return Option.getOrElse(maybeNext, () => ({ status: "failed" as const, reason: "Unexpected extra poll", retryable: false }));
      },
    });

    expect(outcome).toEqual({
      status: "completed",
      result: { connectionId: "npm:conn-42" },
      attempts: 4,
    });
    expect(startedEvents).toEqual([
      {
        metadata: {
          kind: "device-code",
          userCode: "WXYZ-9876",
          verificationUrl: "https://example.com/activate",
        },
        intervalMs: 2_500,
        maybeExpiresAt: Option.some(70_000),
      },
    ]);
    expect(receivedTokens).toEqual(["jive-cont-v1.tokenStep1", "jive-cont-v1.tokenStep2", "jive-cont-v1.tokenStep2", "jive-cont-v1.tokenStep3"]);
    expect(clock.sleeps).toEqual([2_500, 2_500, 2_500, 3_000]);
    expect(progressEvents).toEqual([
      { attempt: 1, nextIntervalMs: 2_500, slowDown: false, rotated: true, maybeExpiresAt: Option.some(70_000) },
      { attempt: 2, nextIntervalMs: 2_500, slowDown: false, rotated: false, maybeExpiresAt: Option.some(70_000) },
      { attempt: 3, nextIntervalMs: 3_000, slowDown: false, rotated: true, maybeExpiresAt: Option.some(70_000) },
    ]);
  });

  test("rejects blank initial or rotated continuation tokens cleanly", async () => {
    const clock = createFakeClock();

    const blankInitial = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "   ",
      poll: async () => ({ status: "completed", result: "ok" }),
    });
    expect(blankInitial).toEqual({
      status: "failed",
      reason: "Continuation token must be a non-empty string.",
      retryable: false,
      attempts: 0,
    });

    const blankRotated = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "jive-cont-v1.validToken",
      poll: async () => ({
        status: "pending",
        ...CONTINUATION_PENDING_DEFAULTS,
        maybeContinuationToken: Option.some("  "),
      }),
    });
    expect(blankRotated).toEqual({
      status: "failed",
      reason: "Rotated continuation token must be a non-empty string.",
      retryable: false,
      attempts: 1,
    });
  });
});

describe("slowDown interval backoff capped at maxIntervalMs", () => {
  test("increases interval by slowDownStepMs on slowDown and caps at maxIntervalMs", async () => {
    const clock = createFakeClock();
    const responses: Array<ContinuationPollOutcome<string>> = [
      { status: "pending", ...CONTINUATION_PENDING_DEFAULTS, slowDown: true },
      { status: "pending", ...CONTINUATION_PENDING_DEFAULTS, slowDown: true },
      { status: "pending", ...CONTINUATION_PENDING_DEFAULTS, slowDown: true },
      { status: "pending", ...CONTINUATION_PENDING_DEFAULTS, slowDown: false },
      { status: "completed", result: "done" },
    ];

    const outcome = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      intervalMs: 4_000,
      slowDownStepMs: 5_000,
      maxIntervalMs: 12_000,
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "tok-slowdown",
      poll: async () => {
        const maybeNext = Option.fromUndefinedOr(responses.shift());
        return Option.getOrElse(maybeNext, () => ({ status: "completed" as const, result: "fallback" }));
      },
    });

    expect(outcome).toEqual({ status: "completed", result: "done", attempts: 5 });
    expect(clock.sleeps).toEqual([9_000, 12_000, 12_000, 12_000]);
  });

  test("honors server interval hints alongside slowDown without exceeding maxIntervalMs", async () => {
    const clock = createFakeClock();
    const responses: Array<ContinuationPollOutcome<string>> = [
      // Server echoes current interval (2000) while signaling slowDown -> backs off by step to 5000.
      { status: "pending", ...CONTINUATION_PENDING_DEFAULTS, maybeIntervalMs: Option.some(2_000), slowDown: true },
      // Server asks for 9000 with slowDown (larger than 5000 + 3000 = 8000) -> uses 9000.
      { status: "pending", ...CONTINUATION_PENDING_DEFAULTS, maybeIntervalMs: Option.some(9_000), slowDown: true },
      // Server asks for 20000 without slowDown -> capped to maxIntervalMs (10000).
      { status: "pending", ...CONTINUATION_PENDING_DEFAULTS, maybeIntervalMs: Option.some(20_000), slowDown: false },
      // Server lowers interval to 3000 without slowDown -> uses 3000.
      { status: "pending", ...CONTINUATION_PENDING_DEFAULTS, maybeIntervalMs: Option.some(3_000), slowDown: false },
      { status: "completed", result: "ok" },
    ];

    const outcome = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      intervalMs: 2_000,
      slowDownStepMs: 3_000,
      maxIntervalMs: 10_000,
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "tok-hints",
      poll: async () => {
        const maybeNext = Option.fromUndefinedOr(responses.shift());
        return Option.getOrElse(maybeNext, () => ({ status: "completed" as const, result: "fallback" }));
      },
    });

    expect(outcome).toEqual({ status: "completed", result: "ok", attempts: 5 });
    expect(clock.sleeps).toEqual([5_000, 9_000, 10_000, 3_000]);
  });
});

describe("deadline and expiry handling", () => {
  test("returns expired immediately when maybeExpiresAt is already reached", async () => {
    const clock = createFakeClock(50_000);
    let pollCalls = 0;

    const outcome = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      maybeExpiresAt: Option.some(50_000),
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "tok-expired",
      poll: async () => {
        pollCalls += 1;
        return { status: "completed", result: "never" };
      },
    });

    expect(outcome.status).toBe("expired");
    expect(outcome.attempts).toBe(0);
    expect(pollCalls).toBe(0);
    expect(clock.sleeps).toEqual([]);
  });

  test("clamps the final sleep to remaining time and stops at maybeTimeoutMs without polling past deadline", async () => {
    const clock = createFakeClock(10_000);
    let pollCalls = 0;

    const outcome = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      intervalMs: 4_000,
      maybeTimeoutMs: Option.some(10_000),
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "tok-timeout",
      poll: async () => {
        pollCalls += 1;
        return { status: "pending", ...CONTINUATION_PENDING_DEFAULTS };
      },
    });

    expect(outcome.status).toBe("expired");
    expect(outcome.attempts).toBe(3);
    expect(pollCalls).toBe(3);
    // Attempts at t=10000 (sleep 4000 -> 14000), t=14000 (sleep 4000 -> 18000), t=18000 (clamped sleep 2000 -> 20000 == deadline -> expired).
    expect(clock.sleeps).toEqual([4_000, 4_000, 2_000]);
  });

  test("preserves caller maybeTimeoutMs ceiling even if a rotated pending response advertises a later expiresAt", async () => {
    const clock = createFakeClock(1_000);
    let pollCalls = 0;

    const outcome = await runContinuationFlow({
      ...CONTINUATION_FLOW_OPTIONS_DEFAULTS,
      intervalMs: 3_000,
      maybeTimeoutMs: Option.some(5_000),
      now: clock.now,
      sleep: clock.sleep,
      start: async () => ({
        status: "pending",
        ...CONTINUATION_START_PENDING_DEFAULTS,
        continuationToken: "tok-ceiling-1",
        maybeExpiresAt: Option.some(60_000),
        metadata: { kind: "oauth-pkce" as const, authorizationUrl: "https://example.com/oauth" },
      }),
      poll: async () => {
        pollCalls += 1;
        return {
          status: "pending",
          ...CONTINUATION_PENDING_DEFAULTS,
          maybeContinuationToken: Option.some(`tok-ceiling-${pollCalls + 1}`),
          maybeExpiresAt: Option.some(90_000),
        };
      },
    });

    expect(outcome.status).toBe("expired");
    expect(outcome.attempts).toBe(2);
    expect(clock.sleeps).toEqual([3_000, 2_000]);
  });

  test("honors server-tightened maybeExpiresAt returned by a pending poll", async () => {
    const clock = createFakeClock(1_000);

    const outcome = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      intervalMs: 5_000,
      maybeExpiresAt: Option.some(60_000),
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "tok-tighten",
      poll: async () => ({
        status: "pending",
        ...CONTINUATION_PENDING_DEFAULTS,
        maybeExpiresAt: Option.some(2_500),
      }),
    });

    expect(outcome.status).toBe("expired");
    expect(outcome.attempts).toBe(1);
    expect(clock.sleeps).toEqual([1_500]);
  });

  test("returns expired immediately without sleeping when a slow poll finishes past the deadline", async () => {
    const clock = createFakeClock(10_000);

    const outcome = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      intervalMs: 5_000,
      maybeExpiresAt: Option.some(12_000),
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "tok-slow-poll",
      poll: async () => {
        clock.advance(2_500);
        return { status: "pending", ...CONTINUATION_PENDING_DEFAULTS };
      },
    });

    expect(outcome.status).toBe("expired");
    expect(outcome.attempts).toBe(1);
    expect(clock.sleeps).toEqual([]);
  });
});

describe("cancellation via AbortSignal and maybeIsCancelled", () => {
  test("cancels immediately when AbortSignal is already aborted before start or poll", async () => {
    const clock = createFakeClock();
    const controller = new AbortController();
    controller.abort();
    let startCalls = 0;
    let pollCalls = 0;

    const flowOutcome = await runContinuationFlow({
      ...CONTINUATION_FLOW_OPTIONS_DEFAULTS,
      maybeSignal: Option.some(controller.signal),
      now: clock.now,
      sleep: clock.sleep,
      start: async () => {
        startCalls += 1;
        return { status: "completed", result: "unreachable" };
      },
      poll: async () => {
        pollCalls += 1;
        return { status: "completed", result: "unreachable" };
      },
    });

    const pollOutcome = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      maybeSignal: Option.some(controller.signal),
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "tok-preaborted",
      poll: async () => {
        pollCalls += 1;
        return { status: "completed", result: "unreachable" };
      },
    });

    expect(flowOutcome.status).toBe("cancelled");
    expect(flowOutcome.attempts).toBe(0);
    expect(pollOutcome.status).toBe("cancelled");
    expect(pollOutcome.attempts).toBe(0);
    expect(startCalls).toBe(0);
    expect(pollCalls).toBe(0);
  });

  test("cancels during sleep with defaultContinuationSleep without waiting for the timer or polling again", async () => {
    const controller = new AbortController();
    let pollCalls = 0;

    const promise = pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      intervalMs: 60_000,
      maybeSignal: Option.some(controller.signal),
      sleep: defaultContinuationSleep,
      continuationToken: "tok-sleep-abort",
      poll: async () => {
        pollCalls += 1;
        queueMicrotask(() => {
          controller.abort();
        });
        return { status: "pending", ...CONTINUATION_PENDING_DEFAULTS };
      },
    });

    const outcome = await promise;
    expect(outcome.status).toBe("cancelled");
    expect(outcome.attempts).toBe(1);
    expect(pollCalls).toBe(1);
  });

  test("cancels during injected sleep when AbortSignal fires mid-wait", async () => {
    const controller = new AbortController();
    const sleeps: Array<number> = [];
    let pollCalls = 0;

    const outcome = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      intervalMs: 5_000,
      maybeSignal: Option.some(controller.signal),
      now: () => 1_000,
      sleep: async (ms, maybeSignal) => {
        sleeps.push(ms);
        expect(Option.isSome(maybeSignal)).toBe(true);
        controller.abort();
      },
      continuationToken: "tok-injected-sleep-abort",
      poll: async () => {
        pollCalls += 1;
        return { status: "pending", ...CONTINUATION_PENDING_DEFAULTS };
      },
    });

    expect(outcome.status).toBe("cancelled");
    expect(outcome.attempts).toBe(1);
    expect(pollCalls).toBe(1);
    expect(sleeps).toEqual([5_000]);
  });

  test("cancels right after poll when AbortSignal aborts during poll (pending return or thrown AbortError)", async () => {
    const clock = createFakeClock();
    const pendingController = new AbortController();
    let pendingPolls = 0;

    const afterPending = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      maybeSignal: Option.some(pendingController.signal),
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "tok-abort-after-poll",
      poll: async () => {
        pendingPolls += 1;
        pendingController.abort();
        return { status: "pending", ...CONTINUATION_PENDING_DEFAULTS };
      },
    });

    expect(afterPending.status).toBe("cancelled");
    expect(afterPending.attempts).toBe(1);
    expect(pendingPolls).toBe(1);
    expect(clock.sleeps).toEqual([]);

    const throwController = new AbortController();
    const afterThrow = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      maybeSignal: Option.some(throwController.signal),
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "tok-abort-throw",
      poll: async () => {
        throwController.abort();
        throw new Error("The operation was aborted");
      },
    });

    expect(afterThrow.status).toBe("cancelled");
    expect(afterThrow.attempts).toBe(1);
    expect(clock.sleeps).toEqual([]);
  });

  test("cancels inside onStarted or via maybeIsCancelled predicate", async () => {
    const clock = createFakeClock();
    let cancelled = false;
    let pollCalls = 0;

    const outcome = await runContinuationFlow({
      ...CONTINUATION_FLOW_OPTIONS_DEFAULTS,
      maybeIsCancelled: Option.some(() => cancelled),
      now: clock.now,
      sleep: clock.sleep,
      start: async () => ({
        status: "pending",
        ...CONTINUATION_START_PENDING_DEFAULTS,
        continuationToken: "tok-cancel-in-started",
        metadata: { kind: "ssh-key-setup" as const },
      }),
      maybeOnStarted: Option.some(() => {
        cancelled = true;
      }),
      poll: async () => {
        pollCalls += 1;
        return { status: "completed", result: "never" };
      },
    });

    expect(outcome.status).toBe("cancelled");
    expect(outcome.attempts).toBe(0);
    expect(pollCalls).toBe(0);
  });
});

describe("transient errors vs fatal refusals", () => {
  test("retries transient thrown errors up to maxTransientErrors, resets after pending, and succeeds", async () => {
    const clock = createFakeClock();
    let call = 0;

    const outcome = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      intervalMs: 1_000,
      slowDownStepMs: 2_000,
      maxIntervalMs: 10_000,
      maxTransientErrors: 2,
      isTransientError: (error) => error instanceof Error && error.message.includes("503"),
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "tok-transient-ok",
      poll: async () => {
        call += 1;
        if (call === 1 || call === 2) {
          throw new Error("HTTP 503 Service Unavailable");
        }
        if (call === 3) {
          return { status: "pending", ...CONTINUATION_PENDING_DEFAULTS };
        }
        if (call === 4 || call === 5) {
          throw new Error("HTTP 503 Gateway Timeout");
        }
        return { status: "completed", result: "recovered" };
      },
    });

    expect(outcome).toEqual({
      status: "completed",
      result: "recovered",
      attempts: 6,
    });
    // Error 1 -> 3000, Error 2 -> 5000, Pending 3 -> 5000 (resets counter), Error 4 -> 7000, Error 5 -> 9000.
    expect(clock.sleeps).toEqual([3_000, 5_000, 5_000, 7_000, 9_000]);
  });

  test("fails once consecutive transient errors exceed maxTransientErrors", async () => {
    const clock = createFakeClock();

    const outcome = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      intervalMs: 1_000,
      slowDownStepMs: 1_000,
      maxTransientErrors: 2,
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "tok-transient-exhausted",
      poll: async () => ({
        status: "failed",
        reason: "Upstream temporarily unreachable.",
        retryable: true,
      }),
    });

    expect(outcome).toEqual({
      status: "failed",
      reason: "Upstream temporarily unreachable.",
      retryable: true,
      attempts: 3,
    });
    expect(clock.sleeps).toEqual([2_000, 3_000]);
  });

  test("stops immediately without retrying on fatal refusals, non-retryable failures, and non-transient exceptions", async () => {
    const clock = createFakeClock();

    const denied = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      maxTransientErrors: 5,
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "tok-denied",
      poll: async () => ({ status: "denied", reason: "User rejected authorization request." }),
    });
    expect(denied).toEqual({
      status: "denied",
      reason: "User rejected authorization request.",
      attempts: 1,
    });

    const fatalOutcome = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      maxTransientErrors: 5,
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "tok-fatal-outcome",
      poll: async () => ({ status: "failed", reason: "Invalid OAuth client configuration.", retryable: false }),
    });
    expect(fatalOutcome).toEqual({
      status: "failed",
      reason: "Invalid OAuth client configuration.",
      retryable: false,
      attempts: 1,
    });

    const fatalThrown = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      maxTransientErrors: 5,
      isTransientError: () => false,
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: "tok-fatal-throw",
      poll: async () => {
        throw new Error("HTTP 403 Forbidden");
      },
    });
    expect(fatalThrown).toEqual({
      status: "failed",
      reason: "HTTP 403 Forbidden",
      retryable: false,
      attempts: 1,
    });
    expect(clock.sleeps).toEqual([]);
  });
});

describe("continuationToken redaction in errors and outcomes", () => {
  test("never leaks initial, rotated, URI-encoded, or sealed continuation tokens in thrown errors", async () => {
    const clock = createFakeClock();
    const initialToken = "opaque/token+alpha=1";
    const rotatedToken = "opaque/token+beta=2";
    const extraSealedToken = "jive-cont-v1.eyJ2IjoxLCJrdiI6MSwicyI6InNlY3JldCJ9";
    let step = 0;

    const outcome = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: initialToken,
      poll: async () => {
        step += 1;
        if (step === 1) {
          return {
            status: "pending",
            ...CONTINUATION_PENDING_DEFAULTS,
            maybeContinuationToken: Option.some(rotatedToken),
          };
        }
        throw new Error(`Poll failed for ${rotatedToken} (prev=${initialToken}, url=${encodeURIComponent(rotatedToken)}, sealed=${extraSealedToken})`);
      },
    });

    expect(outcome.status).toBe("failed");
    if (outcome.status !== "failed") throw new Error("Expected failed outcome");
    expect(outcome.reason).not.toContain(initialToken);
    expect(outcome.reason).not.toContain(rotatedToken);
    expect(outcome.reason).not.toContain(encodeURIComponent(rotatedToken));
    expect(outcome.reason).not.toContain(extraSealedToken);
    const redacted = REDACTED_CONTINUATION_TOKEN;
    expect(outcome.reason).toBe(`Poll failed for ${redacted} (prev=${redacted}, url=${redacted}, sealed=${redacted})`);
  });

  test("redacts continuation tokens echoed inside denied, failed, expired, cancelled, start(), and callback errors", async () => {
    const clock = createFakeClock();
    const secretToken = "jive-cont-v1.secretContinuationPayload_ABC-123";

    const denied = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: secretToken,
      poll: async () => ({ status: "denied", reason: `Denied token ${secretToken}` }),
    });
    expect(denied).toEqual({
      status: "denied",
      reason: `Denied token ${REDACTED_CONTINUATION_TOKEN}`,
      attempts: 1,
    });

    const expired = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: secretToken,
      poll: async () => ({ status: "expired", maybeReason: Option.some(`Expired ${secretToken}`) }),
    });
    expect(expired).toEqual({
      status: "expired",
      maybeReason: Option.some(`Expired ${REDACTED_CONTINUATION_TOKEN}`),
      attempts: 1,
    });

    const cancelled = await pollContinuation({
      ...CONTINUATION_POLL_OPTIONS_DEFAULTS,
      now: clock.now,
      sleep: clock.sleep,
      continuationToken: secretToken,
      poll: async () => ({ status: "cancelled", maybeReason: Option.some(`Cancelled ${secretToken}`) }),
    });
    expect(cancelled).toEqual({
      status: "cancelled",
      maybeReason: Option.some(`Cancelled ${REDACTED_CONTINUATION_TOKEN}`),
      attempts: 1,
    });

    const startFailed = await runContinuationFlow({
      ...CONTINUATION_FLOW_OPTIONS_DEFAULTS,
      now: clock.now,
      sleep: clock.sleep,
      start: async () => {
        throw new Error(`Start crashed with ${secretToken}`);
      },
      poll: async () => ({ status: "completed", result: "unused" }),
    });
    expect(startFailed).toEqual({
      status: "failed",
      reason: `Start crashed with ${REDACTED_CONTINUATION_TOKEN}`,
      retryable: true,
      attempts: 0,
    });

    const onStartedFailed = await runContinuationFlow({
      ...CONTINUATION_FLOW_OPTIONS_DEFAULTS,
      now: clock.now,
      sleep: clock.sleep,
      start: async () => ({
        status: "pending",
        ...CONTINUATION_START_PENDING_DEFAULTS,
        continuationToken: secretToken,
        metadata: { kind: "npm-passkey-approval" as const },
      }),
      maybeOnStarted: Option.some(() => {
        throw new Error(`UI failed for ${secretToken}`);
      }),
      poll: async () => ({ status: "completed", result: "unused" }),
    });
    expect(onStartedFailed).toEqual({
      status: "failed",
      reason: `UI failed for ${REDACTED_CONTINUATION_TOKEN}`,
      retryable: false,
      attempts: 0,
    });
  });

  test("redactContinuationTokens and sanitizeContinuationError handle overlapping prefixes and non-Error throwables", () => {
    const shortToken = "TOKEN";
    const longToken = "TOKEN-LONG-12345";
    const redacted = redactContinuationTokens(`saw ${longToken} and ${shortToken}`, [shortToken, longToken]);
    expect(redacted).toBe(`saw ${REDACTED_CONTINUATION_TOKEN} and ${REDACTED_CONTINUATION_TOKEN}`);

    expect(sanitizeContinuationError("raw error with jive-cont-v1.abc_123", [])).toBe(`raw error with ${REDACTED_CONTINUATION_TOKEN}`);
    expect(sanitizeContinuationError({ message: "record error with secret-xyz" }, ["secret-xyz"])).toBe(`record error with ${REDACTED_CONTINUATION_TOKEN}`);
    expect(sanitizeContinuationError(42, ["secret-xyz"])).toBe("Continuation polling failed.");
  });
});
