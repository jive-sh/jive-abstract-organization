import { Option, Predicate, Record } from "effect";
import { isOrganizationDefinitionShape, TEAM_NAME_PATTERN, validateOrganizationDefinition } from "../../src/shared/organization-definition";
import type { InstalledConnector } from "../connectors/inventory";
import type { OrganizationWorkflow } from "@jive-sh/workflow-platform";
import {
  ADMIN_TEAM,
  isOrgCapability,
  orgPermissions,
  type OrgCapability,
  type PasskeyPermission,
  type PermissionEntry,
  type ResourceGrantPermission,
  type TeamPermission,
} from "./permissions";

/**
 * Declarative Infrastructure-as-Code primitives for defining a Jive organization:
 * connectors, resource providers, resource consts & groups, teams with wired permissions,
 * and `createOrganization(...)` which validates the whole declaration.
 */

export { validateOrganizationDefinition };

const RESOURCE_GROUP_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

export interface IdParserLike {
  parseId(raw: string): Option.Option<{ readonly id: string }>;
}

/** Structural shape matching any `ProviderDefinition` from `jive-abstract-resource-provider` / `jive-resource-provider-*`. */
export interface ProviderLike {
  readonly kind: string;
  readonly resourceTypes: Readonly<
    Record<
      string,
      {
        readonly module: string;
        readonly permissions: ReadonlyArray<string>;
        readonly id: IdParserLike;
        readonly createdIn: { readonly id: IdParserLike };
      }
    >
  >;
}

export type ResourceTypeNameOf<Provider extends ProviderLike> = keyof Provider["resourceTypes"] & string;

export type PermissionOf<Provider extends ProviderLike, Type extends ResourceTypeNameOf<Provider>> = Provider["resourceTypes"][Type]["permissions"][number] &
  string;

/** A connector installed in an organization, usable both in `installed.ts` and as input to resource providers. */
export interface OrganizationConnector<Mount extends string = string> extends InstalledConnector {
  readonly _tag: "OrganizationConnector";
  readonly mount: Mount;
}

/** Declares an installed connector const for wiring into resource providers and `createOrganization`. */
export const connector = <const Mount extends string>(spec: InstalledConnector & { readonly mount: Mount }): OrganizationConnector<Mount> => {
  if (spec.mount.trim().length === 0) {
    throw new Error("A connector must declare a non-empty mount name.");
  }
  return Object.freeze({ ...spec, _tag: "OrganizationConnector" as const });
};

/** Optional metadata attached to a declared resource const (`RESOURCE_METADATA_DEFAULTS`). */
export interface ResourceMetadata {
  readonly maybeImmutableId: Option.Option<string>;
  readonly maybeName: Option.Option<string>;
}

export const RESOURCE_METADATA_DEFAULTS: ResourceMetadata = {
  maybeImmutableId: Option.none(),
  maybeName: Option.none(),
};

/** A declared resource const bound to a connector and a resource provider's resource type. */
export interface OrganizationResource<Kind extends string = string, Type extends string = string, Permission extends string = string> {
  readonly _tag: "OrganizationResource";
  readonly provider: Kind;
  readonly resourceType: Type;
  readonly module: string;
  readonly connector: OrganizationConnector;
  /** Canonical resource id as parsed by the provider's `IdFormat`, or `"*"` for all instances of the type. */
  readonly id: string;
  readonly maybeImmutableId: Option.Option<string>;
  readonly maybeName: Option.Option<string>;
  readonly availablePermissions: ReadonlyArray<Permission>;
}

/** A named grouping of declared resource consts that can be passed directly into team permission builders. */
export interface OrganizationResourceGroup<Kind extends string = string, Type extends string = string, Permission extends string = string> {
  readonly _tag: "OrganizationResourceGroup";
  readonly name: string;
  readonly resources: ReadonlyArray<OrganizationResource<Kind, Type, Permission>>;
}

export type ResourceTarget<Kind extends string = string, Type extends string = string, Permission extends string = string> =
  | OrganizationResource<Kind, Type, Permission>
  | OrganizationResourceGroup<Kind, Type, Permission>
  | ReadonlyArray<OrganizationResource<Kind, Type, Permission> | OrganizationResourceGroup<Kind, Type, Permission>>;

const isReadonlyArray = <Item>(value: Item | ReadonlyArray<Item>): value is ReadonlyArray<Item> => Array.isArray(value);

export const flattenResourceTarget = <Kind extends string, Type extends string, Permission extends string>(
  target: ResourceTarget<Kind, Type, Permission>,
): ReadonlyArray<OrganizationResource<Kind, Type, Permission>> => {
  const items = isReadonlyArray(target) ? target : [target];
  const flattened: Array<OrganizationResource<Kind, Type, Permission>> = [];
  const seen = new Set<string>();
  for (const item of items) {
    const list = item._tag === "OrganizationResourceGroup" ? item.resources : [item];
    for (const resource of list) {
      const key = JSON.stringify([
        resource.provider,
        resource.resourceType,
        resource.connector.mount,
        resource.id,
        Option.getOrElse(resource.maybeImmutableId, () => ""),
      ]);
      if (!seen.has(key)) {
        seen.add(key);
        flattened.push(resource);
      }
    }
  }
  return flattened;
};

/** Groups declared resource consts (or nested groups) into a named resource group const. */
export const resourceGroup = <Kind extends string, Type extends string, Permission extends string>(
  name: string,
  items: ReadonlyArray<OrganizationResource<Kind, Type, Permission> | OrganizationResourceGroup<Kind, Type, Permission>>,
): OrganizationResourceGroup<Kind, Type, Permission> => {
  if (!RESOURCE_GROUP_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid resource group name ${JSON.stringify(name)}: expected 1-64 alphanumeric, dot, dash, or underscore characters.`);
  }
  const resources = flattenResourceTarget(items);
  if (resources.length === 0) {
    throw new Error(`Resource group ${JSON.stringify(name)} must contain at least one resource.`);
  }
  return Object.freeze({
    _tag: "OrganizationResourceGroup" as const,
    name,
    resources: Object.freeze([...resources]),
  });
};

export type ProviderPermissions<Provider extends ProviderLike> = {
  readonly [Type in ResourceTypeNameOf<Provider>]: {
    readonly [Perm in PermissionOf<Provider, Type>]: (
      target: ResourceTarget<Provider["kind"], Type, PermissionOf<Provider, Type>>,
    ) => ReadonlyArray<ResourceGrantPermission>;
  };
};

const makeResourceGrant = (resource: OrganizationResource, granted: ReadonlyArray<string>): ResourceGrantPermission => {
  const unique = [...new Set(granted)];
  if (unique.length === 0) {
    throw new Error(`At least one permission must be granted on ${resource.resourceType} ${JSON.stringify(resource.id)}.`);
  }
  for (const perm of unique) {
    if (!resource.availablePermissions.includes(perm)) {
      throw new Error(
        `Permission ${JSON.stringify(perm)} is not declared by provider ${JSON.stringify(resource.provider)} on resource type ${JSON.stringify(resource.resourceType)}.`,
      );
    }
  }
  return Object.freeze({
    kind: "resource" as const,
    provider: resource.provider,
    resourceType: resource.resourceType,
    module: resource.module,
    connectorMount: resource.connector.mount,
    instance: resource.id,
    maybeImmutableId: resource.maybeImmutableId,
    maybeResourceName: resource.maybeName,
    permissions: Object.freeze(unique),
  });
};

const isProviderPermissions = <Provider extends ProviderLike>(provider: Provider, value: unknown): value is ProviderPermissions<Provider> => {
  if (!Predicate.isObject(value)) return false;
  return Object.entries(provider.resourceTypes).every(([typeName, typeDef]) => {
    const maybePerms = Option.filter(Record.get(value, typeName), Predicate.isObject);
    return Option.exists(maybePerms, (perms) => typeDef.permissions.every((perm) => Option.exists(Record.get(perms, perm), Predicate.isFunction)));
  });
};

/**
 * Wraps a Jive resource provider definition (such as `gitHost` from `jive-resource-provider-git-host` or `compute`
 * from `jive-resource-provider-compute`) so an organization can declare typed resource consts by passing connector
 * consts into it, and wire typed provider permissions onto teams.
 */
export const resourceProvider = <const Provider extends ProviderLike>(provider: Provider) => {
  const kind: Provider["kind"] = provider.kind;
  const declareResource = <const Type extends ResourceTypeNameOf<Provider>>(
    resourceType: Type,
    spec: {
      readonly connector: OrganizationConnector;
      readonly id: string;
    },
    metadata: ResourceMetadata = RESOURCE_METADATA_DEFAULTS,
  ): OrganizationResource<Provider["kind"], Type, PermissionOf<Provider, Type>> => {
    const maybeTypeDef = Record.get(provider.resourceTypes, resourceType);
    if (Option.isNone(maybeTypeDef)) {
      throw new Error(`Provider ${JSON.stringify(provider.kind)} has no resource type ${JSON.stringify(resourceType)}.`);
    }
    const typeDef = maybeTypeDef.value;
    if (spec.id === "*" && Option.isSome(metadata.maybeImmutableId)) {
      throw new Error(`Wildcard resource "*" for ${provider.kind}/${resourceType} cannot specify an immutableId.`);
    }
    let canonicalId = spec.id;
    if (spec.id !== "*") {
      const maybeParsedResource = typeDef.id.parseId(spec.id);
      const maybeParsedCreatedIn =
        Option.isNone(maybeParsedResource) && typeDef.createdIn.id !== typeDef.id ? typeDef.createdIn.id.parseId(spec.id) : Option.none();
      const maybeParsed = Option.orElse(maybeParsedResource, () => maybeParsedCreatedIn);
      if (Option.isNone(maybeParsed)) {
        throw new Error(`Resource id ${JSON.stringify(spec.id)} is invalid for ${provider.kind}/${resourceType}.`);
      }
      if (Option.isNone(maybeParsedResource) && Option.isSome(metadata.maybeImmutableId)) {
        throw new Error(`Resource ${JSON.stringify(spec.id)} names a creation scope for ${provider.kind}/${resourceType} and cannot specify an immutableId.`);
      }
      canonicalId = maybeParsed.value.id;
    }
    const availablePermissions: ReadonlyArray<PermissionOf<Provider, Type>> = Object.freeze([...typeDef.permissions]);
    return Object.freeze({
      _tag: "OrganizationResource" as const,
      provider: kind,
      resourceType,
      module: typeDef.module,
      connector: spec.connector,
      id: canonicalId,
      maybeImmutableId: metadata.maybeImmutableId,
      maybeName: metadata.maybeName,
      availablePermissions,
    });
  };

  const grant = <const Type extends ResourceTypeNameOf<Provider>>(
    target: ResourceTarget<Provider["kind"], Type, PermissionOf<Provider, Type>>,
    perms: ReadonlyArray<PermissionOf<Provider, Type>>,
  ): ReadonlyArray<ResourceGrantPermission> => {
    const resources = flattenResourceTarget(target);
    if (resources.length === 0) {
      throw new Error(`Cannot grant permissions for ${provider.kind} on an empty resource target.`);
    }
    return resources.map((resource) => {
      if (resource.provider !== provider.kind) {
        throw new Error(
          `Resource ${JSON.stringify(resource.id)} belongs to provider ${JSON.stringify(resource.provider)}, not ${JSON.stringify(provider.kind)}.`,
        );
      }
      return makeResourceGrant(resource, perms);
    });
  };

  const permissionsByType: Record<string, Readonly<Record<string, (target: ResourceTarget) => ReadonlyArray<ResourceGrantPermission>>>> = {};
  for (const [typeName, typeDef] of Object.entries(provider.resourceTypes)) {
    const typePerms: Record<string, (target: ResourceTarget) => ReadonlyArray<ResourceGrantPermission>> = {};
    for (const perm of typeDef.permissions) {
      typePerms[perm] = (target) => {
        const resources = flattenResourceTarget(target);
        for (const resource of resources) {
          if (resource.provider !== provider.kind || resource.resourceType !== typeName) {
            throw new Error(
              `Permission ${provider.kind}.${typeName}.${perm} cannot be applied to ${resource.provider}.${resource.resourceType} (${JSON.stringify(resource.id)}).`,
            );
          }
        }
        return resources.map((resource) => makeResourceGrant(resource, [perm]));
      };
    }
    permissionsByType[typeName] = Object.freeze(typePerms);
  }

  const frozenPermissions = Object.freeze(permissionsByType);
  if (!isProviderPermissions(provider, frozenPermissions)) {
    throw new Error(`Failed to construct permissions for provider ${JSON.stringify(provider.kind)}.`);
  }

  return Object.freeze({
    _tag: "OrganizationResourceProvider" as const,
    provider,
    kind,
    resource: declareResource,
    on: (boundConnector: OrganizationConnector) =>
      Object.freeze({
        connector: boundConnector,
        resource: <const Type extends ResourceTypeNameOf<Provider>>(resourceType: Type, id: string, metadata: ResourceMetadata = RESOURCE_METADATA_DEFAULTS) =>
          declareResource(resourceType, { connector: boundConnector, id }, metadata),
      }),
    permissions: frozenPermissions,
    grant,
  });
};

export type OrganizationResourceProvider<Provider extends ProviderLike> = ReturnType<typeof resourceProvider<Provider>>;
export type BoundConnectorResources<Provider extends ProviderLike> = ReturnType<OrganizationResourceProvider<Provider>["on"]>;

/** A declared team in an organization's IaC, with its flattened capability, passkey, and resource permissions. */
export interface TeamDefinition {
  readonly _tag: "TeamDefinition";
  readonly name: string;
  readonly maybeDescription: Option.Option<string>;
  readonly capabilities: ReadonlyArray<OrgCapability>;
  readonly passkeys: ReadonlyArray<PasskeyPermission>;
  readonly resourceGrants: ReadonlyArray<ResourceGrantPermission>;
}

export interface DefineTeamInput {
  readonly name: string;
  readonly maybeDescription: Option.Option<string>;
  readonly permissions: ReadonlyArray<PermissionEntry>;
}

export const TEAM_DEFAULTS: Pick<DefineTeamInput, "maybeDescription"> = {
  maybeDescription: Option.none(),
};

const flattenPermissions = (entries: ReadonlyArray<PermissionEntry>): ReadonlyArray<TeamPermission> => {
  const flat: Array<TeamPermission> = [];
  for (const entry of entries) {
    if (isReadonlyArray(entry)) flat.push(...entry);
    else flat.push(entry);
  }
  return flat;
};

const mergeResourceGrants = (grants: ReadonlyArray<ResourceGrantPermission>): ReadonlyArray<ResourceGrantPermission> => {
  const byTarget = new Map<
    string,
    {
      readonly provider: string;
      readonly resourceType: string;
      readonly module: string;
      readonly connectorMount: string;
      readonly instance: string;
      readonly maybeImmutableId: Option.Option<string>;
      readonly maybeResourceName: Option.Option<string>;
      readonly permissions: Set<string>;
    }
  >();
  for (const grant of grants) {
    const key = JSON.stringify([grant.provider, grant.resourceType, grant.connectorMount, grant.instance, Option.getOrElse(grant.maybeImmutableId, () => "")]);
    const maybeExisting = Option.fromUndefinedOr(byTarget.get(key));
    if (Option.isNone(maybeExisting)) {
      byTarget.set(key, {
        provider: grant.provider,
        resourceType: grant.resourceType,
        module: grant.module,
        connectorMount: grant.connectorMount,
        instance: grant.instance,
        maybeImmutableId: grant.maybeImmutableId,
        maybeResourceName: grant.maybeResourceName,
        permissions: new Set(grant.permissions),
      });
    } else {
      for (const perm of grant.permissions) maybeExisting.value.permissions.add(perm);
    }
  }
  return [...byTarget.values()].map((entry) =>
    Object.freeze({
      kind: "resource" as const,
      provider: entry.provider,
      resourceType: entry.resourceType,
      module: entry.module,
      connectorMount: entry.connectorMount,
      instance: entry.instance,
      maybeImmutableId: entry.maybeImmutableId,
      maybeResourceName: entry.maybeResourceName,
      permissions: Object.freeze([...entry.permissions].sort()),
    }),
  );
};

const mergePasskeyPermissions = (passkeys: ReadonlyArray<PasskeyPermission>): ReadonlyArray<PasskeyPermission> => {
  const byKey = new Map<string, PasskeyPermission>();
  for (const item of passkeys) {
    const key = `${item.rpId}:${item.action}`;
    if (!byKey.has(key)) byKey.set(key, Object.freeze({ kind: "passkey", rpId: item.rpId, action: item.action }));
  }
  return [...byKey.values()].sort((a, b) => a.rpId.localeCompare(b.rpId) || a.action.localeCompare(b.action));
};

/** Declares a named team and wires its organization capabilities, passkey scopes, and resource-provider grants. */
export const defineTeam = (input: DefineTeamInput): TeamDefinition => {
  if (!TEAM_NAME_PATTERN.test(input.name)) {
    throw new Error(
      `Invalid team name ${JSON.stringify(input.name)}: expected 1-64 lowercase letters, digits, hyphens, or underscores starting with a letter or digit.`,
    );
  }
  const flat = flattenPermissions(input.permissions);
  const capabilities = new Set<OrgCapability>();
  const passkeys: Array<PasskeyPermission> = [];
  const resourceGrants: Array<ResourceGrantPermission> = [];
  for (const permission of flat) {
    if (permission.kind === "capability") {
      if (!isOrgCapability(permission.capability)) {
        throw new Error(`Unknown organization capability ${JSON.stringify(permission.capability)} on team ${JSON.stringify(input.name)}.`);
      }
      capabilities.add(permission.capability);
    } else if (permission.kind === "passkey") {
      passkeys.push(permission);
    } else {
      resourceGrants.push(permission);
    }
  }
  return Object.freeze({
    _tag: "TeamDefinition" as const,
    name: input.name,
    maybeDescription: input.maybeDescription,
    capabilities: Object.freeze([...capabilities].sort()),
    passkeys: Object.freeze(mergePasskeyPermissions(passkeys)),
    resourceGrants: Object.freeze(mergeResourceGrants(resourceGrants)),
  });
};

/** Built-in default admin team present on every organization. */
export const DEFAULT_ADMIN_TEAM: TeamDefinition = defineTeam({
  name: ADMIN_TEAM,
  maybeDescription: Option.some("Full administrative access to the organization."),
  permissions: [orgPermissions.all],
});

/** Serializable team authorization policy passed into organization Convex function modules. */
export interface TeamPolicy {
  readonly _tag: "TeamPolicy";
  readonly organization: string;
  readonly teams: ReadonlyArray<TeamDefinition>;
  readonly teamsByName: Readonly<Record<string, TeamDefinition>>;
  readonly teamNames: ReadonlyArray<string>;
}

export const createTeamPolicy = (organization: string, teams: ReadonlyArray<TeamDefinition> = []): TeamPolicy => {
  const seen = new Set<string>();
  let maybeCustomAdmin: Option.Option<TeamDefinition> = Option.none();
  const others: Array<TeamDefinition> = [];
  for (const team of teams) {
    if (seen.has(team.name)) {
      throw new Error(`Team ${JSON.stringify(team.name)} is declared more than once.`);
    }
    seen.add(team.name);
    if (team.name === ADMIN_TEAM) maybeCustomAdmin = Option.some(team);
    else others.push(team);
  }

  const adminTeam: TeamDefinition = Option.match(maybeCustomAdmin, {
    onNone: () => DEFAULT_ADMIN_TEAM,
    onSome: (customAdmin) =>
      Object.freeze({
        _tag: "TeamDefinition" as const,
        name: ADMIN_TEAM,
        maybeDescription: Option.orElse(customAdmin.maybeDescription, () => DEFAULT_ADMIN_TEAM.maybeDescription),
        capabilities: Object.freeze([...new Set<OrgCapability>(["*", ...customAdmin.capabilities])].sort()),
        passkeys: customAdmin.passkeys,
        resourceGrants: customAdmin.resourceGrants,
      }),
  });

  const allTeams: ReadonlyArray<TeamDefinition> = Object.freeze([adminTeam, ...others]);
  const teamsByName: Record<string, TeamDefinition> = {};
  for (const team of allTeams) teamsByName[team.name] = team;
  return Object.freeze({
    _tag: "TeamPolicy" as const,
    organization,
    teams: allTeams,
    teamsByName: Object.freeze(teamsByName),
    teamNames: Object.freeze(allTeams.map((team) => team.name)),
  });
};

export interface CreateOrganizationInput<
  Connectors extends ReadonlyArray<InstalledConnector> = ReadonlyArray<InstalledConnector>,
  Workflows extends ReadonlyArray<OrganizationWorkflow> = ReadonlyArray<OrganizationWorkflow>,
> {
  readonly name: string;
  readonly connectors: Connectors;
  readonly workflowNames: ReadonlyArray<string>;
  readonly workflows: Workflows;
  readonly resources: ReadonlyArray<OrganizationResource | OrganizationResourceGroup>;
  readonly teams: ReadonlyArray<TeamDefinition>;
}

/** Empty defaults for `createOrganization({ ...ORGANIZATION_DEFAULTS, name: "..." })`. */
export const ORGANIZATION_DEFAULTS: Omit<CreateOrganizationInput, "name"> = {
  connectors: [],
  workflowNames: [],
  workflows: [],
  resources: [],
  teams: [],
};

export interface OrganizationDefinition<
  Connectors extends ReadonlyArray<InstalledConnector> = ReadonlyArray<InstalledConnector>,
  Workflows extends ReadonlyArray<OrganizationWorkflow> = ReadonlyArray<OrganizationWorkflow>,
> {
  readonly _tag: "OrganizationDefinition";
  readonly name: string;
  readonly connectors: Connectors;
  readonly workflowNames: ReadonlyArray<string>;
  readonly workflows: Workflows;
  readonly resources: ReadonlyArray<OrganizationResource>;
  readonly teams: ReadonlyArray<TeamDefinition>;
  readonly teamNames: ReadonlyArray<string>;
  readonly policy: TeamPolicy;
  findTeam(name: string): Option.Option<TeamDefinition>;
}

/**
 * Declares an organization as Infrastructure as Code: its connectors, workflows, resources, and teams.
 *
 * Every organization automatically includes the default `admin` team (`ADMIN_TEAM`) with full organization capabilities.
 * Export the returned value as `organizationDefinition` so `jive-organization cicd audit` validates it.
 */
export const createOrganization = <
  const Connectors extends ReadonlyArray<InstalledConnector> = ReadonlyArray<InstalledConnector>,
  const Workflows extends ReadonlyArray<OrganizationWorkflow> = ReadonlyArray<OrganizationWorkflow>,
>(
  input: CreateOrganizationInput<Connectors, Workflows>,
): OrganizationDefinition<Connectors, Workflows> => {
  if (input.name.trim().length === 0) {
    throw new Error("An organization must declare a non-empty name.");
  }

  const connectorMounts = new Set<string>();
  for (const item of input.connectors) {
    if (connectorMounts.has(item.mount)) {
      throw new Error(`Connector mount ${JSON.stringify(item.mount)} is declared more than once.`);
    }
    connectorMounts.add(item.mount);
  }

  const derivedWorkflowNames = input.workflows.map((workflow) => workflow.name);
  const workflowNames = input.workflowNames.length > 0 ? input.workflowNames : derivedWorkflowNames;
  const seenWorkflowNames = new Set<string>();
  for (const wfName of workflowNames) {
    if (seenWorkflowNames.has(wfName)) {
      throw new Error(`Workflow ${JSON.stringify(wfName)} is declared more than once.`);
    }
    seenWorkflowNames.add(wfName);
  }
  if (input.workflowNames.length > 0 && input.workflows.length > 0) {
    const expected = new Set(input.workflowNames);
    const actual = new Set(derivedWorkflowNames);
    if (expected.size !== actual.size || [...expected].some((one) => !actual.has(one))) {
      throw new Error("`workflowNames` and `workflows` in `createOrganization(...)` must name the same workflows.");
    }
  }

  const declaredResources = flattenResourceTarget(input.resources);
  const resourceNames = new Set<string>();
  for (const resource of declaredResources) {
    if (input.connectors.length > 0 && !connectorMounts.has(resource.connector.mount)) {
      throw new Error(
        `Resource ${JSON.stringify(resource.id)} references connector mount ${JSON.stringify(resource.connector.mount)}, which is not installed in ${JSON.stringify(input.name)}.`,
      );
    }
    if (Option.isSome(resource.maybeName)) {
      if (resourceNames.has(resource.maybeName.value)) {
        throw new Error(`Resource name ${JSON.stringify(resource.maybeName.value)} is declared more than once.`);
      }
      resourceNames.add(resource.maybeName.value);
    }
  }

  const policy = createTeamPolicy(input.name, input.teams);
  for (const team of policy.teams) {
    for (const grant of team.resourceGrants) {
      if (input.connectors.length > 0 && !connectorMounts.has(grant.connectorMount)) {
        throw new Error(
          `Team ${JSON.stringify(team.name)} grants ${grant.provider}/${grant.resourceType} (${JSON.stringify(grant.instance)}) on connector mount ${JSON.stringify(grant.connectorMount)}, which is not installed in ${JSON.stringify(input.name)}.`,
        );
      }
    }
  }

  return Object.freeze({
    _tag: "OrganizationDefinition" as const,
    name: input.name,
    connectors: input.connectors,
    workflowNames: Object.freeze([...workflowNames]),
    workflows: input.workflows,
    resources: Object.freeze([...declaredResources]),
    teams: policy.teams,
    teamNames: policy.teamNames,
    policy,
    findTeam: (name: string) => Record.get(policy.teamsByName, name),
  });
};

export const isOrganizationDefinition = (value: unknown): value is OrganizationDefinition => isOrganizationDefinitionShape(value);
