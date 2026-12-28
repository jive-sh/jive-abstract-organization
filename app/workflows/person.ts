import type { AuthorizeWorkflowAccount, AuthorizeWorkflowPerson } from "@jive-sh/workflow-platform";
import { Option, Predicate } from "effect";
import { callerOf } from "../callers";
import { TEAM_AUTH_DEFAULTS, authorizePersonCapability, type OrgCapability, type TeamAuthCtx, type TeamAuthSettings } from "../teams/index";

const isTeamAuthCtx = (ctx: object): ctx is TeamAuthCtx =>
  (Predicate.hasProperty(ctx, "db") && Predicate.isObject(ctx.db) && Predicate.hasProperty(ctx.db, "query") && Predicate.isFunction(ctx.db.query)) ||
  (Predicate.hasProperty(ctx, "runQuery") && Predicate.isFunction(ctx.runQuery));

const personCallerOf = async (ctx: Parameters<AuthorizeWorkflowPerson>[0], organization: string) =>
  callerOf(Option.fromNullOr(await ctx.auth.getUserIdentity()), {
    organization,
    maybeGithubOwnerId: Option.none(),
    now: Date.now(),
    pipelineIdentities: [],
  });

const checkTeamCapability = async (
  ctx: object,
  input: {
    readonly organization: string;
    readonly person: {
      readonly account: string;
      readonly role: "owner" | "member";
    };
    readonly teams: TeamAuthSettings;
    readonly capability: OrgCapability;
    readonly ownerOnlyFallback: boolean;
  },
): Promise<boolean> => {
  if (Option.isNone(input.teams.maybeTeams)) {
    return !input.ownerOnlyFallback || input.person.role === "owner";
  }
  if (!isTeamAuthCtx(ctx)) return false;
  return await authorizePersonCapability(ctx, input);
};

/**
 * Authorizes a person calling workflow, workflow-view, or proposal functions for `organization`, enforcing IaC team
 * permissions when `teams` is supplied (falling back to owner/member checks otherwise).
 */
export const authorizeWorkflowPerson =
  (organization: string, teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS): AuthorizeWorkflowPerson =>
  async (ctx, { ownerOnly }) => {
    const reason = ownerOnly ? "Only an owner of this organization may change its workflows." : "Only a member of this organization may read its workflows.";
    const answer = await personCallerOf(ctx, organization);
    if (answer.status !== "allowed" || answer.caller.kind !== "person") return { status: "refused", reason };
    const allowed = await checkTeamCapability(ctx, {
      organization,
      person: answer.caller,
      teams,
      capability: ownerOnly ? "workflows:manage" : "workflows:read",
      ownerOnlyFallback: ownerOnly,
    });
    return allowed ? { status: "allowed" } : { status: "refused", reason };
  };

/**
 * Authorizes a person calling workflow comment functions for `organization`, enforcing IaC team permissions when
 * `teams` is supplied (falling back to any organization member otherwise).
 */
export const authorizeWorkflowCommentAccount =
  (organization: string, teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS): AuthorizeWorkflowAccount =>
  async (ctx) => {
    const answer = await personCallerOf(ctx, organization);
    if (answer.status !== "allowed" || answer.caller.kind !== "person") {
      return {
        status: "refused",
        reason: "Only a member of this organization may read or write its workflow comments.",
      };
    }
    const allowed = await checkTeamCapability(ctx, {
      organization,
      person: answer.caller,
      teams,
      capability: "workflows:comment",
      ownerOnlyFallback: false,
    });
    return allowed
      ? { status: "allowed", account: answer.caller.account }
      : {
          status: "refused",
          reason: "Only an authorized member of this organization may read or write its workflow comments.",
        };
  };
