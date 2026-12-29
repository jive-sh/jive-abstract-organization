import { makeFunctionReference, type GenericActionCtx, type GenericDatabaseReader, type GenericDataModel } from "convex/server";
import { Option, Record, Schema } from "effect";
import type { TeamPolicy } from "./declaration";
import { ADMIN_TEAM, type OrgCapability } from "./permissions";
import { teamHolder, type TeamModel } from "./tables";

/** Default Convex module name exporting `teamFunctions` (`src/convex/teams.ts`). */
export const DEFAULT_TEAMS_MODULE = "teams";

const MAX_TEAMS_PER_ACCOUNT = 100;

export interface TeamAuthSettings {
  readonly maybeTeams: Option.Option<TeamPolicy>;
  readonly teamsModule: string;
}

export const TEAM_AUTH_DEFAULTS: TeamAuthSettings = {
  maybeTeams: Option.none(),
  teamsModule: DEFAULT_TEAMS_MODULE,
};

/** Constructs `TeamAuthSettings` enabling IaC team authorization for `policy`. */
export const teamAuth = (policy: TeamPolicy, teamsModule: string = DEFAULT_TEAMS_MODULE): TeamAuthSettings => ({
  maybeTeams: Option.some(policy),
  teamsModule,
});

export interface TeamDbReader {
  readonly db: Pick<GenericDatabaseReader<TeamModel>, "query">;
}

export interface TeamActionReader {
  readonly runQuery: GenericActionCtx<GenericDataModel>["runQuery"];
}

export type TeamAuthCtx = TeamDbReader | TeamActionReader;

/**
 * Authenticated person identity.
 *
 * Synced sessions (`syncedSessions`) carry strictly `account` with zero central `role`. Legacy ES256 person JWTs
 * (Phase 1 fallback when `sessionToken` is omitted) may still carry `role` for bootstrap compatibility.
 */
export interface PersonIdentity {
  readonly account: string;
  readonly maybeRole: Option.Option<"owner" | "member">;
}

export interface AccountTeamsLookup {
  readonly teams: ReadonlyArray<string>;
  readonly hasAdmins: boolean;
}

const AccountTeamsLookupSchema = Schema.Struct({
  teams: Schema.Array(Schema.String),
  hasAdmins: Schema.Boolean,
});

const GrantRefusal = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});

const EMPTY_LOOKUP: AccountTeamsLookup = { teams: [], hasAdmins: false };

/** Whether a connector answer refused specifically because `holder` lacked a grant (so another team holder may still match). */
export const isMissingGrantRefusal = (answer: unknown, holder: string): boolean =>
  Option.exists(Schema.decodeUnknownOption(GrantRefusal)(answer), ({ reason }) => reason.startsWith(`${holder} has no grant`));

/**
 * Reads an account's stored team names and whether the organization has any `admin` team membership recorded yet.
 * Works identically in queries/mutations (directly reading `ctx.db`) and in actions (via `teams:_accountTeams`).
 */
export const lookupAccountTeams = async (
  ctx: TeamAuthCtx,
  input: {
    readonly organization: string;
    readonly account: string;
    readonly teamsModule: string;
  },
): Promise<AccountTeamsLookup> => {
  if ("db" in ctx) {
    try {
      const [rows, maybeFirstAdmin] = await Promise.all([
        ctx.db
          .query("organizationTeamMemberships")
          .withIndex("by_organization_account", (q) => q.eq("organization", input.organization).eq("account", input.account))
          .take(MAX_TEAMS_PER_ACCOUNT),
        ctx.db
          .query("organizationTeamMemberships")
          .withIndex("by_organization_team", (q) => q.eq("organization", input.organization).eq("team", ADMIN_TEAM))
          .first()
          .then(Option.fromNullOr),
      ]);
      return {
        teams: rows.map((row) => row.team),
        hasAdmins: Option.isSome(maybeFirstAdmin),
      };
    } catch {
      // Schema without `teamTables` installed falls back to bootstrap mode.
      return EMPTY_LOOKUP;
    }
  }
  try {
    const reference = makeFunctionReference<"query", { readonly account: string }, unknown>(`${input.teamsModule}:_accountTeams`);
    return Option.getOrElse(
      Schema.decodeUnknownOption(AccountTeamsLookupSchema)(await ctx.runQuery(reference, { account: input.account })),
      () => EMPTY_LOOKUP,
    );
  } catch {
    // Deployments without the `teams` module exported yet fall back to bootstrap mode.
    return EMPTY_LOOKUP;
  }
};

/**
 * Resolves a person's effective IaC team names for `organization`.
 *
 * - Only teams currently declared in `policy` count (stale DB rows for removed teams grant nothing).
 * - Bootstrap safety: while zero `admin` memberships exist in `organizationTeamMemberships`, a caller whose Jive JWT
 *   carries `role === "owner"` is treated as belonging to `admin` so newly created or newly upgraded organizations are
 *   never locked out. Once at least one `admin` row exists in the org Convex database, DB team memberships are
 *   authoritative.
 */
export const resolvePersonTeams = async (
  ctx: TeamAuthCtx,
  input: {
    readonly organization: string;
    readonly person: PersonIdentity;
    readonly policy: TeamPolicy;
    readonly teamsModule: string;
  },
): Promise<ReadonlyArray<string>> => {
  const lookup = await lookupAccountTeams(ctx, {
    organization: input.organization,
    account: input.person.account,
    teamsModule: input.teamsModule,
  });
  const effective = new Set<string>();
  for (const name of lookup.teams) {
    if (Option.isSome(Record.get(input.policy.teamsByName, name))) effective.add(name);
  }
  if (!lookup.hasAdmins && Option.contains(input.person.maybeRole, "owner") && Option.isSome(Record.get(input.policy.teamsByName, ADMIN_TEAM))) {
    effective.add(ADMIN_TEAM);
  }
  return [...effective].sort();
};

/** Whether any team in `teamNames` grants `capability` (or `"*"`). */
export const hasOrgCapability = (policy: TeamPolicy, teamNames: ReadonlyArray<string>, capability: OrgCapability): boolean =>
  teamNames.some((name) =>
    Option.exists(Record.get(policy.teamsByName, name), (team) => team.capabilities.includes("*") || team.capabilities.includes(capability)),
  );

/** Whether any team in `teamNames` grants passkey `read` or `sign` access for `rpId`. */
export const hasPasskeyPermission = (policy: TeamPolicy, teamNames: ReadonlyArray<string>, rpId: string, action: "read" | "sign"): boolean => {
  if (action === "read") {
    if (hasOrgCapability(policy, teamNames, "keys:read") || hasOrgCapability(policy, teamNames, "keys:signPasskey")) {
      return true;
    }
    return teamNames.some((name) =>
      Option.exists(Record.get(policy.teamsByName, name), (team) => team.passkeys.some((p) => p.rpId === rpId && (p.action === "read" || p.action === "sign"))),
    );
  }
  if (hasOrgCapability(policy, teamNames, "keys:signPasskey")) return true;
  return teamNames.some((name) =>
    Option.exists(Record.get(policy.teamsByName, name), (team) => team.passkeys.some((p) => p.rpId === rpId && p.action === "sign")),
  );
};

/**
 * Checks whether `person` is authorized for `capability`.
 *
 * When `maybeTeams` is none (organizations that have not adopted teams yet), preserves the legacy `ownerOnlyFallback`
 * check (`role === "owner"` vs any org member). When `maybeTeams` is some, checks the person's effective teams in the
 * org Convex database.
 */
export const authorizePersonCapability = async (
  ctx: TeamAuthCtx,
  input: {
    readonly organization: string;
    readonly person: PersonIdentity;
    readonly teams: TeamAuthSettings;
    readonly capability: OrgCapability;
    readonly ownerOnlyFallback: boolean;
  },
): Promise<boolean> => {
  if (Option.isNone(input.teams.maybeTeams)) {
    if (!input.ownerOnlyFallback) return true;
    if (Option.isSome(input.person.maybeRole)) {
      return input.person.maybeRole.value === "owner";
    }
    const lookup = await lookupAccountTeams(ctx, {
      organization: input.organization,
      account: input.person.account,
      teamsModule: input.teams.teamsModule,
    });
    return lookup.teams.includes(ADMIN_TEAM);
  }
  const policy = input.teams.maybeTeams.value;
  const effectiveTeams = await resolvePersonTeams(ctx, {
    organization: input.organization,
    person: input.person,
    policy,
    teamsModule: input.teams.teamsModule,
  });
  return hasOrgCapability(policy, effectiveTeams, input.capability);
};

/**
 * Returns the `team:<name>` connector grant holders for `person`'s effective teams that have IaC-declared resource
 * grants on `connectorMount` (and optionally matching `maybeModule`). Ordered deterministically by team name.
 */
export const teamHoldersForConnector = async (
  ctx: TeamAuthCtx,
  input: {
    readonly organization: string;
    readonly person: PersonIdentity;
    readonly teams: TeamAuthSettings;
    readonly connectorMount: string;
    readonly maybeModule: Option.Option<string>;
  },
): Promise<ReadonlyArray<string>> => {
  if (Option.isNone(input.teams.maybeTeams)) return [];
  const policy = input.teams.maybeTeams.value;
  const effectiveTeams = await resolvePersonTeams(ctx, {
    organization: input.organization,
    person: input.person,
    policy,
    teamsModule: input.teams.teamsModule,
  });
  const holders: Array<string> = [];
  for (const name of effectiveTeams) {
    const maybeTeam = Record.get(policy.teamsByName, name);
    if (Option.isNone(maybeTeam)) continue;
    const matches = maybeTeam.value.resourceGrants.some(
      (grant) => grant.connectorMount === input.connectorMount && (Option.isNone(input.maybeModule) || grant.module === input.maybeModule.value),
    );
    if (matches) holders.push(teamHolder(name));
  }
  return holders;
};
