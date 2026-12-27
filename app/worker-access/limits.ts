import { ConvexError } from "convex/values";
import { Option } from "effect";

/** How large each thing a worker sends may be: code's limits, since a validator has none. */
export const MAX_FIELDS_BYTES = 200_000;
export const MAX_NOTE_BYTES = 20_000;
export const MAX_ERROR_BYTES = 20_000;
export const MAX_FILTER_BYTES = 20_000;
export const MAX_OTHERS = 50;
export const MAX_FILES = 40;
export const MAX_FILE_BYTES = 5_000_000;
export const MAX_FILE_NAME = 120;
export const MAX_FEEDBACK_BYTES = 100_000;
export const MAX_FEEDBACK_ID = 160;
/** Feedback items a device may add in an hour: an hour of an agent's work, or a whole imported queue. */
export const MAX_FEEDBACK_PER_HOUR = 300;
/** A workflow comment's text, in characters (Unicode code points), for a person's and an agent's alike. */
export const MAX_COMMENT_TEXT = 8000;
/** A reaction's emoji, in characters: room for one emoji made of several joined code points. */
export const MAX_COMMENT_EMOJI = 16;
/** The name an agent posts and reacts under, in characters. */
export const MAX_COMMENT_AGENT = 64;
/** The key that makes an agent's reply idempotent, in characters. */
export const MAX_COMMENT_REPLY_KEY = 200;

const MIN_LEASE_MS = 1000;
const MAX_LEASE_MS = 30 * 60_000;

const tooLarge = (what: string): never => {
  throw new ConvexError({ tag: "WorkerRequestTooLarge", message: `${what} is too large` });
};

/** A value's size as JSON. What JSON has no text for is empty. */
const bytesOf = (value: unknown): number => new TextEncoder().encode(Option.getOrElse(Option.fromUndefinedOr(JSON.stringify(value)), () => "")).byteLength;

/** Refuses a part of a call that is larger than its limit. One that wasn't sent never is. */
export const refuseOver = (what: string, maybeValue: Option.Option<unknown>, limit: number): void => {
  if (Option.exists(maybeValue, (value) => bytesOf(value) > limit)) tooLarge(what);
};

export const refuseMoreThan = (what: string, count: number, limit: number): void => {
  if (count > limit) tooLarge(what);
};

/** A run is given out for as long as its lease, so a worker that stops holds a task for 30 minutes at most. */
export const refuseLease = (leaseMs: number): void => {
  if (!(leaseMs >= MIN_LEASE_MS && leaseMs <= MAX_LEASE_MS))
    throw new ConvexError({ tag: "WorkerRefused", message: "a lease is from one second to 30 minutes" });
};
