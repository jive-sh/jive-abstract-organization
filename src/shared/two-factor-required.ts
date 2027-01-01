import { v, type Infer } from "convex/values";
import { Schema } from "effect";

export const twoFactorActorValidator = v.union(v.literal("human"), v.literal("agent"));

export const twoFactorRequiredFields = {
  status: v.literal("two_factor_required"),
  challengeId: v.string(),
  challengeNonce: v.string(),
  webAuthnChallenge: v.optional(v.string()),
  argsHash: v.string(),
  reason: v.string(),
  actor: twoFactorActorValidator,
  provider: v.string(),
  resourceType: v.string(),
  connectorMount: v.string(),
  connectionId: v.optional(v.string()),
  instance: v.string(),
  permission: v.string(),
  functionName: v.string(),
  changeSummary: v.string(),
  actionLabel: v.string(),
  resourceTypeLabel: v.string(),
  targetLabel: v.string(),
  deviceId: v.optional(v.string()),
  deviceName: v.optional(v.string()),
  expiresAt: v.number(),
  description: v.optional(v.string()),
};

export const twoFactorRequiredValidator = v.object(twoFactorRequiredFields);
export type TwoFactorRequiredResponse = Infer<typeof twoFactorRequiredValidator>;

export const TwoFactorActorSchema = Schema.Literals(["human", "agent"]);

export const TwoFactorRequiredSchema = Schema.Struct({
  status: Schema.Literal("two_factor_required"),
  challengeId: Schema.String,
  challengeNonce: Schema.String,
  webAuthnChallenge: Schema.OptionFromOptionalKey(Schema.String),
  argsHash: Schema.String,
  reason: Schema.String,
  actor: TwoFactorActorSchema,
  provider: Schema.String,
  resourceType: Schema.String,
  connectorMount: Schema.String,
  connectionId: Schema.OptionFromOptionalKey(Schema.String),
  instance: Schema.String,
  permission: Schema.String,
  functionName: Schema.String,
  changeSummary: Schema.String,
  actionLabel: Schema.String,
  resourceTypeLabel: Schema.String,
  targetLabel: Schema.String,
  deviceId: Schema.OptionFromOptionalKey(Schema.String),
  deviceName: Schema.OptionFromOptionalKey(Schema.String),
  expiresAt: Schema.Number,
  description: Schema.OptionFromOptionalKey(Schema.String),
});
export type DecodedTwoFactorRequired = typeof TwoFactorRequiredSchema.Type;
