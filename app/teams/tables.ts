import { defineTable, type DataModelFromSchemaDefinition, type SchemaDefinition } from "convex/server";
import { v } from "convex/values";

/**
 * Team membership storage inside an organization's own Convex database.
 *
 * Users and their team assignments are database records (not IaC), while team definitions and permissions are declared
 * as IaC via `createOrganization(...)`. Each user (`account`, matching the `sub` claim of their Jive organization
 * access token) can be assigned to `0..N` teams.
 */
export const teamTables = {
  organizationTeamMemberships: defineTable({
    organization: v.string(),
    /** Account identifier (`identity.subject` from the Jive organization access token). */
    account: v.string(),
    /** Name of a team declared in the organization's IaC (`"admin"` or a custom team). */
    team: v.string(),
    addedBy: v.string(),
    addedAt: v.number(),
  })
    .index("by_organization", ["organization"])
    .index("by_organization_account", ["organization", "account"])
    .index("by_organization_team", ["organization", "team"])
    .index("by_organization_account_team", ["organization", "account", "team"]),
};

export type TeamModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof teamTables, true>>;

/** Connector grant holder name for a team (`team:<teamName>`). */
export const teamHolder = (team: string): string => `team:${team}`;

export const passkeyPermissionValidator = v.object({
  kind: v.literal("passkey"),
  rpId: v.string(),
  action: v.union(v.literal("read"), v.literal("sign")),
});

export const resourceGrantPermissionValidator = v.object({
  kind: v.literal("resource"),
  provider: v.string(),
  resourceType: v.string(),
  module: v.string(),
  connectorMount: v.string(),
  instance: v.string(),
  immutableId: v.optional(v.string()),
  resourceName: v.optional(v.string()),
  permissions: v.array(v.string()),
});

export const teamSummaryValidator = v.object({
  name: v.string(),
  description: v.optional(v.string()),
  isDefault: v.boolean(),
  capabilities: v.array(v.string()),
  passkeys: v.array(passkeyPermissionValidator),
  resourceGrants: v.array(resourceGrantPermissionValidator),
});

export const teamMembershipEntryValidator = v.object({
  account: v.string(),
  teams: v.array(v.string()),
});
