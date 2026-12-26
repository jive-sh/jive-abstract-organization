import { v, type Infer } from "convex/values";
import { Record, Schema } from "effect";
import { Refused } from "./connection-answers";

/** The code a person approves on the system's own page, and when to ask again whether they have. */
export const deviceStepValidator = v.object({
  kind: v.literal("device-code"),
  verificationUrl: v.string(),
  verificationUrlComplete: v.optional(v.string()),
  userCode: v.string(),
  expiresAt: v.number(),
  pollAfterMs: v.number(),
});

/** What a connector component's device sign-in shows (`defineDeviceSignIn` in jive-abstract-connector). */
export const DeviceStarted = Schema.Struct({
  status: Schema.Literal("started"),
  requestId: Schema.String,
  verificationUrl: Schema.String,
  verificationUrlComplete: Schema.OptionFromOptionalKey(Schema.String),
  userCode: Schema.String,
  expiresAt: Schema.Number,
  pollAfterMs: Schema.Number,
});
export const DeviceStart = Schema.Union([DeviceStarted, Refused]);
export const DevicePoll = Schema.Union([
  Schema.Struct({ status: Schema.Literal("connected"), account: Schema.String, connectionId: Schema.OptionFromOptionalKey(Schema.String) }),
  Schema.Struct({ status: Schema.Literal("pending"), pollAfterMs: Schema.Number }),
  Schema.Struct({ status: Schema.Literal("denied"), reason: Schema.String }),
  Schema.Struct({ status: Schema.Literal("expired") }),
  Refused,
]);

export const deviceStepOf = (
  { verificationUrl, verificationUrlComplete, userCode, expiresAt }: typeof DeviceStarted.Type,
  pollAfterMs: number,
): Infer<typeof deviceStepValidator> => ({
  kind: "device-code",
  verificationUrl,
  userCode,
  expiresAt,
  pollAfterMs,
  ...Record.getSomes({ verificationUrlComplete }),
});
