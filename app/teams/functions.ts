import {
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  mutationGeneric,
  queryGeneric,
  type ActionBuilder,
  type Auth,
  type GenericDatabaseReader,
  type GenericDatabaseWriter,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { ConvexError, v } from "convex/values";
import { Option, Record, Schema } from "effect";
import { resolvePersonCaller } from "../callers";
import { findComponentFunction } from "../connectors/component-function";
import { AttachedConnections } from "../connectors/connection-answers";
import type { InstalledConnector } from "../connectors/inventory";
import type { SessionSyncAuthCtx, SessionSyncModel } from "../session-sync/index";
import { DEFAULT_TEAMS_MODULE, hasOrgCapability, lookupAccountTeams, resolvePersonTeams } from "./auth";
import { type OrganizationDefinition, type TeamDefinition, type TeamPolicy } from "./declaration";
import { ADMIN_TEAM, type OrgCapability } from "./permissions";
import {
  passkeyPermissionValidator,
  resourceGrantPermissionValidator,
  teamHolder,
  teamMembershipEntryValidator,
  teamSummaryValidator,
  type TeamModel,
} from "./tables";

type TeamAndSessionModel = TeamModel & SessionSyncModel;

const query: QueryBuilder<TeamAndSessionModel, "public"> = queryGeneric;
const mutation: MutationBuilder<TeamAndSessionModel, "public"> = mutationGeneric;
const internalQuery: QueryBuilder<TeamAndSessionModel, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<TeamAndSessionModel, "internal"> = internalMutationGeneric;
const internalAction: ActionBuilder<TeamAndSessionModel, "internal"> = internalActionGeneric;

const MAX_ORG_TEAM_MEMBERSHIPS = 1000;
const MAX_TEAMS_PER_ACCOUNT = 100;

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

export type TeamFunctionsInput =
  | {
      /** Full declarative organization definition created with `createOrganization(...)`. */
      readonly organization: OrganizationDefinition;
      /** Mounted connector components (used by `syncResourceGrants`). */
      readonly components: Readonly<Record<string, object>>;
    }
  | {
      readonly organization: string;
      /** Team policy from `organizationDefinition.policy` or `createTeamPolicy(...)`. */
      readonly policy: TeamPolicy;
      /** Installed connectors (used by `syncResourceGrants`). */
      readonly connectors: ReadonlyArray<InstalledConnector>;
      /** Mounted connector components (used by `syncResourceGrants`). */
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
 * - `syncResourceGrants`: internal action run on deploy to push each team's IaC-declared resource grants into the
 *   installed connectors under holder `team:<teamName>`.
 * - `_accountTeams`: internal query used by org actions (`keys`, `connectors`, `compute`, `dependencies`) to check
 *   team permissions.
 */
export const teamFunctions = (input: TeamFunctionsInput) => {
  const { organization, policy, connectors } =
    "policy" in input
      ? { organization: input.organization, policy: input.policy, connectors: input.connectors }
      : { organization: input.organization.name, policy: input.organization.policy, connectors: input.organization.connectors };
  const { components } = input;

  const requirePerson = async (ctx: SessionSyncAuthCtx & { readonly auth: Auth }, maybeSessionToken: Option.Option<string>) => {
    const answer = await resolvePersonCaller(ctx, {
      organization,
      maybeSessionToken,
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

  /**
   * Phase 1 bootstrap safety for legacy JWT owners: if zero `admin` rows exist yet and a caller authenticated via
   * legacy JWT (`role === "owner"`), seeds them into `admin` first so an org can never lose admin access on its first
   * write. Synced sessions carry no `role`, so this is a no-op for them (`teams:bootstrapAdmin` seeds the first admin).
   */
  const ensureBootstrapAdmin = async (
    db: GenericDatabaseWriter<TeamAndSessionModel>,
    caller: { readonly account: string; readonly maybeRole: Option.Option<"owner" | "member"> },
  ) => {
    if (!Option.contains(caller.maybeRole, "owner")) return;
    const maybeExistingAdmin = Option.fromNullOr(
      await db
        .query("organizationTeamMemberships")
        .withIndex("by_organization_team", (q) => q.eq("organization", organization).eq("team", ADMIN_TEAM))
        .first(),
    );
    if (Option.isNone(maybeExistingAdmin)) {
      await db.insert("organizationTeamMemberships", {
        organization,
        account: caller.account,
        team: ADMIN_TEAM,
        addedBy: caller.account,
        addedAt: Date.now(),
      });
    }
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
      args: { sessionToken: v.optional(v.string()) },
      returns: v.object({
        teams: v.array(teamSummaryValidator),
        callerTeams: v.array(v.string()),
        canManage: v.boolean(),
      }),
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, Option.fromUndefinedOr(args.sessionToken));
        const callerTeams = await resolvePersonTeams(ctx, { organization, person: caller, policy, teamsModule: DEFAULT_TEAMS_MODULE });
        return {
          teams: summaries,
          callerTeams: [...callerTeams],
          canManage: hasOrgCapability(policy, callerTeams, "teams:manage"),
        };
      },
    }),

    /** Lists declared teams alongside every user's assigned teams in this organization's Convex database. */
    listMemberships: query({
      args: { sessionToken: v.optional(v.string()) },
      returns: v.object({
        teams: v.array(teamSummaryValidator),
        memberships: v.array(teamMembershipEntryValidator),
        callerTeams: v.array(v.string()),
        canManage: v.boolean(),
      }),
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, Option.fromUndefinedOr(args.sessionToken));
        const callerTeams = await resolvePersonTeams(ctx, { organization, person: caller, policy, teamsModule: DEFAULT_TEAMS_MODULE });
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
      args: { sessionToken: v.optional(v.string()) },
      returns: v.object({
        account: v.string(),
        teams: v.array(v.string()),
        capabilities: v.array(v.string()),
        passkeys: v.array(passkeyPermissionValidator),
        resourceGrants: v.array(resourceGrantPermissionValidator),
      }),
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, Option.fromUndefinedOr(args.sessionToken));
        const callerTeams = await resolvePersonTeams(ctx, { organization, person: caller, policy, teamsModule: DEFAULT_TEAMS_MODULE });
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
      args: { account: v.string(), teams: v.array(v.string()), sessionToken: v.optional(v.string()) },
      returns: v.object({ account: v.string(), teams: v.array(v.string()) }),
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, Option.fromUndefinedOr(args.sessionToken));
        const callerTeams = await resolvePersonTeams(ctx, { organization, person: caller, policy, teamsModule: DEFAULT_TEAMS_MODULE });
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
        await ensureBootstrapAdmin(ctx.db, caller);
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
      args: { account: v.string(), sessionToken: v.optional(v.string()) },
      returns: v.null(),
      handler: async (ctx, args) => {
        const caller = await requirePerson(ctx, Option.fromUndefinedOr(args.sessionToken));
        const callerTeams = await resolvePersonTeams(ctx, { organization, person: caller, policy, teamsModule: DEFAULT_TEAMS_MODULE });
        if (!hasOrgCapability(policy, callerTeams, "teams:manage")) {
          return refuse("TeamAccessRefused", "Only a member with team management permission may remove team memberships.");
        }
        const account = args.account.trim();
        if (account.length === 0 || account.length > 200) {
          return refuse("TeamInputRefused", "An account identifier must be 1 to 200 characters.");
        }
        await ensureBootstrapAdmin(ctx.db, caller);
        await refuseRemovingLastAdmin(ctx.db, account, false);
        const existing = await ctx.db
          .query("organizationTeamMemberships")
          .withIndex("by_organization_account", (q) => q.eq("organization", organization).eq("account", account))
          .take(MAX_TEAMS_PER_ACCOUNT);
        for (const row of existing) await ctx.db.delete(row._id);
        return answerNull();
      },
    }),

    /**
     * Syncs every IaC-declared team's resource grants into each installed connector's `connection:allow` table under
     * holder `team:<teamName>`. Safe and idempotent to run on every deploy.
     */
    syncResourceGrants: internalAction({
      args: {},
      returns: v.object({
        synced: v.array(v.object({ team: v.string(), mount: v.string(), connection: v.string(), grants: v.number() })),
        skipped: v.array(v.string()),
      }),
      handler: async (ctx) => {
        if (connectors.length === 0) {
          return { synced: [], skipped: [] };
        }
        const synced: Array<{ team: string; mount: string; connection: string; grants: number }> = [];
        const skipped: Array<string> = [];

        for (const installed of connectors) {
          const maybeForOrg = findComponentFunction<"query">(components, { mount: installed.mount, module: "connection", name: "forOrganization" });
          const maybeAllow = findComponentFunction<"mutation">(components, { mount: installed.mount, module: "connection", name: "allow" });
          if (Option.isNone(maybeForOrg) || Option.isNone(maybeAllow)) {
            skipped.push(installed.mount);
            continue;
          }
          const connections = Schema.decodeUnknownSync(AttachedConnections)(await ctx.runQuery(maybeForOrg.value, { organization }));
          for (const { connection } of connections) {
            for (const team of policy.teams) {
              const mountGrants = team.resourceGrants.filter((grant) => grant.connectorMount === installed.mount);
              const grants = mountGrants.flatMap((grant) =>
                grant.permissions.map((permission) => ({
                  resourceType: grant.resourceType,
                  instance: grant.instance,
                  permission,
                  ...Record.getSomes({ immutableId: grant.maybeImmutableId }),
                })),
              );
              await ctx.runMutation(maybeAllow.value, {
                connection,
                organization,
                holder: teamHolder(team.name),
                grants,
              });
              if (grants.length > 0) {
                synced.push({ team: team.name, mount: installed.mount, connection, grants: grants.length });
              }
            }
          }
        }
        return { synced, skipped };
      },
    }),

    /** Internal lookup used by org actions (`keys`, `connectors`, `compute`, `dependencies`) to evaluate team access. */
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
