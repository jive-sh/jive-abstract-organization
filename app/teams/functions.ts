import {
  internalMutationGeneric,
  internalQueryGeneric,
  mutationGeneric,
  queryGeneric,
  type GenericDatabaseReader,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { ConvexError, v } from "convex/values";
import { Option, Record } from "effect";
import { resolvePersonCaller } from "../callers";
import type { InstalledConnector } from "../connectors/inventory";
import type { SessionSyncAuthCtx, SessionSyncModel } from "../session-sync/index";
import { DEFAULT_TEAMS_MODULE, hasOrgCapability, lookupAccountTeams, resolvePersonTeams } from "./auth";
import { type OrganizationDefinition, type TeamDefinition, type TeamPolicy } from "./declaration";
import { ADMIN_TEAM, type OrgCapability } from "./permissions";
import { passkeyPermissionValidator, resourceGrantPermissionValidator, teamMembershipEntryValidator, teamSummaryValidator, type TeamModel } from "./tables";

type TeamAndSessionModel = TeamModel & SessionSyncModel;

const query: QueryBuilder<TeamAndSessionModel, "public"> = queryGeneric;
const mutation: MutationBuilder<TeamAndSessionModel, "public"> = mutationGeneric;
const internalQuery: QueryBuilder<TeamAndSessionModel, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<TeamAndSessionModel, "internal"> = internalMutationGeneric;

const MAX_ORG_TEAM_MEMBERSHIPS = 1000;
const MAX_TEAMS_PER_ACCOUNT = 100;

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

export type TeamFunctionsInput =
  | {
      /** Full declarative organization definition created with `createOrganization(...)`. */
      readonly organization: OrganizationDefinition;
    }
  | {
      /** Full declarative organization definition created with `createOrganization(...)`. */
      readonly organization: OrganizationDefinition;
      /** Deprecated unused field kept for source compatibility. */
      readonly components: Readonly<Record<string, object>>;
    }
  | {
      readonly organization: string;
      /** Team policy from `organizationDefinition.policy` or `createTeamPolicy(...)`. */
      readonly policy: TeamPolicy;
    }
  | {
      readonly organization: string;
      /** Team policy from `organizationDefinition.policy` or `createTeamPolicy(...)`. */
      readonly policy: TeamPolicy;
      /** Deprecated unused fields kept for source compatibility. */
      readonly connectors: ReadonlyArray<InstalledConnector>;
      readonly components: Readonly<Record<string, object>>;
    };

const refuse = (tag: string, message: string): never => {
  throw new ConvexError({ tag, message });
};

const summarizeTeam = (team: TeamDefinition) => ({
  name: team.name,
  ...Record.getSomes({ description: team.maybeDescription }),
  isDefault: team.name === ADMIN_TEAM,
  capabilities: [...team.capabilities],
  passkeys: team.passkeys.map((p) => ({ kind: p.kind, rpId: p.rpId, action: p.action })),
  resourceGrants: team.resourceGrants.map((g) => ({
    kind: g.kind,
    provider: g.provider,
    resourceType: g.resourceType,
    module: g.module,
    connectorMount: g.connectorMount,
    instance: g.instance,
    ...Record.getSomes({ immutableId: g.maybeImmutableId, resourceName: g.maybeResourceName }),
    permissions: [...g.permissions],
  })),
});

/**
 * Organization team functions exported from `src/convex/teams.ts`:
 * - `listTeams`, `listMemberships`, `myTeams`: read IaC-declared teams and DB-stored user team memberships.
 * - `setMemberTeams`, `removeMember`: manage which N teams each user belongs to (requires `teams:manage`).
 * - `bootstrapAdmin`: internal mutation run during organization creation/bootstrap to seed the creator's `accountId`
 *   into the built-in `admin` team.
 * - `_accountTeams`: internal query used by org actions (`keys`, `connectors`, `dependencies`) to check team
 *   permissions in organization code (zero connector grant syncing).
 */
export const teamFunctions = (input: TeamFunctionsInput) => {
  const { organization, policy } =
    "policy" in input
      ? { organization: input.organization, policy: input.policy }
      : { organization: input.organization.name, policy: input.organization.policy };

  const requirePerson = async (ctx: SessionSyncAuthCtx, sessionToken: string) => {
    const answer = await resolvePersonCaller(ctx, {
      organization,
      sessionToken,
    });
    if (answer.status !== "allowed") {
      return refuse("TeamAccessRefused", "Only a member of this organization may access its teams.");
    }
    return answer.caller;
  };

  const summaries = policy.teams.map(summarizeTeam);

  const readAllMemberships = async (db: GenericDatabaseReader<TeamAndSessionModel>): Promise<Array<{ account: string; teams: Array<string> }>> => {
    const byAccount = new Map<string, Set<string>>();
    const rows = await db
      .query("organizationTeamMemberships")
      .withIndex("by_organization", (q) => q.eq("organization", organization))
      .take(MAX_ORG_TEAM_MEMBERSHIPS);
    for (const row of rows) {
      if (Option.isNone(Record.get(policy.teamsByName, row.team))) continue;
      const set = Option.getOrElse(Option.fromUndefinedOr(byAccount.get(row.account)), () => new Set<string>());
      set.add(row.team);
      byAccount.set(row.account, set);
    }
    return [...byAccount.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([account, teams]) => ({ account, teams: [...teams].sort() }));
  };

  const refuseRemovingLastAdmin = async (db: GenericDatabaseReader<TeamAndSessionModel>, targetAccount: string, keepingAdmin: boolean) => {
    if (keepingAdmin) return;
    // We only need to know whether at least one other admin exists (at most 2 rows read).
    const admins = await db
      .query("organizationTeamMemberships")
      .withIndex("by_organization_team", (q) => q.eq("organization", organization).eq("team", ADMIN_TEAM))
      .take(2);
    const remaining = admins.filter((row) => row.account !== targetAccount);
    if (admins.length > 0 && remaining.length === 0) {
      return refuse("LastAdminRefused", "An organization keeps at least one member in the admin team.");
    }
  };

  return {
    /**
     * Seeds the initial `admin` team membership for the organization's creator during org bootstrap.
     * Idempotent: does nothing if any `admin` row already exists.
     */
    bootstrapAdmin: internalMutation({
      args: { account: v.string() },
      returns: v.object({ bootstrapped: v.boolean() }),
      handler: async (ctx, args) => {
        const account = args.account.trim();
        if (account.length === 0 || account.length > 200) {
          return refuse("TeamInputRefused", "An account identifier must be 1 to 200 characters.");
        }
        const maybeExistingAdmin = Option.fromNullOr(
          await ctx.db
            .query("organizationTeamMemberships")
            .withIndex("by_organization_team", (q) => q.eq("organization", organization).eq("team", ADMIN_TEAM))
            .first(),
        );
        if (Option.isSome(maybeExistingAdmin)) {
          return { bootstrapped: false };
        }
        await ctx.db.insert("organizationTeamMemberships", {
          organization,
          account,
          team: ADMIN_TEAM,
          addedBy: account,
          addedAt: Date.now(),
        });
        return { bootstrapped: true };
      },
    }),

    /** Lists all teams defined in the organization's IaC and the caller's own effective teams. */
    listTeams: query({
      args: { sessionToken: v.string() },
      returns: v.object({
        teams: v.array(teamSummaryValidator),
        callerTeams: v.array(v.string()),
        canManage: v.boolean(),
      }),
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, args.sessionToken);
        const callerTeams = await resolvePersonTeams(ctx, {
          organization,
          person: caller,
          policy,
          teamsModule: DEFAULT_TEAMS_MODULE,
        });
        return {
          teams: summaries,
          callerTeams: [...callerTeams],
          canManage: hasOrgCapability(policy, callerTeams, "teams:manage"),
        };
      },
    }),

    /** Lists declared teams alongside every user's assigned teams in this organization's Convex database. */
    listMemberships: query({
      args: { sessionToken: v.string() },
      returns: v.object({
        teams: v.array(teamSummaryValidator),
        memberships: v.array(teamMembershipEntryValidator),
        callerTeams: v.array(v.string()),
        canManage: v.boolean(),
      }),
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, args.sessionToken);
        const callerTeams = await resolvePersonTeams(ctx, {
          organization,
          person: caller,
          policy,
          teamsModule: DEFAULT_TEAMS_MODULE,
        });
        const memberships = await readAllMemberships(ctx.db);
        return {
          teams: summaries,
          memberships,
          callerTeams: [...callerTeams],
          canManage: hasOrgCapability(policy, callerTeams, "teams:manage"),
        };
      },
    }),

    /** Returns the calling user's own effective teams and combined permissions. */
    myTeams: query({
      args: { sessionToken: v.string() },
      returns: v.object({
        account: v.string(),
        teams: v.array(v.string()),
        capabilities: v.array(v.string()),
        passkeys: v.array(passkeyPermissionValidator),
        resourceGrants: v.array(resourceGrantPermissionValidator),
      }),
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, args.sessionToken);
        const callerTeams = await resolvePersonTeams(ctx, {
          organization,
          person: caller,
          policy,
          teamsModule: DEFAULT_TEAMS_MODULE,
        });
        const capabilities = new Set<OrgCapability>();
        const passkeys: Array<{ kind: "passkey"; rpId: string; action: "read" | "sign" }> = [];
        const resourceGrants: Array<ReturnType<typeof summarizeTeam>["resourceGrants"][number]> = [];
        for (const name of callerTeams) {
          const maybeTeam = Record.get(policy.teamsByName, name);
          if (Option.isNone(maybeTeam)) continue;
          const summarized = summarizeTeam(maybeTeam.value);
          for (const cap of maybeTeam.value.capabilities) capabilities.add(cap);
          passkeys.push(...summarized.passkeys);
          resourceGrants.push(...summarized.resourceGrants);
        }
        return {
          account: caller.account,
          teams: [...callerTeams],
          capabilities: [...capabilities].sort(),
          passkeys,
          resourceGrants,
        };
      },
    }),

    /**
     * Replaces the set of teams assigned to `account` with `teams` (0..N teams declared in IaC).
     * Requires `teams:manage`. Refuses unknown team names and refuses removing the last `admin`.
     */
    setMemberTeams: mutation({
      args: {
        account: v.string(),
        teams: v.array(v.string()),
        sessionToken: v.string(),
      },
      returns: v.object({ account: v.string(), teams: v.array(v.string()) }),
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, args.sessionToken);
        const callerTeams = await resolvePersonTeams(ctx, {
          organization,
          person: caller,
          policy,
          teamsModule: DEFAULT_TEAMS_MODULE,
        });
        if (!hasOrgCapability(policy, callerTeams, "teams:manage")) {
          return refuse("TeamAccessRefused", "Only a member with team management permission may change team memberships.");
        }
        const account = args.account.trim();
        if (account.length === 0 || account.length > 200) {
          return refuse("TeamInputRefused", "An account identifier must be 1 to 200 characters.");
        }
        const desired = [...new Set(args.teams)].sort();
        for (const name of desired) {
          if (Option.isNone(Record.get(policy.teamsByName, name))) {
            return refuse("TeamNotFound", `Team ${JSON.stringify(name)} is not declared in this organization.`);
          }
        }
        await refuseRemovingLastAdmin(ctx.db, account, desired.includes(ADMIN_TEAM));

        const existing = await ctx.db
          .query("organizationTeamMemberships")
          .withIndex("by_organization_account", (q) => q.eq("organization", organization).eq("account", account))
          .take(MAX_TEAMS_PER_ACCOUNT);
        const existingByTeam = new Map(existing.map((row) => [row.team, row._id]));
        const desiredSet = new Set(desired);
        for (const row of existing) {
          if (!desiredSet.has(row.team)) await ctx.db.delete(row._id);
        }
        const now = Date.now();
        for (const team of desired) {
          if (!existingByTeam.has(team)) {
            await ctx.db.insert("organizationTeamMemberships", {
              organization,
              account,
              team,
              addedBy: caller.account,
              addedAt: now,
            });
          }
        }
        return { account, teams: desired };
      },
    }),

    /**
     * Removes all team memberships for `account` in this organization.
     * Requires `teams:manage`. Refuses removing the last `admin`.
     */
    removeMember: mutation({
      args: { account: v.string(), sessionToken: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, args.sessionToken);
        const callerTeams = await resolvePersonTeams(ctx, {
          organization,
          person: caller,
          policy,
          teamsModule: DEFAULT_TEAMS_MODULE,
        });
        if (!hasOrgCapability(policy, callerTeams, "teams:manage")) {
          return refuse("TeamAccessRefused", "Only a member with team management permission may remove team memberships.");
        }
        const account = args.account.trim();
        if (account.length === 0 || account.length > 200) {
          return refuse("TeamInputRefused", "An account identifier must be 1 to 200 characters.");
        }
        await refuseRemovingLastAdmin(ctx.db, account, false);
        const existing = await ctx.db
          .query("organizationTeamMemberships")
          .withIndex("by_organization_account", (q) => q.eq("organization", organization).eq("account", account))
          .take(MAX_TEAMS_PER_ACCOUNT);
        for (const row of existing) await ctx.db.delete(row._id);
        return answerNull();
      },
    }),

    /** Internal lookup used by org actions (`keys`, `connectors`, `dependencies`) to evaluate team access in code. */
    _accountTeams: internalQuery({
      args: { account: v.string() },
      returns: v.object({ teams: v.array(v.string()), hasAdmins: v.boolean() }),
      handler: async (ctx, { account }) => {
        const result = await lookupAccountTeams(ctx, { organization, account, teamsModule: DEFAULT_TEAMS_MODULE });
        return { teams: [...result.teams], hasAdmins: result.hasAdmins };
      },
    }),
  };
};
