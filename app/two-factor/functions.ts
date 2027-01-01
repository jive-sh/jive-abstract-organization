import {
  actionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type ActionBuilder,
  type GenericDatabaseReader,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { ConvexError, v, type Infer } from "convex/values";
import { Array, Option, Record } from "effect";
import type { ResourceTwoFactorRule, TwoFactorPolicy } from "../../src/shared/organization-declaration";
import { resolvePersonCaller } from "../callers";
import { constantTimeEqual } from "../session-sync/crypto";
import type { SessionSyncAuthCtx, SessionSyncModel } from "../session-sync/index";
import {
  TEAM_AUTH_DEFAULTS,
  authorizePersonCapability,
  hasOrgCapability,
  resolvePersonTeams,
  type TeamAuthCtx,
  type TeamAuthSettings,
  type TeamModel,
} from "../teams/index";
import { resolveAllowedOriginsForAssertion, type FetchAssetLinks } from "./android-origins";
import { DEFAULT_TWO_FACTOR_DENIAL_COOLDOWN_MS, DEFAULT_TWO_FACTOR_MODULE, twoFactorFingerprint } from "./policy";
import { computeBoundWebAuthnChallenge, humanizeActionLabel, humanizeResourceTypeLabel, humanizeTargetLabel } from "./summary";
import {
  twoFactorActorValidator,
  twoFactorChallengeSummaryValidator,
  twoFactorRuleSummaryValidator,
  twoFactorVerificationMethodValidator,
  twoFactorVerificationValidator,
  type TwoFactorChallengeSummary,
  type TwoFactorModel,
  type TwoFactorRuleSummary,
  type TwoFactorVerification,
} from "./tables";
import {
  decodeWebAuthnAssertion,
  generateWebAuthnChallengeNonce,
  resolveDefaultWebAuthnConfig,
  verifyWebAuthnAssertion,
  type RegisteredPasskey,
  type TwoFactorWebAuthnConfig,
} from "./webauthn";

type TwoFactorAppModel = TwoFactorModel & TeamModel & SessionSyncModel;
type TwoFactorChallengeRow = TwoFactorModel["twoFactorChallenges"]["document"];

const action: ActionBuilder<TwoFactorAppModel, "public"> = actionGeneric;
const query: QueryBuilder<TwoFactorAppModel, "public"> = queryGeneric;
const mutation: MutationBuilder<TwoFactorAppModel, "public"> = mutationGeneric;
const internalQuery: QueryBuilder<TwoFactorAppModel, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<TwoFactorAppModel, "internal"> = internalMutationGeneric;

const MAX_PENDING_CHALLENGES = 200;
const MAX_FINGERPRINT_MATCHES = 16;

const registeredPasskeyValidator = v.object({
  credentialId: v.string(),
  publicKey: v.string(),
});

const prepareApproveArgs = v.object({
  challengeId: v.string(),
  sessionToken: v.string(),
  credentialId: v.optional(v.string()),
});

const prepareApproveReturns = v.union(
  v.object({
    status: v.literal("expired"),
    challengeId: v.string(),
  }),
  v.object({
    status: v.literal("ready"),
    account: v.string(),
    challengeId: v.string(),
    challengeNonce: v.string(),
    argsHash: v.string(),
    submittedArgsHash: v.optional(v.string()),
    webAuthnChallenge: v.string(),
    syncedPasskey: v.optional(registeredPasskeyValidator),
  }),
);

const expireChallengeArgs = v.object({
  challengeId: v.string(),
});

const commitApproveArgs = v.object({
  challengeId: v.string(),
  sessionToken: v.string(),
  expectedChallengeNonce: v.string(),
  expectedArgsHash: v.string(),
  expectedSubmittedArgsHash: v.optional(v.string()),
  expectedWebAuthnChallenge: v.string(),
  verificationMethod: twoFactorVerificationMethodValidator,
  verificationCredentialId: v.optional(v.string()),
  verificationProof: v.string(),
});

export interface VerifyTwoFactorProofInput {
  readonly organization: string;
  readonly account: string;
  readonly challengeId: string;
  readonly challengeNonce: string;
  readonly webAuthnChallenge: string;
  readonly argsHash: string;
  readonly maybeSubmittedArgsHash: Option.Option<string>;
  readonly verification: TwoFactorVerification;
}

export type VerifyTwoFactorProof = (input: VerifyTwoFactorProofInput) => boolean | Promise<boolean>;

export type LookupAccountPasskeys = (input: {
  readonly organization: string;
  readonly account: string;
  readonly credentialId: string;
}) => Option.Option<RegisteredPasskey> | Promise<Option.Option<RegisteredPasskey>>;

export interface TwoFactorFunctionsInput {
  readonly organization: string;
  readonly policy: TwoFactorPolicy;
  readonly teams: TeamAuthSettings;
  /** Convex module name exporting these 2FA functions (defaults to `"twoFactor"`). */
  readonly twoFactorModule: string;
  /**
   * Optional WebAuthn relying-party configuration (`rpId`, `expectedOrigins`, `requireUserVerification`).
   * Defaults to resolving `TWO_FACTOR_WEBAUTHN_RP_ID`, `TWO_FACTOR_WEBAUTHN_ORIGINS`, or `WEBSITE_DOMAIN`, falling
   * back to `jive.sh` / `https://jive.sh` with `requireUserVerification: true`.
   */
  readonly maybeWebAuthn: Option.Option<TwoFactorWebAuthnConfig>;
  /** Optional passkey lookup overriding the default `syncedPasskeys` table lookup for the approving account. */
  readonly maybeLookupPasskeys: Option.Option<LookupAccountPasskeys>;
  /**
   * Optional custom proof verifier overriding the default cryptographic WebAuthn assertion verifier (e.g. for custom
   * TOTP verifiers or tests). When `Option.none()`, `"passkey"` and `"webauthn"` assertions are cryptographically
   * verified via Web Crypto and `"totp"` fails closed.
   */
  readonly maybeVerifyProof: Option.Option<VerifyTwoFactorProof>;
  /** Optional fetch implementation for Digital Asset Links (`/.well-known/assetlinks.json`) lookups (used in tests). */
  readonly maybeFetchAssetLinks: Option.Option<FetchAssetLinks>;
}

export const TWO_FACTOR_FUNCTIONS_DEFAULTS: Pick<
  TwoFactorFunctionsInput,
  "teams" | "twoFactorModule" | "maybeWebAuthn" | "maybeLookupPasskeys" | "maybeVerifyProof" | "maybeFetchAssetLinks"
> = {
  teams: TEAM_AUTH_DEFAULTS,
  twoFactorModule: DEFAULT_TWO_FACTOR_MODULE,
  maybeWebAuthn: Option.none(),
  maybeLookupPasskeys: Option.none(),
  maybeVerifyProof: Option.none(),
  maybeFetchAssetLinks: Option.none(),
};

const refuse = (tag: string, message: string): never => {
  throw new ConvexError({ tag, message });
};

const summarizeRule = (rule: ResourceTwoFactorRule): TwoFactorRuleSummary => ({
  provider: rule.provider,
  resourceType: rule.resourceType,
  module: rule.module,
  connectorMount: rule.connectorMount,
  instance: rule.instance,
  ...Record.getSomes({ immutableId: rule.maybeImmutableId, resourceName: rule.maybeResourceName }),
  permissions: [...rule.permissions],
  ...Record.getSomes({ functions: Option.map(rule.maybeFunctions, (fns) => [...fns]) }),
  human: rule.human,
  agent: rule.agent,
  ...Record.getSomes({ description: rule.maybeDescription }),
});

const connectionIdsMatch = (maybeStoredConnectionId: Option.Option<string>, maybeRequestedConnectionId: Option.Option<string>): boolean =>
  Option.match(maybeRequestedConnectionId, {
    onNone: () => Option.isNone(maybeStoredConnectionId),
    onSome: (requested) => Option.contains(maybeStoredConnectionId, requested),
  });

const submittedArgsHashesMatch = (maybeStoredSubmittedArgsHash: Option.Option<string>, maybeRequestedSubmittedArgsHash: Option.Option<string>): boolean =>
  Option.match(maybeRequestedSubmittedArgsHash, {
    onNone: () => Option.isNone(maybeStoredSubmittedArgsHash),
    onSome: (requested) => Option.exists(maybeStoredSubmittedArgsHash, (stored) => constantTimeEqual(stored, requested)),
  });

const computeBoundChallengeForRow = async (row: TwoFactorChallengeRow, challengeNonce: string, approverAccountId: string): Promise<string> =>
  await computeBoundWebAuthnChallenge({
    organization: row.organization,
    challengeId: row.challengeId,
    challengeNonce,
    actor: row.actor,
    requestedBy: row.requestedBy,
    approverAccountId,
    provider: row.provider,
    resourceType: row.resourceType,
    connectorMount: row.connectorMount,
    maybeConnectionId: Option.fromUndefinedOr(row.connectionId),
    instance: row.instance,
    permission: row.permission,
    functionName: row.functionName,
    maybeStep: Option.fromUndefinedOr(row.step),
    argsHash: Option.getOrElse(Option.fromUndefinedOr(row.argsHash), () => ""),
    maybeSubmittedArgsHash: Option.fromUndefinedOr(row.submittedArgsHash),
    expiresAt: row.expiresAt,
  });

const resolveTargetLabel = (row: TwoFactorChallengeRow, resourceTypeLabel: string): string => {
  const maybeTargetLabel = Option.fromUndefinedOr(row.targetLabel);
  if (Option.isSome(maybeTargetLabel)) return maybeTargetLabel.value;
  return humanizeTargetLabel({
    instance: row.instance,
    resourceTypeLabel,
    connectorMount: row.connectorMount,
    maybeResourceName: Option.none(),
  });
};

const summarizeChallenge = async (
  row: TwoFactorChallengeRow,
  approverAccountId: string,
  serverNow: number = Date.now(),
): Promise<TwoFactorChallengeSummary> => {
  const challengeNonce = Option.getOrElse(Option.fromUndefinedOr(row.challengeNonce), () => "");
  const argsHash = Option.getOrElse(Option.fromUndefinedOr(row.argsHash), () => "");
  const maybeStep = Option.fromUndefinedOr(row.step);
  const webAuthnChallenge = challengeNonce.length > 0 ? await computeBoundChallengeForRow(row, challengeNonce, approverAccountId) : "";
  const actionLabel = Option.getOrElse(Option.fromUndefinedOr(row.actionLabel), () => humanizeActionLabel(row.functionName, row.permission));
  const maybeResourceTypeLabel = Option.fromUndefinedOr(row.resourceTypeLabel);
  const resourceTypeLabel = Option.getOrElse(maybeResourceTypeLabel, () => humanizeResourceTypeLabel(row.resourceType, Option.none()));
  const targetLabel = resolveTargetLabel(row, resourceTypeLabel);
  const changeSummary = Option.getOrElse(Option.fromUndefinedOr(row.changeSummary), () => "No arguments");
  return {
    challengeId: row.challengeId,
    challengeNonce,
    webAuthnChallenge,
    argsHash,
    actor: row.actor,
    requestedBy: row.requestedBy,
    provider: row.provider,
    resourceType: row.resourceType,
    module: row.module,
    connectorMount: row.connectorMount,
    instance: row.instance,
    permission: row.permission,
    functionName: row.functionName,
    changeSummary,
    actionLabel,
    resourceTypeLabel,
    targetLabel,
    ...Record.getSomes({
      submittedArgsHash: Option.fromUndefinedOr(row.submittedArgsHash),
      connectionId: Option.fromUndefinedOr(row.connectionId),
      deviceId: Option.fromUndefinedOr(row.deviceId),
      deviceName: Option.fromUndefinedOr(row.deviceName),
      workflow: Option.fromUndefinedOr(row.workflow),
      step: maybeStep,
      run: Option.fromUndefinedOr(row.run),
      description: Option.fromUndefinedOr(row.description),
    }),
    status: row.status,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    serverNow,
    ...Record.getSomes({
      decidedBy: Option.fromUndefinedOr(row.decidedBy),
      verificationCredentialId: Option.fromUndefinedOr(row.verificationCredentialId),
    }),
    ...Record.getSomes({
      verificationMethod: Option.fromUndefinedOr(row.verificationMethod),
    }),
    ...Record.getSomes({
      decidedAt: Option.fromUndefinedOr(row.decidedAt),
      consumedAt: Option.fromUndefinedOr(row.consumedAt),
    }),
  };
};

const lookupSyncedPasskeyInDb = async (
  db: GenericDatabaseReader<TwoFactorAppModel>,
  input: { readonly organization: string; readonly accountId: string; readonly credentialId: string },
): Promise<Option.Option<RegisteredPasskey>> => {
  const maybeRow = Option.fromNullOr(
    await db
      .query("syncedPasskeys")
      .withIndex("by_organization_credential", (q) => q.eq("organization", input.organization).eq("credentialId", input.credentialId))
      .first(),
  );
  return Option.flatMap(maybeRow, (row) =>
    row.accountId === input.accountId ? Option.some({ credentialId: row.credentialId, publicKey: row.publicKey }) : Option.none(),
  );
};

/**
 * Organization 2FA functions exported from `convex/twoFactor.ts`:
 * - `listRules`: lists IaC-declared resource action 2FA rules.
 * - `listPending`, `getChallenge`: inspect pending 2FA challenges for human or agent resource actions.
 * - `approve` (action), `deny` (mutation): record a verified 2FA approval or denial on a pending challenge.
 * - `_prepareApprove`, `_expireChallenge`, `_commitApprove`: internal helpers backing `approve`.
 * - `_recordOrConsume`: internal mutation used by `connectors:on`, `connectors:call`, and `workflows:callResource` to
 *   consume a fresh approval or open a pending challenge (fail-closed).
 */
export const twoFactorFunctions = (input: TwoFactorFunctionsInput) => {
  const { organization, policy, teams, twoFactorModule, maybeWebAuthn, maybeLookupPasskeys, maybeVerifyProof, maybeFetchAssetLinks } = input;
  const rulesSummary = policy.rules.map(summarizeRule);
  const internalRefs = {
    prepareApprove: makeFunctionReference<"query", Infer<typeof prepareApproveArgs>, Infer<typeof prepareApproveReturns>>(`${twoFactorModule}:_prepareApprove`),
    expireChallenge: makeFunctionReference<"mutation", Infer<typeof expireChallengeArgs>, boolean>(`${twoFactorModule}:_expireChallenge`),
    commitApprove: makeFunctionReference<"mutation", Infer<typeof commitApproveArgs>, TwoFactorChallengeSummary>(`${twoFactorModule}:_commitApprove`),
  };

  const requirePerson = async (ctx: SessionSyncAuthCtx, sessionToken: string) => {
    const answer = await resolvePersonCaller(ctx, { organization, sessionToken });
    if (answer.status !== "allowed") {
      return refuse("TwoFactorAccessRefused", "Only a member of this organization may access 2FA challenges.");
    }
    return answer.caller;
  };

  const canApproveAgent = async (ctx: TeamAuthCtx, account: string): Promise<boolean> => {
    if (Option.isNone(teams.maybeTeams)) {
      return await authorizePersonCapability(ctx, {
        organization,
        person: { account },
        teams,
        capability: "workflows:manage",
        ownerOnlyFallback: true,
      });
    }
    const teamPolicy = teams.maybeTeams.value;
    const callerTeams = await resolvePersonTeams(ctx, {
      organization,
      person: { account },
      policy: teamPolicy,
      teamsModule: teams.teamsModule,
    });
    return (
      hasOrgCapability(teamPolicy, callerTeams, "*") ||
      hasOrgCapability(teamPolicy, callerTeams, "workflows:manage") ||
      hasOrgCapability(teamPolicy, callerTeams, "connectors:manage")
    );
  };

  const isOrgAdmin = async (ctx: TeamAuthCtx, account: string): Promise<boolean> =>
    await authorizePersonCapability(ctx, {
      organization,
      person: { account },
      teams,
      capability: "*",
      ownerOnlyFallback: true,
    });

  const canDecideChallenge = async (ctx: TeamAuthCtx, account: string, challenge: { readonly actor: "human" | "agent"; readonly requestedBy: string }) => {
    if (challenge.actor === "human") {
      if (challenge.requestedBy === `account:${account}`) return true;
      return await isOrgAdmin(ctx, account);
    }
    return await canApproveAgent(ctx, account);
  };

  return {
    /** Lists every declarative 2FA rule configured on this organization. */
    listRules: query({
      args: { sessionToken: v.string() },
      returns: v.array(twoFactorRuleSummaryValidator),
      handler: async (ctx, args) => {
        await requirePerson(ctx, args.sessionToken);
        return rulesSummary;
      },
    }),

    /** Lists unexpired pending 2FA challenges visible to the caller. */
    listPending: query({
      args: { sessionToken: v.string() },
      returns: v.array(twoFactorChallengeSummaryValidator),
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, args.sessionToken);
        const now = Date.now();
        const rows = await ctx.db
          .query("twoFactorChallenges")
          .withIndex("by_org_status_expires", (q) => q.eq("organization", organization).eq("status", "pending").gt("expiresAt", now))
          .order("desc")
          .take(MAX_PENDING_CHALLENGES);
        const approver = await canApproveAgent(ctx, caller.account);
        const admin = await isOrgAdmin(ctx, caller.account);
        const visible = rows.filter((row) => {
          if (row.actor === "agent") return approver;
          return admin || row.requestedBy === `account:${caller.account}`;
        });
        return await Promise.all(visible.map((row) => summarizeChallenge(row, caller.account, now)));
      },
    }),

    /** Reads one 2FA challenge by id if visible to the caller. */
    getChallenge: query({
      args: { challengeId: v.string(), sessionToken: v.string() },
      returns: v.union(v.object({ status: v.literal("found"), challenge: twoFactorChallengeSummaryValidator }), v.object({ status: v.literal("missing") })),
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, args.sessionToken);
        const maybeRow = Option.fromNullOr(
          await ctx.db
            .query("twoFactorChallenges")
            .withIndex("by_org_challenge", (q) => q.eq("organization", organization).eq("challengeId", args.challengeId))
            .first(),
        );
        if (Option.isNone(maybeRow)) return { status: "missing" as const };
        const allowed = await canDecideChallenge(ctx, caller.account, maybeRow.value);
        if (!allowed) return { status: "missing" as const };
        return { status: "found" as const, challenge: await summarizeChallenge(maybeRow.value, caller.account, Date.now()) };
      },
    }),

    /** Internal query validating caller authority, challenge state, and passkey lookup before `approve` verifies proof. */
    _prepareApprove: internalQuery({
      args: prepareApproveArgs,
      returns: prepareApproveReturns,
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, args.sessionToken);
        const maybeRow = Option.fromNullOr(
          await ctx.db
            .query("twoFactorChallenges")
            .withIndex("by_org_challenge", (q) => q.eq("organization", organization).eq("challengeId", args.challengeId))
            .first(),
        );
        if (Option.isNone(maybeRow)) {
          return refuse("TwoFactorChallengeNotFound", `2FA challenge ${JSON.stringify(args.challengeId)} was not found.`);
        }
        const row = maybeRow.value;
        const allowed = await canDecideChallenge(ctx, caller.account, row);
        if (!allowed) {
          return refuse("TwoFactorAccessRefused", "You do not have authority to approve this 2FA challenge.");
        }
        const now = Date.now();
        if (row.status !== "pending") {
          return refuse("TwoFactorChallengeNotPending", `2FA challenge ${JSON.stringify(row.challengeId)} is already ${row.status}.`);
        }
        if (row.expiresAt <= now) {
          return { status: "expired" as const, challengeId: row.challengeId };
        }
        const maybeChallengeNonce = Option.filter(Option.fromUndefinedOr(row.challengeNonce), (value) => value.trim().length > 0);
        const challengeNonce = Option.getOrElse(maybeChallengeNonce, () => "");
        const argsHash = Option.getOrElse(Option.fromUndefinedOr(row.argsHash), () => "");
        const webAuthnChallenge = Option.isSome(maybeChallengeNonce) ? await computeBoundChallengeForRow(row, maybeChallengeNonce.value, caller.account) : "";
        const maybeCredentialId = Option.fromUndefinedOr(args.credentialId);
        const maybeSyncedPasskey =
          Option.isNone(maybeLookupPasskeys) && Option.isSome(maybeCredentialId)
            ? await lookupSyncedPasskeyInDb(ctx.db, {
                organization,
                accountId: caller.account,
                credentialId: maybeCredentialId.value,
              })
            : Option.none();
        return {
          status: "ready" as const,
          account: caller.account,
          challengeId: row.challengeId,
          challengeNonce,
          argsHash,
          ...Record.getSomes({ submittedArgsHash: Option.fromUndefinedOr(row.submittedArgsHash) }),
          webAuthnChallenge,
          ...Record.getSomes({ syncedPasskey: maybeSyncedPasskey }),
        };
      },
    }),

    /** Internal mutation marking an expired pending challenge as `"expired"`. */
    _expireChallenge: internalMutation({
      args: expireChallengeArgs,
      returns: v.boolean(),
      handler: async (ctx, args) => {
        const maybeRow = Option.fromNullOr(
          await ctx.db
            .query("twoFactorChallenges")
            .withIndex("by_org_challenge", (q) => q.eq("organization", organization).eq("challengeId", args.challengeId))
            .first(),
        );
        if (Option.isNone(maybeRow)) return false;
        const row = maybeRow.value;
        if (row.status !== "pending" || row.expiresAt > Date.now()) return false;
        await ctx.db.patch(row._id, { status: "expired" });
        return true;
      },
    }),

    /**
     * Internal mutation atomically re-verifying all challenge invariants (existence, caller authority, pending status,
     * expiry, challengeNonce/argsHash/webAuthnChallenge immutability, and passkey registration) before committing
     * approval.
     */
    _commitApprove: internalMutation({
      args: commitApproveArgs,
      returns: twoFactorChallengeSummaryValidator,
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, args.sessionToken);
        const maybeRow = Option.fromNullOr(
          await ctx.db
            .query("twoFactorChallenges")
            .withIndex("by_org_challenge", (q) => q.eq("organization", organization).eq("challengeId", args.challengeId))
            .first(),
        );
        if (Option.isNone(maybeRow)) {
          return refuse("TwoFactorChallengeNotFound", `2FA challenge ${JSON.stringify(args.challengeId)} was not found.`);
        }
        const row = maybeRow.value;
        const allowed = await canDecideChallenge(ctx, caller.account, row);
        if (!allowed) {
          return refuse("TwoFactorAccessRefused", "You do not have authority to approve this 2FA challenge.");
        }
        const now = Date.now();
        if (row.status !== "pending") {
          return refuse("TwoFactorChallengeNotPending", `2FA challenge ${JSON.stringify(row.challengeId)} is already ${row.status}.`);
        }
        if (row.expiresAt <= now) {
          await ctx.db.patch(row._id, { status: "expired" });
          return refuse("TwoFactorChallengeExpired", `2FA challenge ${JSON.stringify(row.challengeId)} has expired.`);
        }
        const currentChallengeNonce = Option.getOrElse(
          Option.filter(Option.fromUndefinedOr(row.challengeNonce), (value) => value.trim().length > 0),
          () => "",
        );
        const currentArgsHash = Option.getOrElse(Option.fromUndefinedOr(row.argsHash), () => "");
        const maybeCurrentSubmittedArgsHash = Option.fromUndefinedOr(row.submittedArgsHash);
        const maybeExpectedSubmittedArgsHash = Option.fromUndefinedOr(args.expectedSubmittedArgsHash);
        const currentWebAuthnChallenge = currentChallengeNonce.length > 0 ? await computeBoundChallengeForRow(row, currentChallengeNonce, caller.account) : "";
        if (
          !constantTimeEqual(currentChallengeNonce, args.expectedChallengeNonce) ||
          !constantTimeEqual(currentArgsHash, args.expectedArgsHash) ||
          !submittedArgsHashesMatch(maybeCurrentSubmittedArgsHash, maybeExpectedSubmittedArgsHash) ||
          !constantTimeEqual(currentWebAuthnChallenge, args.expectedWebAuthnChallenge)
        ) {
          return refuse("TwoFactorVerificationFailed", "The 2FA challenge changed while verification was in progress.");
        }
        const maybeVerifiedCredentialId = Option.fromUndefinedOr(args.verificationCredentialId);
        if (Option.isNone(maybeVerifyProof) && Option.isNone(maybeLookupPasskeys) && Option.isSome(maybeVerifiedCredentialId)) {
          const maybeStillRegistered = await lookupSyncedPasskeyInDb(ctx.db, {
            organization,
            accountId: caller.account,
            credentialId: maybeVerifiedCredentialId.value,
          });
          if (Option.isNone(maybeStillRegistered)) {
            return refuse("TwoFactorVerificationFailed", "The supplied passkey credential is not registered to the approving account.");
          }
        }
        await ctx.db.patch(row._id, {
          status: "approved",
          decidedBy: caller.account,
          decidedAt: now,
          verificationMethod: args.verificationMethod,
          ...Record.getSomes({ verificationCredentialId: maybeVerifiedCredentialId }),
          verificationProof: args.verificationProof,
        });
        const approvedRow: TwoFactorChallengeRow = {
          ...row,
          status: "approved",
          decidedBy: caller.account,
          decidedAt: now,
          verificationMethod: args.verificationMethod,
          ...Record.getSomes({ verificationCredentialId: maybeVerifiedCredentialId }),
        };
        return await summarizeChallenge(approvedRow, caller.account, now);
      },
    }),

    /** Approves a pending 2FA challenge after verifying a fresh 2FA proof (passkey / WebAuthn / TOTP). */
    approve: action({
      args: {
        challengeId: v.string(),
        verification: twoFactorVerificationValidator,
        sessionToken: v.string(),
      },
      returns: twoFactorChallengeSummaryValidator,
      handler: async (ctx, args) => {
        const maybeProof = Option.filter(Option.fromUndefinedOr(args.verification.proof), (value) => value.trim().length > 0);
        const maybeRawAssertion = Option.fromUndefinedOr(args.verification.assertion);
        const maybeAssertionInput = Option.map(maybeRawAssertion, (raw) => ({
          id: raw.id,
          maybeRawId: Option.fromUndefinedOr(raw.rawId),
          type: raw.type,
          response: {
            clientDataJSON: raw.response.clientDataJSON,
            authenticatorData: raw.response.authenticatorData,
            signature: raw.response.signature,
            maybeUserHandle: Option.fromUndefinedOr(raw.response.userHandle),
          },
        }));
        const maybeAssertion = decodeWebAuthnAssertion({ maybeProof, maybeAssertion: maybeAssertionInput });
        const maybeCredentialId = Option.map(maybeAssertion, (assertion) => assertion.id);

        const prepared = await ctx.runQuery(internalRefs.prepareApprove, {
          challengeId: args.challengeId,
          sessionToken: args.sessionToken,
          ...Record.getSomes({ credentialId: maybeCredentialId }),
        });
        if (prepared.status === "expired") {
          await ctx.runMutation(internalRefs.expireChallenge, { challengeId: prepared.challengeId });
          return refuse("TwoFactorChallengeExpired", `2FA challenge ${JSON.stringify(prepared.challengeId)} has expired.`);
        }

        if (Option.isNone(maybeProof) && Option.isNone(maybeRawAssertion)) {
          return refuse("TwoFactorVerificationRequired", "A 2FA verification assertion or non-empty proof is required to approve a challenge.");
        }

        let maybeVerifiedCredentialId: Option.Option<string>;
        if (Option.isSome(maybeVerifyProof)) {
          const verified = await maybeVerifyProof.value({
            organization,
            account: prepared.account,
            challengeId: prepared.challengeId,
            challengeNonce: prepared.challengeNonce,
            webAuthnChallenge: prepared.webAuthnChallenge,
            argsHash: prepared.argsHash,
            maybeSubmittedArgsHash: Option.fromUndefinedOr(prepared.submittedArgsHash),
            verification: args.verification,
          });
          if (!verified) {
            return refuse("TwoFactorVerificationFailed", "The supplied 2FA verification proof did not verify.");
          }
          maybeVerifiedCredentialId = Option.map(maybeRawAssertion, (assertion) => assertion.id);
        } else {
          if (args.verification.method !== "passkey" && args.verification.method !== "webauthn") {
            return refuse(
              "TwoFactorVerificationFailed",
              "Only cryptographic passkey/WebAuthn assertions are supported by default; configure maybeVerifyProof for TOTP.",
            );
          }
          if (prepared.challengeNonce.length === 0) {
            return refuse("TwoFactorVerificationFailed", "This 2FA challenge has no cryptographic challenge nonce and cannot be approved.");
          }
          if (Option.isNone(maybeAssertion)) {
            return refuse("TwoFactorVerificationFailed", "A valid WebAuthn assertion payload is required for passkey/WebAuthn 2FA approval.");
          }
          const assertion = maybeAssertion.value;
          const maybePasskey = Option.isSome(maybeLookupPasskeys)
            ? await maybeLookupPasskeys.value({
                organization,
                account: prepared.account,
                credentialId: assertion.id,
              })
            : Option.fromUndefinedOr(prepared.syncedPasskey);
          if (Option.isNone(maybePasskey)) {
            return refuse("TwoFactorVerificationFailed", "The supplied passkey credential is not registered to the approving account.");
          }
          const webAuthnConfig = Option.getOrElse(maybeWebAuthn, resolveDefaultWebAuthnConfig);
          const allowedOriginsOutcome = await resolveAllowedOriginsForAssertion({
            expectedOrigins: webAuthnConfig.expectedOrigins,
            assertion,
            maybeFetch: maybeFetchAssetLinks,
          });
          if (!allowedOriginsOutcome.ok) {
            return refuse("TwoFactorVerificationFailed", allowedOriginsOutcome.reason);
          }
          const outcome = await verifyWebAuthnAssertion({
            assertion,
            credential: maybePasskey.value,
            expectedChallenge: prepared.webAuthnChallenge,
            expectedRpId: webAuthnConfig.rpId,
            expectedOrigins: allowedOriginsOutcome.origins,
            requireUserVerification: webAuthnConfig.requireUserVerification,
          });
          if (!outcome.verified) {
            return refuse("TwoFactorVerificationFailed", outcome.reason);
          }
          maybeVerifiedCredentialId = Option.some(outcome.credentialId);
        }

        const storedProof = Option.getOrElse(maybeProof, () =>
          Option.match(maybeRawAssertion, {
            onNone: () => "",
            onSome: (assertion) => JSON.stringify(assertion),
          }),
        );
        return await ctx.runMutation(internalRefs.commitApprove, {
          challengeId: prepared.challengeId,
          sessionToken: args.sessionToken,
          expectedChallengeNonce: prepared.challengeNonce,
          expectedArgsHash: prepared.argsHash,
          ...Record.getSomes({ expectedSubmittedArgsHash: Option.fromUndefinedOr(prepared.submittedArgsHash) }),
          expectedWebAuthnChallenge: prepared.webAuthnChallenge,
          verificationMethod: args.verification.method,
          ...Record.getSomes({ verificationCredentialId: maybeVerifiedCredentialId }),
          verificationProof: storedProof,
        });
      },
    }),

    /** Denies a pending 2FA challenge so the action cannot proceed under that challenge. */
    deny: mutation({
      args: {
        challengeId: v.string(),
        sessionToken: v.string(),
      },
      returns: twoFactorChallengeSummaryValidator,
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, args.sessionToken);
        const maybeRow = Option.fromNullOr(
          await ctx.db
            .query("twoFactorChallenges")
            .withIndex("by_org_challenge", (q) => q.eq("organization", organization).eq("challengeId", args.challengeId))
            .first(),
        );
        if (Option.isNone(maybeRow)) {
          return refuse("TwoFactorChallengeNotFound", `2FA challenge ${JSON.stringify(args.challengeId)} was not found.`);
        }
        const row = maybeRow.value;
        const allowed = await canDecideChallenge(ctx, caller.account, row);
        if (!allowed) {
          return refuse("TwoFactorAccessRefused", "You do not have authority to deny this 2FA challenge.");
        }
        const now = Date.now();
        if (row.status !== "pending") {
          return refuse("TwoFactorChallengeNotPending", `2FA challenge ${JSON.stringify(row.challengeId)} is already ${row.status}.`);
        }
        if (row.expiresAt <= now) {
          await ctx.db.patch(row._id, { status: "expired" });
          return refuse("TwoFactorChallengeExpired", `2FA challenge ${JSON.stringify(row.challengeId)} has expired.`);
        }
        await ctx.db.patch(row._id, {
          status: "denied",
          decidedBy: caller.account,
          decidedAt: now,
        });
        const deniedRow: TwoFactorChallengeRow = {
          ...row,
          status: "denied",
          decidedBy: caller.account,
          decidedAt: now,
        };
        return await summarizeChallenge(deniedRow, caller.account, now);
      },
    }),

    /**
     * Internal mutation invoked by `connectors:on`, `connectors:call`, and `workflows:callResource` when a resource
     * action matches a declarative 2FA rule: atomically consumes a matching fresh approval, or creates/reuses a
     * pending challenge so the action fails closed.
     */
    _recordOrConsume: internalMutation({
      args: {
        actor: twoFactorActorValidator,
        requestedBy: v.string(),
        provider: v.string(),
        resourceType: v.string(),
        module: v.string(),
        connectorMount: v.string(),
        connectionId: v.optional(v.string()),
        instance: v.string(),
        permission: v.string(),
        functionName: v.string(),
        argsHash: v.string(),
        submittedArgsHash: v.optional(v.string()),
        changeSummary: v.string(),
        actionLabel: v.string(),
        resourceTypeLabel: v.string(),
        targetLabel: v.string(),
        deviceId: v.optional(v.string()),
        deviceName: v.optional(v.string()),
        workflow: v.optional(v.string()),
        step: v.optional(v.string()),
        run: v.optional(v.string()),
        description: v.optional(v.string()),
        approvalId: v.optional(v.string()),
        challengeNonce: v.optional(v.string()),
        ttlMs: v.number(),
        denialCooldownMs: v.optional(v.number()),
      },
      returns: v.union(
        v.object({ status: v.literal("approved"), challengeId: v.string() }),
        v.object({
          status: v.literal("pending"),
          challengeId: v.string(),
          challengeNonce: v.string(),
          webAuthnChallenge: v.optional(v.string()),
          expiresAt: v.number(),
        }),
        v.object({ status: v.literal("denied"), challengeId: v.string() }),
        v.object({ status: v.literal("invalid_approval"), reason: v.string() }),
      ),
      handler: async (ctx, args) => {
        const now = Date.now();
        const maybeSubmittedArgsHash = Option.fromUndefinedOr(args.submittedArgsHash);
        const maybeConnectionId = Option.fromUndefinedOr(args.connectionId);
        const maybeDeviceId = Option.fromUndefinedOr(args.deviceId);
        const maybeTrimmedDeviceName = Option.map(Option.fromUndefinedOr(args.deviceName), (s) => s.trim());
        const maybeDeviceName = Option.filter(maybeTrimmedDeviceName, (s) => s.length > 0);
        const maybeWorkflow = Option.fromUndefinedOr(args.workflow);
        const maybeStep = Option.fromUndefinedOr(args.step);
        const maybeRun = Option.fromUndefinedOr(args.run);
        const maybeDescription = Option.fromUndefinedOr(args.description);
        const maybeApprovalId = Option.fromUndefinedOr(args.approvalId);
        const freshNonce = Option.getOrElse(
          Option.filter(Option.fromUndefinedOr(args.challengeNonce), (value) => value.trim().length > 0),
          generateWebAuthnChallengeNonce,
        );
        const ensurePendingNonce = async (row: TwoFactorModel["twoFactorChallenges"]["document"]): Promise<string> => {
          const maybeExisting = Option.filter(Option.fromUndefinedOr(row.challengeNonce), (value) => value.trim().length > 0);
          if (Option.isSome(maybeExisting)) return maybeExisting.value;
          await ctx.db.patch(row._id, { challengeNonce: freshNonce });
          return freshNonce;
        };
        const computeSelfWebAuthnChallenge = async (pending: {
          readonly challengeId: string;
          readonly challengeNonce: string;
          readonly maybeConnectionId: Option.Option<string>;
          readonly maybeStep: Option.Option<string>;
          readonly argsHash: string;
          readonly maybeSubmittedArgsHash: Option.Option<string>;
          readonly expiresAt: number;
        }): Promise<Option.Option<string>> => {
          if (args.actor !== "human" || !args.requestedBy.startsWith("account:")) return Option.none();
          const approverAccountId = args.requestedBy.slice("account:".length);
          if (approverAccountId.length === 0) return Option.none();
          const challenge = await computeBoundWebAuthnChallenge({
            organization,
            challengeId: pending.challengeId,
            challengeNonce: pending.challengeNonce,
            actor: args.actor,
            requestedBy: args.requestedBy,
            approverAccountId,
            provider: args.provider,
            resourceType: args.resourceType,
            connectorMount: args.connectorMount,
            maybeConnectionId: pending.maybeConnectionId,
            instance: args.instance,
            permission: args.permission,
            functionName: args.functionName,
            maybeStep: pending.maybeStep,
            argsHash: pending.argsHash,
            maybeSubmittedArgsHash: pending.maybeSubmittedArgsHash,
            expiresAt: pending.expiresAt,
          });
          return Option.some(challenge);
        };
        const fingerprint = twoFactorFingerprint({
          actor: args.actor,
          requestedBy: args.requestedBy,
          provider: args.provider,
          resourceType: args.resourceType,
          module: args.module,
          connectorMount: args.connectorMount,
          maybeConnectionId,
          instance: args.instance,
          permission: args.permission,
          functionName: args.functionName,
          maybeWorkflow,
          maybeStep,
          maybeRun,
          argsHash: args.argsHash,
          maybeSubmittedArgsHash,
        });

        if (Option.isSome(maybeApprovalId)) {
          const maybeExplicit = Option.fromNullOr(
            await ctx.db
              .query("twoFactorChallenges")
              .withIndex("by_org_challenge", (q) => q.eq("organization", organization).eq("challengeId", maybeApprovalId.value))
              .first(),
          );
          if (Option.isNone(maybeExplicit)) {
            return { status: "invalid_approval" as const, reason: `2FA approval ${maybeApprovalId.value} was not found.` };
          }
          const explicit = maybeExplicit.value;
          if (
            explicit.fingerprint !== fingerprint ||
            !connectionIdsMatch(Option.fromUndefinedOr(explicit.connectionId), maybeConnectionId) ||
            !submittedArgsHashesMatch(Option.fromUndefinedOr(explicit.submittedArgsHash), maybeSubmittedArgsHash)
          ) {
            return { status: "invalid_approval" as const, reason: `2FA approval ${explicit.challengeId} does not match this resource action.` };
          }
          if (explicit.status === "denied") {
            return { status: "denied" as const, challengeId: explicit.challengeId };
          }
          if (explicit.status === "consumed") {
            return { status: "invalid_approval" as const, reason: `2FA approval ${explicit.challengeId} has already been used.` };
          }
          if (explicit.status === "expired") {
            return { status: "invalid_approval" as const, reason: `2FA approval ${explicit.challengeId} has expired.` };
          }
          if (explicit.expiresAt <= now) {
            await ctx.db.patch(explicit._id, { status: "expired" });
            return { status: "invalid_approval" as const, reason: `2FA approval ${explicit.challengeId} has expired.` };
          }
          if (explicit.status === "pending") {
            const challengeNonce = await ensurePendingNonce(explicit);
            const maybeWebAuthnChallenge = await computeSelfWebAuthnChallenge({
              challengeId: explicit.challengeId,
              challengeNonce,
              maybeConnectionId: Option.fromUndefinedOr(explicit.connectionId),
              maybeStep: Option.fromUndefinedOr(explicit.step),
              argsHash: Option.getOrElse(Option.fromUndefinedOr(explicit.argsHash), () => args.argsHash),
              maybeSubmittedArgsHash: Option.fromUndefinedOr(explicit.submittedArgsHash),
              expiresAt: explicit.expiresAt,
            });
            return {
              status: "pending" as const,
              challengeId: explicit.challengeId,
              challengeNonce,
              ...Record.getSomes({ webAuthnChallenge: maybeWebAuthnChallenge }),
              expiresAt: explicit.expiresAt,
            };
          }
          await ctx.db.patch(explicit._id, { status: "consumed", consumedAt: now });
          return { status: "approved" as const, challengeId: explicit.challengeId };
        }

        const approvedRows = await ctx.db
          .query("twoFactorChallenges")
          .withIndex("by_org_fingerprint_status", (q) => q.eq("organization", organization).eq("fingerprint", fingerprint).eq("status", "approved"))
          .order("desc")
          .take(MAX_FINGERPRINT_MATCHES);
        for (const row of approvedRows) {
          if (row.expiresAt <= now) {
            await ctx.db.patch(row._id, { status: "expired" });
          }
        }
        const maybeApproved = Array.findFirst(
          approvedRows,
          (row) =>
            row.expiresAt > now &&
            connectionIdsMatch(Option.fromUndefinedOr(row.connectionId), maybeConnectionId) &&
            submittedArgsHashesMatch(Option.fromUndefinedOr(row.submittedArgsHash), maybeSubmittedArgsHash),
        );
        if (Option.isSome(maybeApproved)) {
          await ctx.db.patch(maybeApproved.value._id, { status: "consumed", consumedAt: now });
          return { status: "approved" as const, challengeId: maybeApproved.value.challengeId };
        }

        const pendingRows = await ctx.db
          .query("twoFactorChallenges")
          .withIndex("by_org_fingerprint_status", (q) => q.eq("organization", organization).eq("fingerprint", fingerprint).eq("status", "pending"))
          .order("desc")
          .take(MAX_FINGERPRINT_MATCHES);
        for (const row of pendingRows) {
          if (row.expiresAt <= now) {
            await ctx.db.patch(row._id, { status: "expired" });
          }
        }
        const maybePending = Array.findFirst(
          pendingRows,
          (row) =>
            row.expiresAt > now &&
            connectionIdsMatch(Option.fromUndefinedOr(row.connectionId), maybeConnectionId) &&
            submittedArgsHashesMatch(Option.fromUndefinedOr(row.submittedArgsHash), maybeSubmittedArgsHash),
        );
        if (Option.isSome(maybePending)) {
          const pending = maybePending.value;
          const challengeNonce = await ensurePendingNonce(pending);
          const maybeWebAuthnChallenge = await computeSelfWebAuthnChallenge({
            challengeId: pending.challengeId,
            challengeNonce,
            maybeConnectionId: Option.fromUndefinedOr(pending.connectionId),
            maybeStep: Option.fromUndefinedOr(pending.step),
            argsHash: Option.getOrElse(Option.fromUndefinedOr(pending.argsHash), () => args.argsHash),
            maybeSubmittedArgsHash: Option.fromUndefinedOr(pending.submittedArgsHash),
            expiresAt: pending.expiresAt,
          });
          return {
            status: "pending" as const,
            challengeId: pending.challengeId,
            challengeNonce,
            ...Record.getSomes({ webAuthnChallenge: maybeWebAuthnChallenge }),
            expiresAt: pending.expiresAt,
          };
        }

        const rawDenialCooldownMs = Option.getOrElse(Option.fromUndefinedOr(args.denialCooldownMs), () => DEFAULT_TWO_FACTOR_DENIAL_COOLDOWN_MS);
        const denialCooldownMs = Math.max(0, rawDenialCooldownMs);
        const deniedRows = await ctx.db
          .query("twoFactorChallenges")
          .withIndex("by_org_fingerprint_status", (q) => q.eq("organization", organization).eq("fingerprint", fingerprint).eq("status", "denied"))
          .order("desc")
          .take(MAX_FINGERPRINT_MATCHES);
        const maybeRecentDenied = Array.findFirst(deniedRows, (row) => {
          if (!connectionIdsMatch(Option.fromUndefinedOr(row.connectionId), maybeConnectionId)) return false;
          if (!submittedArgsHashesMatch(Option.fromUndefinedOr(row.submittedArgsHash), maybeSubmittedArgsHash)) return false;
          const decidedAt = Option.getOrElse(Option.fromUndefinedOr(row.decidedAt), () => row.createdAt);
          return decidedAt + denialCooldownMs > now || row.expiresAt > now;
        });
        if (Option.isSome(maybeRecentDenied)) {
          return { status: "denied" as const, challengeId: maybeRecentDenied.value.challengeId };
        }

        const challengeId = `tfa_${crypto.randomUUID()}`;
        const expiresAt = now + Math.max(1, args.ttlMs);
        await ctx.db.insert("twoFactorChallenges", {
          organization,
          challengeId,
          challengeNonce: freshNonce,
          fingerprint,
          argsHash: args.argsHash,
          actor: args.actor,
          requestedBy: args.requestedBy,
          provider: args.provider,
          resourceType: args.resourceType,
          module: args.module,
          connectorMount: args.connectorMount,
          instance: args.instance,
          permission: args.permission,
          functionName: args.functionName,
          changeSummary: args.changeSummary,
          actionLabel: args.actionLabel,
          resourceTypeLabel: args.resourceTypeLabel,
          targetLabel: args.targetLabel,
          ...Record.getSomes({
            submittedArgsHash: maybeSubmittedArgsHash,
            connectionId: maybeConnectionId,
            deviceId: maybeDeviceId,
            deviceName: maybeDeviceName,
            workflow: maybeWorkflow,
            step: maybeStep,
            run: maybeRun,
            description: maybeDescription,
          }),
          status: "pending",
          createdAt: now,
          expiresAt,
        });
        const maybeWebAuthnChallenge = await computeSelfWebAuthnChallenge({
          challengeId,
          challengeNonce: freshNonce,
          maybeConnectionId,
          maybeStep,
          argsHash: args.argsHash,
          maybeSubmittedArgsHash,
          expiresAt,
        });
        return {
          status: "pending" as const,
          challengeId,
          challengeNonce: freshNonce,
          ...Record.getSomes({ webAuthnChallenge: maybeWebAuthnChallenge }),
          expiresAt,
        };
      },
    }),
  };
};
