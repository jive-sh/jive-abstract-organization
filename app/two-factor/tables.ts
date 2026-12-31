import { defineTable, type DataModelFromSchemaDefinition, type SchemaDefinition } from "convex/server";
import { v, type Infer } from "convex/values";

export const twoFactorActorValidator = v.union(v.literal("human"), v.literal("agent"));

export const twoFactorStatusValidator = v.union(v.literal("pending"), v.literal("approved"), v.literal("denied"), v.literal("consumed"), v.literal("expired"));

export const twoFactorVerificationMethodValidator = v.union(v.literal("passkey"), v.literal("totp"), v.literal("webauthn"));

export const webAuthnAssertionResponseValidator = v.object({
  clientDataJSON: v.string(),
  authenticatorData: v.string(),
  signature: v.string(),
  userHandle: v.optional(v.string()),
});
export type WebAuthnAssertionResponsePayload = Infer<typeof webAuthnAssertionResponseValidator>;

export const webAuthnAssertionValidator = v.object({
  id: v.string(),
  rawId: v.optional(v.string()),
  type: v.literal("public-key"),
  response: webAuthnAssertionResponseValidator,
});
export type WebAuthnAssertionPayload = Infer<typeof webAuthnAssertionValidator>;

export const twoFactorVerificationValidator = v.object({
  method: twoFactorVerificationMethodValidator,
  proof: v.optional(v.string()),
  assertion: v.optional(webAuthnAssertionValidator),
});
export type TwoFactorVerification = Infer<typeof twoFactorVerificationValidator>;

/**
 * Storage for declarative resource-action 2FA challenges and human/agent approvals inside an organization's Convex
 * database. Spread into `schema.ts`.
 */
export const twoFactorTables = {
  twoFactorChallenges: defineTable({
    organization: v.string(),
    /** Stable identifier returned to callers (`tfa_<uuid>`). */
    challengeId: v.string(),
    /** Cryptographically random 32-byte base64url WebAuthn challenge nonce bound to this challenge. */
    challengeNonce: v.optional(v.string()),
    /** Deterministic action fingerprint preventing replay across actors, runs, steps, targets, functions, or args. */
    fingerprint: v.string(),
    /** Canonical SHA-256 hex digest of the action's arguments (excluding auth/approval transport fields). */
    argsHash: v.optional(v.string()),
    actor: twoFactorActorValidator,
    /** `"account:<id>"` for human callers, `"workflow:<name>"` for agent callers. */
    requestedBy: v.string(),
    provider: v.string(),
    resourceType: v.string(),
    module: v.string(),
    connectorMount: v.string(),
    instance: v.string(),
    permission: v.string(),
    functionName: v.string(),
    /** Server-generated plain-English, secret-free summary of the exact change being approved. */
    changeSummary: v.optional(v.string()),
    /** Plain human-readable action label (e.g. `"Commit source"`). */
    actionLabel: v.optional(v.string()),
    /** Plain human-readable resource type label (e.g. `"Repository"`). */
    resourceTypeLabel: v.optional(v.string()),
    /** Clear human target label (never raw `"*"`). */
    targetLabel: v.optional(v.string()),
    /** Optional originating device ID from `syncedSessions` for human requests. */
    deviceId: v.optional(v.string()),
    workflow: v.optional(v.string()),
    step: v.optional(v.string()),
    run: v.optional(v.string()),
    description: v.optional(v.string()),
    status: twoFactorStatusValidator,
    createdAt: v.number(),
    expiresAt: v.number(),
    decidedBy: v.optional(v.string()),
    decidedAt: v.optional(v.number()),
    verificationMethod: v.optional(twoFactorVerificationMethodValidator),
    verificationCredentialId: v.optional(v.string()),
    verificationProof: v.optional(v.string()),
    consumedAt: v.optional(v.number()),
  })
    .index("by_org_challenge", ["organization", "challengeId"])
    .index("by_org_status", ["organization", "status"])
    .index("by_org_status_expires", ["organization", "status", "expiresAt"])
    .index("by_org_fingerprint_status", ["organization", "fingerprint", "status"]),
};

export type TwoFactorModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof twoFactorTables, true>>;

export const twoFactorRuleSummaryValidator = v.object({
  provider: v.string(),
  resourceType: v.string(),
  module: v.string(),
  connectorMount: v.string(),
  instance: v.string(),
  immutableId: v.optional(v.string()),
  resourceName: v.optional(v.string()),
  permissions: v.array(v.string()),
  functions: v.optional(v.array(v.string())),
  human: v.boolean(),
  agent: v.boolean(),
  description: v.optional(v.string()),
});
export type TwoFactorRuleSummary = Infer<typeof twoFactorRuleSummaryValidator>;

export const twoFactorChallengeSummaryValidator = v.object({
  challengeId: v.string(),
  challengeNonce: v.string(),
  webAuthnChallenge: v.string(),
  argsHash: v.string(),
  actor: twoFactorActorValidator,
  requestedBy: v.string(),
  provider: v.string(),
  resourceType: v.string(),
  module: v.string(),
  connectorMount: v.string(),
  instance: v.string(),
  permission: v.string(),
  functionName: v.string(),
  changeSummary: v.string(),
  actionLabel: v.string(),
  resourceTypeLabel: v.string(),
  targetLabel: v.string(),
  deviceId: v.optional(v.string()),
  workflow: v.optional(v.string()),
  step: v.optional(v.string()),
  run: v.optional(v.string()),
  description: v.optional(v.string()),
  status: twoFactorStatusValidator,
  createdAt: v.number(),
  expiresAt: v.number(),
  serverNow: v.number(),
  decidedBy: v.optional(v.string()),
  decidedAt: v.optional(v.number()),
  verificationMethod: v.optional(twoFactorVerificationMethodValidator),
  verificationCredentialId: v.optional(v.string()),
  consumedAt: v.optional(v.number()),
});
export type TwoFactorChallengeSummary = Infer<typeof twoFactorChallengeSummaryValidator>;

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
  instance: v.string(),
  permission: v.string(),
  functionName: v.string(),
  changeSummary: v.string(),
  actionLabel: v.string(),
  resourceTypeLabel: v.string(),
  targetLabel: v.string(),
  deviceId: v.optional(v.string()),
  expiresAt: v.number(),
  description: v.optional(v.string()),
};

export const twoFactorRequiredValidator = v.object(twoFactorRequiredFields);
export type TwoFactorRequiredResponse = Infer<typeof twoFactorRequiredValidator>;
