import { internalMutationGeneric, mutationGeneric, queryGeneric, type MutationBuilder, type QueryBuilder } from "convex/server";
import { ConvexError, v } from "convex/values";
import { Array, Option, Record } from "effect";
import type { ResourceTwoFactorRule, TwoFactorPolicy } from "../../src/shared/organization-declaration";
import { resolvePersonCaller } from "../callers";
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
import { twoFactorFingerprint } from "./policy";
import {
  twoFactorActorValidator,
  twoFactorChallengeSummaryValidator,
  twoFactorRuleSummaryValidator,
  twoFactorVerificationValidator,
  type TwoFactorChallengeSummary,
  type TwoFactorModel,
  type TwoFactorRuleSummary,
  type TwoFactorVerification,
} from "./tables";

type TwoFactorAppModel = TwoFactorModel & TeamModel & SessionSyncModel;

const query: QueryBuilder<TwoFactorAppModel, "public"> = queryGeneric;
const mutation: MutationBuilder<TwoFactorAppModel, "public"> = mutationGeneric;
const internalMutation: MutationBuilder<TwoFactorAppModel, "internal"> = internalMutationGeneric;

const MAX_PENDING_CHALLENGES = 200;
const MAX_FINGERPRINT_MATCHES = 16;

export type VerifyTwoFactorProof = (input: {
  readonly organization: string;
  readonly account: string;
  readonly challengeId: string;
  readonly verification: TwoFactorVerification;
}) => boolean;

export interface TwoFactorFunctionsInput {
  readonly organization: string;
  readonly policy: TwoFactorPolicy;
  readonly teams: TeamAuthSettings;
  /** Optional custom proof verifier (e.g. WebAuthn/TOTP assertion verification); defaults to requiring non-empty proof. */
  readonly maybeVerifyProof: Option.Option<VerifyTwoFactorProof>;
}

export const TWO_FACTOR_FUNCTIONS_DEFAULTS: Pick<TwoFactorFunctionsInput, "teams" | "maybeVerifyProof"> = {
  teams: TEAM_AUTH_DEFAULTS,
  maybeVerifyProof: Option.none(),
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

const summarizeChallenge = (row: TwoFactorModel["twoFactorChallenges"]["document"]): TwoFactorChallengeSummary => ({
  challengeId: row.challengeId,
  actor: row.actor,
  requestedBy: row.requestedBy,
  provider: row.provider,
  resourceType: row.resourceType,
  module: row.module,
  connectorMount: row.connectorMount,
  instance: row.instance,
  permission: row.permission,
  functionName: row.functionName,
  ...Record.getSomes({
    workflow: Option.fromUndefinedOr(row.workflow),
    step: Option.fromUndefinedOr(row.step),
    run: Option.fromUndefinedOr(row.run),
    description: Option.fromUndefinedOr(row.description),
  }),
  status: row.status,
  createdAt: row.createdAt,
  expiresAt: row.expiresAt,
  ...Record.getSomes({
    decidedBy: Option.fromUndefinedOr(row.decidedBy),
    verificationMethod: Option.fromUndefinedOr(row.verificationMethod),
  }),
  ...Record.getSomes({
    decidedAt: Option.fromUndefinedOr(row.decidedAt),
    consumedAt: Option.fromUndefinedOr(row.consumedAt),
  }),
});

/**
 * Organization 2FA functions exported from `convex/twoFactor.ts`:
 * - `listRules`: lists IaC-declared resource action 2FA rules.
 * - `listPending`, `getChallenge`: inspect pending 2FA challenges for human or agent resource actions.
 * - `approve`, `deny`: record a verified 2FA approval or denial on a pending challenge.
 * - `_recordOrConsume`: internal mutation used by `connectors:on`, `connectors:call`, and `workflows:callResource` to
 *   consume a fresh approval or open a pending challenge (fail-closed).
 */
export const twoFactorFunctions = (input: TwoFactorFunctionsInput) => {
  const { organization, policy, teams, maybeVerifyProof } = input;
  const rulesSummary = policy.rules.map(summarizeRule);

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
          .withIndex("by_org_status", (q) => q.eq("organization", organization).eq("status", "pending"))
          .take(MAX_PENDING_CHALLENGES);
        const approver = await canApproveAgent(ctx, caller.account);
        const admin = await isOrgAdmin(ctx, caller.account);
        const visible = rows.filter((row) => {
          if (row.expiresAt <= now) return false;
          if (row.actor === "agent") return approver;
          return admin || row.requestedBy === `account:${caller.account}`;
        });
        return visible.map(summarizeChallenge);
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
        return { status: "found" as const, challenge: summarizeChallenge(maybeRow.value) };
      },
    }),

    /** Approves a pending 2FA challenge after verifying a fresh 2FA proof (passkey / WebAuthn / TOTP). */
    approve: mutation({
      args: {
        challengeId: v.string(),
        verification: twoFactorVerificationValidator,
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
          return refuse("TwoFactorAccessRefused", "You do not have authority to approve this 2FA challenge.");
        }
        const now = Date.now();
        if (row.status !== "pending") {
          return refuse("TwoFactorChallengeNotPending", `2FA challenge ${JSON.stringify(row.challengeId)} is already ${row.status}.`);
        }
        if (row.expiresAt <= now) {
          return refuse("TwoFactorChallengeExpired", `2FA challenge ${JSON.stringify(row.challengeId)} has expired.`);
        }
        if (args.verification.proof.trim().length === 0) {
          return refuse("TwoFactorVerificationRequired", "A non-empty 2FA verification proof is required to approve a challenge.");
        }
        if (
          Option.isSome(maybeVerifyProof) &&
          !maybeVerifyProof.value({
            organization,
            account: caller.account,
            challengeId: row.challengeId,
            verification: args.verification,
          })
        ) {
          return refuse("TwoFactorVerificationFailed", "The supplied 2FA verification proof did not verify.");
        }
        await ctx.db.patch(row._id, {
          status: "approved",
          decidedBy: caller.account,
          decidedAt: now,
          verificationMethod: args.verification.method,
          verificationProof: args.verification.proof,
        });
        return summarizeChallenge({
          ...row,
          status: "approved",
          decidedBy: caller.account,
          decidedAt: now,
          verificationMethod: args.verification.method,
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
        if (row.status !== "pending") {
          return refuse("TwoFactorChallengeNotPending", `2FA challenge ${JSON.stringify(row.challengeId)} is already ${row.status}.`);
        }
        const now = Date.now();
        await ctx.db.patch(row._id, {
          status: "denied",
          decidedBy: caller.account,
          decidedAt: now,
        });
        return summarizeChallenge({
          ...row,
          status: "denied",
          decidedBy: caller.account,
          decidedAt: now,
        });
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
        instance: v.string(),
        permission: v.string(),
        functionName: v.string(),
        workflow: v.optional(v.string()),
        step: v.optional(v.string()),
        run: v.optional(v.string()),
        description: v.optional(v.string()),
        approvalId: v.optional(v.string()),
        ttlMs: v.number(),
      },
      returns: v.union(
        v.object({ status: v.literal("approved"), challengeId: v.string() }),
        v.object({ status: v.literal("pending"), challengeId: v.string(), expiresAt: v.number() }),
        v.object({ status: v.literal("denied"), challengeId: v.string() }),
        v.object({ status: v.literal("invalid_approval"), reason: v.string() }),
      ),
      handler: async (ctx, args) => {
        const now = Date.now();
        const maybeWorkflow = Option.fromUndefinedOr(args.workflow);
        const maybeStep = Option.fromUndefinedOr(args.step);
        const maybeRun = Option.fromUndefinedOr(args.run);
        const maybeDescription = Option.fromUndefinedOr(args.description);
        const maybeApprovalId = Option.fromUndefinedOr(args.approvalId);
        const fingerprint = twoFactorFingerprint({
          actor: args.actor,
          requestedBy: args.requestedBy,
          provider: args.provider,
          resourceType: args.resourceType,
          module: args.module,
          connectorMount: args.connectorMount,
          instance: args.instance,
          permission: args.permission,
          functionName: args.functionName,
          maybeWorkflow,
          maybeRun,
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
          if (explicit.fingerprint !== fingerprint) {
            return { status: "invalid_approval" as const, reason: `2FA approval ${explicit.challengeId} does not match this resource action.` };
          }
          if (explicit.status === "denied") {
            return { status: "denied" as const, challengeId: explicit.challengeId };
          }
          if (explicit.status === "consumed") {
            return { status: "invalid_approval" as const, reason: `2FA approval ${explicit.challengeId} has already been used.` };
          }
          if (explicit.expiresAt <= now) {
            return { status: "invalid_approval" as const, reason: `2FA approval ${explicit.challengeId} has expired.` };
          }
          if (explicit.status === "pending") {
            return { status: "pending" as const, challengeId: explicit.challengeId, expiresAt: explicit.expiresAt };
          }
          await ctx.db.patch(explicit._id, { status: "consumed", consumedAt: now });
          return { status: "approved" as const, challengeId: explicit.challengeId };
        }

        const approvedRows = await ctx.db
          .query("twoFactorChallenges")
          .withIndex("by_org_fingerprint_status", (q) => q.eq("organization", organization).eq("fingerprint", fingerprint).eq("status", "approved"))
          .take(MAX_FINGERPRINT_MATCHES);
        const maybeApproved = Array.findFirst(approvedRows, (row) => row.expiresAt > now);
        if (Option.isSome(maybeApproved)) {
          await ctx.db.patch(maybeApproved.value._id, { status: "consumed", consumedAt: now });
          return { status: "approved" as const, challengeId: maybeApproved.value.challengeId };
        }

        const pendingRows = await ctx.db
          .query("twoFactorChallenges")
          .withIndex("by_org_fingerprint_status", (q) => q.eq("organization", organization).eq("fingerprint", fingerprint).eq("status", "pending"))
          .take(MAX_FINGERPRINT_MATCHES);
        const maybePending = Array.findFirst(pendingRows, (row) => row.expiresAt > now);
        if (Option.isSome(maybePending)) {
          return { status: "pending" as const, challengeId: maybePending.value.challengeId, expiresAt: maybePending.value.expiresAt };
        }

        const challengeId = `tfa_${crypto.randomUUID()}`;
        const expiresAt = now + Math.max(1, args.ttlMs);
        await ctx.db.insert("twoFactorChallenges", {
          organization,
          challengeId,
          fingerprint,
          actor: args.actor,
          requestedBy: args.requestedBy,
          provider: args.provider,
          resourceType: args.resourceType,
          module: args.module,
          connectorMount: args.connectorMount,
          instance: args.instance,
          permission: args.permission,
          functionName: args.functionName,
          ...Record.getSomes({
            workflow: maybeWorkflow,
            step: maybeStep,
            run: maybeRun,
            description: maybeDescription,
          }),
          status: "pending",
          createdAt: now,
          expiresAt,
        });
        return { status: "pending" as const, challengeId, expiresAt };
      },
    }),
  };
};
