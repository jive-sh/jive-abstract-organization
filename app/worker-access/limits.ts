import { ConvexError } from "convex/values"

/** How large each thing a worker sends may be: code's limits, since a validator has none. */
export const MAX_FIELDS_BYTES = 200_000
export const MAX_NOTE_BYTES = 20_000
export const MAX_ERROR_BYTES = 20_000
export const MAX_OTHERS = 50
export const MAX_FILES = 40
export const MAX_FILE_BYTES = 5_000_000
export const MAX_FILE_NAME = 120
export const MAX_FEEDBACK_BYTES = 100_000
export const MAX_FEEDBACK_ID = 160
/** Feedback items a device may add in an hour: an hour of an agent's work, or a whole imported queue. */
export const MAX_FEEDBACK_PER_HOUR = 300
/** A workflow comment's text, in characters (Unicode code points), for a person's and an agent's alike. */
export const MAX_COMMENT_TEXT = 8000
/** A reaction's emoji, in characters: room for one emoji made of several joined code points. */
export const MAX_COMMENT_EMOJI = 16
/** The name an agent posts and reacts under, in characters. */
export const MAX_COMMENT_AGENT = 64
/** The key that makes an agent's reply idempotent, in characters. */
export const MAX_COMMENT_REPLY_KEY = 200

const tooLarge = (what: string): never => {
  throw new ConvexError({ tag: "WorkerRequestTooLarge", message: `${what} is too large` })
}

const bytesOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength

export const refuseOver = (what: string, value: unknown, limit: number): void => {
  if (bytesOf(value) > limit) tooLarge(what)
}

export const refuseMoreThan = (what: string, count: number, limit: number): void => {
  if (count > limit) tooLarge(what)
}
