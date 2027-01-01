import { Array, Option, Schema } from "effect";

/**
 * Pure structural validation of an exported `organizationDefinition` const (`createOrganization(...)`), shared by
 * `app/teams/declaration.ts` (Convex runtime) and `src/deploy/audit-organization.ts` (`jive-organization cicd audit`).
 */

export const ADMIN_TEAM = "admin" as const;
export const TEAM_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const REPOSITORY_ID_PATTERN = /^[0-9]{1,20}$/;

export const ValidatableOrganizationDefinitionSchema = Schema.Struct({
  _tag: Schema.Literal("OrganizationDefinition"),
  name: Schema.String,
  connectors: Schema.Array(Schema.Struct({ mount: Schema.String })),
  teams: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      capabilities: Schema.Array(Schema.String),
      resourceGrants: Schema.Array(Schema.Struct({ connectorMount: Schema.String })),
    }),
  ),
  teamNames: Schema.Array(Schema.String),
  repositoryGrants: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        repositoryId: Schema.String,
        scope: Schema.Literals(["deploy", "ci"]),
        hasEnvironment: Schema.optionalKey(Schema.Boolean),
        resourceGrants: Schema.Array(Schema.Struct({ connectorMount: Schema.String })),
      }),
    ),
  ),
  workflowGrants: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        workflow: Schema.String,
        resourceGrants: Schema.Array(Schema.Struct({ connectorMount: Schema.String })),
      }),
    ),
  ),
  twoFactorRules: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        connectorMount: Schema.String,
        human: Schema.Boolean,
        agent: Schema.Boolean,
      }),
    ),
  ),
});

export type ValidatableOrganizationDefinition = typeof ValidatableOrganizationDefinitionSchema.Type;

export const isOrganizationDefinitionShape = Schema.is(ValidatableOrganizationDefinitionSchema);

/** Validates a loaded `organizationDefinition` export during `jive-organization cicd audit`. */
export const validateOrganizationDefinition = (value: unknown, maybeExpectedName: Option.Option<string> = Option.none()): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  if (!isOrganizationDefinitionShape(value)) {
    return ["Expected `organizationDefinition` to be created with `createOrganization(...)`."];
  }
  if (Option.isSome(maybeExpectedName) && value.name !== maybeExpectedName.value) {
    problems.push(`Organization definition names ${JSON.stringify(value.name)}, but package.json names ${JSON.stringify(maybeExpectedName.value)}.`);
  }
  if (!value.teamNames.includes(ADMIN_TEAM)) {
    problems.push(`Organization definition must include the default ${JSON.stringify(ADMIN_TEAM)} team.`);
  }
  const maybeAdmin = Array.findFirst(value.teams, (team) => team.name === ADMIN_TEAM);
  if (!Option.exists(maybeAdmin, (admin) => admin.capabilities.includes("*"))) {
    problems.push(`The ${JSON.stringify(ADMIN_TEAM)} team must hold full administrative capability ("*").`);
  }
  const mounts = new Set(value.connectors.map((c) => c.mount));
  for (const team of value.teams) {
    if (!TEAM_NAME_PATTERN.test(team.name)) {
      problems.push(`Team ${JSON.stringify(team.name)} has an invalid name.`);
    }
    for (const grant of team.resourceGrants) {
      if (mounts.size > 0 && !mounts.has(grant.connectorMount)) {
        problems.push(`Team ${JSON.stringify(team.name)} references uninstalled connector mount ${JSON.stringify(grant.connectorMount)}.`);
      }
    }
  }
  const repositoryGrants = Option.getOrElse(Option.fromUndefinedOr(value.repositoryGrants), () => []);
  for (const rule of repositoryGrants) {
    if (!REPOSITORY_ID_PATTERN.test(rule.repositoryId)) {
      problems.push(`Repository grant rule has invalid immutable repositoryId ${JSON.stringify(rule.repositoryId)}.`);
    }
    if (rule.scope === "ci" && Option.contains(Option.fromUndefinedOr(rule.hasEnvironment), true)) {
      problems.push(`Repository grant rule for ${JSON.stringify(rule.repositoryId)} with scope "ci" cannot specify an environment.`);
    }
    for (const grant of rule.resourceGrants) {
      if (mounts.size > 0 && !mounts.has(grant.connectorMount)) {
        problems.push(
          `Repository grant rule for ${JSON.stringify(rule.repositoryId)} references uninstalled connector mount ${JSON.stringify(grant.connectorMount)}.`,
        );
      }
    }
  }
  const workflowGrants = Option.getOrElse(Option.fromUndefinedOr(value.workflowGrants), () => []);
  for (const rule of workflowGrants) {
    if (rule.workflow.trim().length === 0) {
      problems.push("A workflow grant rule must declare a non-empty workflow name.");
    }
    for (const grant of rule.resourceGrants) {
      if (mounts.size > 0 && !mounts.has(grant.connectorMount)) {
        problems.push(
          `Workflow grant rule for ${JSON.stringify(rule.workflow)} references uninstalled connector mount ${JSON.stringify(grant.connectorMount)}.`,
        );
      }
    }
  }
  const twoFactorRules = Option.getOrElse(Option.fromUndefinedOr(value.twoFactorRules), () => []);
  for (const rule of twoFactorRules) {
    if (!rule.human && !rule.agent) {
      problems.push(`A 2FA rule on connector mount ${JSON.stringify(rule.connectorMount)} must enable at least one of \`human\` or \`agent\`.`);
    }
    if (mounts.size > 0 && !mounts.has(rule.connectorMount)) {
      problems.push(`A 2FA rule references uninstalled connector mount ${JSON.stringify(rule.connectorMount)}.`);
    }
  }
  return problems;
};
