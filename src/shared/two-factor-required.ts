import { v, type Infer } from "convex/values";
import { Option, Predicate, Schema } from "effect";

const textEncoder = new TextEncoder();

const toHex = (bytes: Uint8Array): string => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const encodeBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64 = btoa(binary);
  return base64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};

/** Deterministic canonical JSON serialization with recursively sorted object keys. */
export const canonicalTwoFactorJson = (value: unknown): string => {
  if (Predicate.isString(value)) return JSON.stringify(value);
  if (Predicate.isBoolean(value)) return value ? "true" : "false";
  if (Predicate.isNumber(value)) return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (value instanceof Uint8Array) return JSON.stringify({ $bytes: encodeBase64Url(value) });
  if (value instanceof ArrayBuffer) return JSON.stringify({ $bytes: encodeBase64Url(new Uint8Array(value)) });
  if (Array.isArray(value)) {
    const items = value.map((item) => (Option.isNone(Option.fromUndefinedOr(item)) ? "null" : canonicalTwoFactorJson(item)));
    return `[${items.join(",")}]`;
  }
  if (Predicate.isObject(value)) {
    const entries = Object.entries(value)
      .filter(([, entryValue]) => Option.isSome(Option.fromUndefinedOr(entryValue)))
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalTwoFactorJson(entryValue)}`);
    return `{${entries.join(",")}}`;
  }
  return "null";
};

/**
 * Deterministic lowercase 64-character hex SHA-256 digest of a 2FA action's arguments.
 * Treats absent/nullish arguments as `{}` and hashes every defined key verbatim without stripping transport-like keys.
 */
export const hashTwoFactorActionArgs = async (args: unknown): Promise<string> => {
  const normalized = Option.getOrElse(Option.fromNullishOr(args), () => ({}));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", textEncoder.encode(canonicalTwoFactorJson(normalized))));
  return toHex(digest);
};

export const twoFactorActorValidator = v.union(v.literal("human"), v.literal("agent"));

export const twoFactorRequiredFields = {
  status: v.literal("two_factor_required"),
  challengeId: v.string(),
  challengeNonce: v.string(),
  webAuthnChallenge: v.optional(v.string()),
  argsHash: v.string(),
  submittedArgsHash: v.optional(v.string()),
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
  submittedArgsHash: Schema.OptionFromOptionalKey(Schema.String),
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
