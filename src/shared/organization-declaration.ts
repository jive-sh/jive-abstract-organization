import { Option, Predicate, Record } from "effect";
import { declaredObservability, type OrganizationObservabilityConfig, type SerializedObservability } from "./observability-declaration";
import { isOrganizationDefinitionShape, REPOSITORY_ID_PATTERN, TEAM_NAME_PATTERN, validateOrganizationDefinition } from "./organization-definition";
import type { ConnectionMoveSource, InstalledConnector } from "./connector-types";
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
} from "./organization-permissions";

/**
 * Declarative Infrastructure-as-Code primitives for defining a Jive organization:
 * connectors, resource providers, resource consts & groups, teams with wired permissions,
 * and `createOrganization(...)` which validates the whole declaration.
 */

export { validateOrganizationDefinition, type ResourceGrantPermission };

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

/** A connector installed in an organization, usable both in `src/index.ts` and as input to resource providers. */
export interface OrganizationConnector<Mount extends string = string> extends InstalledConnector {
  readonly _tag: "OrganizationConnector";
  readonly mount: Mount;
  /** Connector npm package name when it differs from `jive-connector-${identity.system}`. */
  readonly maybePackage: Option.Option<string>;
  /** Static environment overrides passed to the connector's Convex component (for example `{ REQUIRE_ACCOUNT_ACTIVATION: "true" }`). */
  readonly componentEnv: Readonly<Record<string, string>>;
}

/** Standard defaults for `connector({ ...CONNECTOR_SPEC_DEFAULTS, mount, identity })`. */
export const CONNECTOR_SPEC_DEFAULTS: {
  readonly requestedResources: boolean;
  readonly modelGroups: boolean;
  readonly movesFrom: ReadonlyArray<ConnectionMoveSource>;
  readonly maybePackage: Option.Option<string>;
  readonly componentEnv: Readonly<Record<string, string>>;
} = {
  requestedResources: true,
  modelGroups: false,
  movesFrom: [],
  maybePackage: Option.none(),
  componentEnv: {},
};

export type ConnectorSpecInput<Mount extends string = string> =
  | (InstalledConnector & { readonly mount: Mount })
  | (InstalledConnector & {
      readonly mount: Mount;
      readonly maybePackage: Option.Option<string>;
      readonly componentEnv: Readonly<Record<string, string>>;
    });

/** Declares an installed connector const for wiring into resource providers and `createOrganization`. */
export const connector = <const Mount extends string>(spec: ConnectorSpecInput<Mount>): OrganizationConnector<Mount> => {
  if (spec.mount.trim().length === 0) {
    throw new Error("A connector must declare a non-empty mount name.");
  }
  const maybePackage = "maybePackage" in spec ? spec.maybePackage : Option.none<string>();
  const componentEnv = "componentEnv" in spec ? Object.freeze({ ...spec.componentEnv }) : Object.freeze({});
  return Object.freeze({
    mount: spec.mount,
    identity: spec.identity,
    requestedResources: spec.requestedResources,
    modelGroups: spec.modelGroups,
    movesFrom: spec.movesFrom,
    maybePackage,
    componentEnv,
    _tag: "OrganizationConnector" as const,
  });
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

export interface OrganizationFeedbackRetraction {
  readonly endState: string;
  readonly keepWhenEndedAs: ReadonlyArray<string>;
  readonly changesThatStay: Readonly<Record<string, string>>;
}

export interface OrganizationFeedbackConfig {
  readonly workflow: string;
  readonly textFile: string;
  readonly earlierTriesFile: string;
  readonly maybeRetraction: Option.Option<OrganizationFeedbackRetraction>;
}

export const ORGANIZATION_FEEDBACK_DEFAULTS: Omit<OrganizationFeedbackConfig, "workflow"> = {
  textFile: "item.md",
  earlierTriesFile: "earlier-tries.md",
  maybeRetraction: Option.none(),
};

export interface OrganizationWorkersConfig {
  readonly workWorkflows: ReadonlyArray<string>;
  readonly intakeWorkflows: ReadonlyArray<string>;
  readonly workerModelResources: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly requirePackageVersionFor: ReadonlyArray<string>;
  readonly maybeWorkerScopedPool: Option.Option<string>;
  readonly maybeFeedback: Option.Option<OrganizationFeedbackConfig>;
}

export const ORGANIZATION_WORKERS_DEFAULTS: OrganizationWorkersConfig = {
  workWorkflows: [],
  intakeWorkflows: [],
  workerModelResources: {},
  requirePackageVersionFor: [],
  maybeWorkerScopedPool: Option.none(),
  maybeFeedback: Option.none(),
};

export interface OrganizationComputeConfig {
  readonly mount: string;
  readonly system: string;
  readonly maybeWorkerScopedPool: Option.Option<string>;
  readonly launcher: boolean;
}

export const ORGANIZATION_COMPUTE_DEFAULTS: Pick<OrganizationComputeConfig, "maybeWorkerScopedPool" | "launcher"> = {
  maybeWorkerScopedPool: Option.none(),
  launcher: false,
};

export interface OrganizationRepositoryAccountsConfig {
  readonly additionalAccountMounts: ReadonlyArray<string>;
}

export const ORGANIZATION_REPOSITORY_ACCOUNTS_DEFAULTS: OrganizationRepositoryAccountsConfig = {
  additionalAccountMounts: [],
};

export interface OrganizationDependenciesConfig {
  readonly checkWriteAccess: boolean;
  readonly trackedLockAdd: boolean;
  readonly verifyPublicSourceHead: boolean;
  readonly maybeInstallBlocked: Option.Option<string>;
}

export const ORGANIZATION_DEPENDENCIES_DEFAULTS: OrganizationDependenciesConfig = {
  checkWriteAccess: false,
  trackedLockAdd: false,
  verifyPublicSourceHead: false,
  maybeInstallBlocked: Option.none(),
};

/** Optional org-specific backend modules copied alongside generated platform modules during `jive-organization cicd build`. */
export interface OrganizationExtensionsConfig {
  /** Directory relative to the organization repo root containing custom Convex modules (e.g. `"src/extensions"`). */
  readonly directory: string;
  /** Optional module inside `directory` (e.g. `"./extraTables"`) exporting `extraTables` merged into generated `schema.ts`. */
  readonly maybeExtraTablesModule: Option.Option<string>;
  /** Optional module inside `directory` (e.g. `"./extraHttp"`) exporting `installExtraHttp(http)` mounted in generated `http.ts`. */
  readonly maybeExtraHttpModule: Option.Option<string>;
  /** Generated module base names (without `.ts`, e.g. `"workers"`) replaced by a file of the same name in `directory`. */
  readonly overrideModules: ReadonlyArray<string>;
}

export const ORGANIZATION_EXTENSIONS_DEFAULTS: Omit<OrganizationExtensionsConfig, "directory"> = {
  maybeExtraTablesModule: Option.none(),
  maybeExtraHttpModule: Option.none(),
  overrideModules: [],
};

/**
 * Caller category evaluated by declarative 2FA rules.
 *
 * TODO(ci-2fa): CI action 2FA config will likely integrate with GitHub Actions human approvals / environments.
 */
export type TwoFactorActor = "human" | "agent";

/** Resource action entry accepted by `require2FA(...)` (from `provider.permissions.<type>.<perm>(target)` or `provider.grant(target, [...])`). */
export type TwoFactorActionEntry = ResourceGrantPermission | ReadonlyArray<ResourceGrantPermission>;

/**
 * Actor-grouped input for `require2FA(...)`.
 *
 * TODO(ci-2fa): CI action 2FA config will likely integrate with GitHub Actions human approvals / environments.
 */
export interface RequireTwoFactorInput {
  /** Resource provider actions requiring 2FA approval when triggered by a human (`connectors:on`, `connectors:call`). */
  readonly human: ReadonlyArray<TwoFactorActionEntry>;
  /** Resource provider actions requiring 2FA approval when triggered by an agent/workflow (`workflows:callResource`, `workers:resourceCall`). */
  readonly agent: ReadonlyArray<TwoFactorActionEntry>;
  // TODO(ci-2fa): ci: ReadonlyArray<TwoFactorActionEntry>; (GitHub Actions human approvals / environments)
  /** Optional restriction to specific connector function/operation names; none guards all actions for the listed permissions. */
  readonly maybeFunctions: Option.Option<ReadonlyArray<string>>;
  /** Optional human-readable description shown on 2FA approval prompts. */
  readonly maybeDescription: Option.Option<string>;
}

/**
 * Standard defaults for `require2FA({ ...REQUIRE_2FA_DEFAULTS, human: [...], agent: [...] })`.
 *
 * TODO(ci-2fa): CI action 2FA config will likely integrate with GitHub Actions human approvals / environments.
 */
export const REQUIRE_2FA_DEFAULTS: RequireTwoFactorInput = {
  human: [],
  agent: [],
  // TODO(ci-2fa): ci: [],
  maybeFunctions: Option.none(),
  maybeDescription: Option.none(),
};

/** A declarative rule requiring 2FA approval before a resource provider action executes. */
export interface ResourceTwoFactorRule {
  readonly _tag: "ResourceTwoFactorRule";
  readonly provider: string;
  readonly resourceType: string;
  /** Resource module name on the connector (e.g. `"repositories"`, `"workers"`). */
  readonly module: string;
  /** Installed connector mount name (e.g. `"github"`, `"computeDigitalOcean"`). */
  readonly connectorMount: string;
  /** Canonical resource instance ID (e.g. `"jive-sh/organization"`, or `"*"`). */
  readonly instance: string;
  readonly maybeImmutableId: Option.Option<string>;
  readonly maybeResourceName: Option.Option<string>;
  readonly permissions: ReadonlyArray<string>;
  readonly maybeFunctions: Option.Option<ReadonlyArray<string>>;
  readonly human: boolean;
  readonly agent: boolean;
  // TODO(ci-2fa): CI action 2FA config will likely integrate with GitHub Actions human approvals / environments.
  readonly maybeDescription: Option.Option<string>;
}

export type TwoFactorRuleEntry = ResourceTwoFactorRule | ReadonlyArray<ResourceTwoFactorRule>;

const flattenTwoFactorActionEntries = (entries: ReadonlyArray<TwoFactorActionEntry>): ReadonlyArray<ResourceGrantPermission> => {
  const flat: Array<ResourceGrantPermission> = [];
  for (const entry of entries) {
    if (isReadonlyArray(entry)) flat.push(...entry);
    else flat.push(entry);
  }
  return flat;
};

const flattenTwoFactorRuleEntries = (entries: ReadonlyArray<TwoFactorRuleEntry>): ReadonlyArray<ResourceTwoFactorRule> => {
  const flat: Array<ResourceTwoFactorRule> = [];
  for (const entry of entries) {
    if (isReadonlyArray(entry)) flat.push(...entry);
    else flat.push(entry);
  }
  return flat;
};

interface TargetPermissionActors {
  readonly provider: string;
  readonly resourceType: string;
  readonly module: string;
  readonly connectorMount: string;
  readonly instance: string;
  readonly maybeImmutableId: Option.Option<string>;
  maybeResourceName: Option.Option<string>;
  readonly permissions: Map<string, { human: boolean; agent: boolean }>;
}

/**
 * Declares resource provider actions that require 2FA approval before executing, grouped by caller category (`human`
 * vs `agent`). Pass resource permission grants produced by `provider.permissions.<type>.<perm>(target)` or
 * `provider.grant(target, [...])`.
 */
export const require2FA = (input: RequireTwoFactorInput = REQUIRE_2FA_DEFAULTS): ReadonlyArray<ResourceTwoFactorRule> => {
  const maybeFunctions = Option.map(input.maybeFunctions, (fns): ReadonlyArray<string> => {
    const unique = [...new Set(fns)];
    if (unique.length === 0) {
      throw new Error("`maybeFunctions` in `require2FA(...)` must name at least one function.");
    }
    for (const fn of unique) {
      if (fn.trim().length === 0 || fn !== fn.trim()) {
        throw new Error(`Invalid function name ${JSON.stringify(fn)} in \`require2FA(...)\`.`);
      }
    }
    return Object.freeze(unique.sort());
  });

  const humanGrants = flattenTwoFactorActionEntries(input.human);
  const agentGrants = flattenTwoFactorActionEntries(input.agent);
  if (humanGrants.length === 0 && agentGrants.length === 0) {
    return Object.freeze([]);
  }

  const byTarget = new Map<string, TargetPermissionActors>();
  const recordGrants = (grants: ReadonlyArray<ResourceGrantPermission>, actor: TwoFactorActor): void => {
    for (const grant of grants) {
      const immutableId = Option.getOrElse(grant.maybeImmutableId, () => "");
      const key = JSON.stringify([grant.provider, grant.resourceType, grant.connectorMount, grant.instance, immutableId]);
      const maybeTarget = Option.fromUndefinedOr(byTarget.get(key));
      const target: TargetPermissionActors = Option.match(maybeTarget, {
        onNone: () => {
          const created: TargetPermissionActors = {
            provider: grant.provider,
            resourceType: grant.resourceType,
            module: grant.module,
            connectorMount: grant.connectorMount,
            instance: grant.instance,
            maybeImmutableId: grant.maybeImmutableId,
            maybeResourceName: grant.maybeResourceName,
            permissions: new Map(),
          };
          byTarget.set(key, created);
          return created;
        },
        onSome: (existing) => {
          existing.maybeResourceName = Option.orElse(existing.maybeResourceName, () => grant.maybeResourceName);
          return existing;
        },
      });
      for (const perm of grant.permissions) {
        const maybeFlags = Option.fromUndefinedOr(target.permissions.get(perm));
        if (Option.isNone(maybeFlags)) {
          target.permissions.set(perm, { human: actor === "human", agent: actor === "agent" });
        } else {
          if (actor === "human") maybeFlags.value.human = true;
          if (actor === "agent") maybeFlags.value.agent = true;
        }
      }
    }
  };

  recordGrants(humanGrants, "human");
  recordGrants(agentGrants, "agent");

  const rules: Array<ResourceTwoFactorRule> = [];
  for (const target of byTarget.values()) {
    const bothPerms: Array<string> = [];
    const humanOnlyPerms: Array<string> = [];
    const agentOnlyPerms: Array<string> = [];
    for (const [perm, flags] of target.permissions.entries()) {
      if (flags.human && flags.agent) bothPerms.push(perm);
      else if (flags.human) humanOnlyPerms.push(perm);
      else if (flags.agent) agentOnlyPerms.push(perm);
    }
    const grouped: ReadonlyArray<{ readonly human: boolean; readonly agent: boolean; readonly perms: ReadonlyArray<string> }> = [
      { human: true, agent: true, perms: bothPerms },
      { human: true, agent: false, perms: humanOnlyPerms },
      { human: false, agent: true, perms: agentOnlyPerms },
    ];
    for (const group of grouped) {
      if (group.perms.length === 0) continue;
      rules.push(
        Object.freeze({
          _tag: "ResourceTwoFactorRule" as const,
          provider: target.provider,
          resourceType: target.resourceType,
          module: target.module,
          connectorMount: target.connectorMount,
          instance: target.instance,
          maybeImmutableId: target.maybeImmutableId,
          maybeResourceName: target.maybeResourceName,
          permissions: Object.freeze([...group.perms].sort()),
          maybeFunctions,
          human: group.human,
          agent: group.agent,
          maybeDescription: input.maybeDescription,
        }),
      );
    }
  }
  return Object.freeze(rules);
};

/** Serializable 2FA policy passed into organization Convex function modules (`connectors`, `workflows`, `twoFactor`). */
export interface TwoFactorPolicy {
  readonly _tag: "TwoFactorPolicy";
  readonly organization: string;
  readonly rules: ReadonlyArray<ResourceTwoFactorRule>;
}

export const createTwoFactorPolicy = (organization: string, rules: ReadonlyArray<TwoFactorRuleEntry> = []): TwoFactorPolicy => {
  const flat = flattenTwoFactorRuleEntries(rules);
  for (const rule of flat) {
    if (!rule.human && !rule.agent) {
      throw new Error(
        `2FA rule on ${rule.provider}/${rule.resourceType} (${JSON.stringify(rule.instance)}) must enable at least one of \`human\` or \`agent\`.`,
      );
    }
    if (rule.permissions.length === 0) {
      throw new Error(`2FA rule on ${rule.provider}/${rule.resourceType} (${JSON.stringify(rule.instance)}) must name at least one permission.`);
    }
  }
  return Object.freeze({
    _tag: "TwoFactorPolicy" as const,
    organization,
    rules: Object.freeze([...flat]),
  });
};

export type ResourceGrantEntry = ResourceGrantPermission | ReadonlyArray<ResourceGrantPermission>;

export interface ConnectorResourceGrantInput {
  readonly connector: OrganizationConnector | string;
  readonly provider: string;
  readonly resourceType: string;
  readonly module: string;
  readonly instance: string;
  readonly maybeImmutableId: Option.Option<string>;
  readonly permissions: ReadonlyArray<string>;
}

/**
 * Declares a resource permission grant directly against an installed connector mount (useful for wildcard or
 * provider-agnostic rules alongside typed `provider.grant(...)` / `provider.permissions.*` grants).
 */
export const connectorResourceGrant = (input: ConnectorResourceGrantInput): ResourceGrantPermission => {
  const connectorMount = typeof input.connector === "string" ? input.connector : input.connector.mount;
  if (connectorMount.trim().length === 0) {
    throw new Error("A connector resource grant must name a non-empty connector mount.");
  }
  if (input.resourceType.trim().length === 0) {
    throw new Error(`A connector resource grant on ${JSON.stringify(connectorMount)} must name a resourceType.`);
  }
  if (input.instance.trim().length === 0) {
    throw new Error(`A connector resource grant on ${JSON.stringify(connectorMount)}/${JSON.stringify(input.resourceType)} must name an instance.`);
  }
  if (input.instance === "*" && Option.isSome(input.maybeImmutableId)) {
    throw new Error(`Wildcard grant "*" for ${connectorMount}/${input.resourceType} cannot specify an immutableId.`);
  }
  const unique = [...new Set(input.permissions.filter((perm) => perm.trim().length > 0))].sort();
  if (unique.length === 0) {
    throw new Error(`At least one permission must be granted on ${connectorMount}/${input.resourceType} ${JSON.stringify(input.instance)}.`);
  }
  return Object.freeze({
    kind: "resource" as const,
    provider: input.provider,
    resourceType: input.resourceType,
    module: input.module,
    connectorMount,
    instance: input.instance,
    maybeImmutableId: input.maybeImmutableId,
    maybeResourceName: Option.none(),
    permissions: Object.freeze(unique),
  });
};

export type RepositoryGrantScope = "deploy" | "ci";

export interface DefineRepositoryGrantsInput {
  /** Immutable GitHub repository ID (numeric string, e.g. `"1518534141"`). */
  readonly repositoryId: string;
  /** Optional human-readable repository label (e.g. `"jive-sh/edge"`). */
  readonly maybeRepository: Option.Option<string>;
  /** `"deploy"` admits verified deploy jobs (`pipelineJobOf`); `"ci"` admits non-deploy shared-pipeline CI jobs (`pipelineCiJobOf`). */
  readonly scope: RepositoryGrantScope;
  /** Optional GitHub Actions environment restriction (only valid when `scope === "deploy"`). */
  readonly maybeEnvironment: Option.Option<string>;
  /** Resource permissions from `provider.permissions.*`, `provider.grant(...)`, or `connectorResourceGrant(...)`. */
  readonly permissions: ReadonlyArray<ResourceGrantEntry>;
}

export const REPOSITORY_GRANTS_DEFAULTS: Pick<DefineRepositoryGrantsInput, "maybeRepository" | "scope" | "maybeEnvironment"> = {
  maybeRepository: Option.none(),
  scope: "deploy",
  maybeEnvironment: Option.none(),
};

/** Declarative CI/deploy repository resource permissions evaluated in organization code (never synced to connectors). */
export interface RepositoryGrantRule {
  readonly _tag: "RepositoryGrantRule";
  readonly repositoryId: string;
  readonly maybeRepository: Option.Option<string>;
  readonly scope: RepositoryGrantScope;
  readonly maybeEnvironment: Option.Option<string>;
  readonly resourceGrants: ReadonlyArray<ResourceGrantPermission>;
}

export interface DefineWorkflowGrantsInput {
  readonly workflow: string;
  readonly permissions: ReadonlyArray<ResourceGrantEntry>;
}

/** Declarative workflow resource permissions evaluated in organization code (never synced to connectors). */
export interface WorkflowGrantRule {
  readonly _tag: "WorkflowGrantRule";
  readonly workflow: string;
  readonly resourceGrants: ReadonlyArray<ResourceGrantPermission>;
}

const flattenResourceGrantEntries = (entries: ReadonlyArray<ResourceGrantEntry>): ReadonlyArray<ResourceGrantPermission> => {
  const flat: Array<ResourceGrantPermission> = [];
  for (const entry of entries) {
    if (isReadonlyArray(entry)) flat.push(...entry);
    else flat.push(entry);
  }
  return flat;
};

/** Declares connector resource permissions for one repository's deploy jobs (`scope: "deploy"`) or narrow CI jobs (`scope: "ci"`). */
export const defineRepositoryGrants = (input: DefineRepositoryGrantsInput): RepositoryGrantRule => {
  if (!REPOSITORY_ID_PATTERN.test(input.repositoryId)) {
    throw new Error(`Invalid repositoryId ${JSON.stringify(input.repositoryId)}: expected a numeric GitHub repository ID.`);
  }
  if (input.scope === "ci" && Option.isSome(input.maybeEnvironment)) {
    throw new Error(`Repository grant rule for ${JSON.stringify(input.repositoryId)} with scope "ci" cannot specify an environment.`);
  }
  if (Option.exists(input.maybeEnvironment, (env) => env.trim().length === 0 || env !== env.trim())) {
    throw new Error(`Invalid environment on repository grant rule for ${JSON.stringify(input.repositoryId)}.`);
  }
  return Object.freeze({
    _tag: "RepositoryGrantRule" as const,
    repositoryId: input.repositoryId,
    maybeRepository: input.maybeRepository,
    scope: input.scope,
    maybeEnvironment: input.maybeEnvironment,
    resourceGrants: Object.freeze(mergeResourceGrants(flattenResourceGrantEntries(input.permissions))),
  });
};

/** Declares connector resource permissions for a named workflow, evaluated in organization code. */
export const defineWorkflowGrants = (input: DefineWorkflowGrantsInput): WorkflowGrantRule => {
  if (input.workflow.trim().length === 0 || input.workflow !== input.workflow.trim()) {
    throw new Error(`Invalid workflow name ${JSON.stringify(input.workflow)} in \`defineWorkflowGrants(...)\`.`);
  }
  return Object.freeze({
    _tag: "WorkflowGrantRule" as const,
    workflow: input.workflow,
    resourceGrants: Object.freeze(mergeResourceGrants(flattenResourceGrantEntries(input.permissions))),
  });
};

/**
 * Immutable in-code authorization policy compiled from `createOrganization(...)`.
 *
 * Evaluated directly in organization Convex actions/queries with zero connector-side `grants` tables: human team
 * memberships are read from `organizationTeamMemberships`, while repository deploy/CI grants, workflow grants, and
 * declared resource immutable IDs live in code here.
 */
export interface OrganizationAuthzPolicy {
  readonly _tag: "OrganizationAuthzPolicy";
  readonly organization: string;
  readonly teamPolicy: TeamPolicy;
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
  readonly repositoryGrants: ReadonlyArray<RepositoryGrantRule>;
  readonly workflowGrants: ReadonlyArray<WorkflowGrantRule>;
}

export const ORGANIZATION_AUTHZ_POLICY_DEFAULTS: {
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
  readonly repositoryGrants: ReadonlyArray<RepositoryGrantRule>;
  readonly workflowGrants: ReadonlyArray<WorkflowGrantRule>;
} = {
  declaredResources: [],
  repositoryGrants: [],
  workflowGrants: [],
};

export const createOrganizationAuthzPolicy = (input: {
  readonly organization: string;
  readonly teamPolicy: TeamPolicy;
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
  readonly repositoryGrants: ReadonlyArray<RepositoryGrantRule>;
  readonly workflowGrants: ReadonlyArray<WorkflowGrantRule>;
}): OrganizationAuthzPolicy =>
  Object.freeze({
    _tag: "OrganizationAuthzPolicy" as const,
    organization: input.organization,
    teamPolicy: input.teamPolicy,
    declaredResources: Object.freeze([...input.declaredResources]),
    repositoryGrants: Object.freeze([...input.repositoryGrants]),
    workflowGrants: Object.freeze([...input.workflowGrants]),
  });

export interface CreateOrganizationInput<
  Connectors extends ReadonlyArray<InstalledConnector> = ReadonlyArray<InstalledConnector>,
  Workflows extends ReadonlyArray<OrganizationWorkflow> = ReadonlyArray<OrganizationWorkflow>,
> {
  readonly name: string;
  readonly connectors: Connectors;
  readonly workflowNames: ReadonlyArray<string>;
  readonly workflows: Workflows;
  readonly resources: ReadonlyArray<OrganizationResource | OrganizationResourceGroup>;
  readonly maybeObservability: Option.Option<OrganizationObservabilityConfig>;
  readonly teams: ReadonlyArray<TeamDefinition>;
  readonly repositoryGrants: ReadonlyArray<RepositoryGrantRule>;
  readonly workflowGrants: ReadonlyArray<WorkflowGrantRule>;
  readonly twoFactor: ReadonlyArray<TwoFactorRuleEntry>;
  readonly maybeWorkers: Option.Option<OrganizationWorkersConfig>;
  readonly maybeCompute: Option.Option<OrganizationComputeConfig>;
  readonly maybeRepositoryAccounts: Option.Option<OrganizationRepositoryAccountsConfig>;
  readonly maybeDependencies: Option.Option<OrganizationDependenciesConfig>;
  readonly comments: boolean;
  readonly proposals: boolean;
  readonly maybeExtensions: Option.Option<OrganizationExtensionsConfig>;
}

/** Empty defaults for `createOrganization({ ...ORGANIZATION_DEFAULTS, name: "..." })`. */
export const ORGANIZATION_DEFAULTS: Omit<CreateOrganizationInput, "name"> = {
  connectors: [],
  workflowNames: [],
  workflows: [],
  resources: [],
  maybeObservability: Option.none(),
  teams: [],
  repositoryGrants: [],
  workflowGrants: [],
  twoFactor: require2FA(REQUIRE_2FA_DEFAULTS),
  maybeWorkers: Option.none(),
  maybeCompute: Option.none(),
  maybeRepositoryAccounts: Option.none(),
  maybeDependencies: Option.none(),
  comments: false,
  proposals: false,
  maybeExtensions: Option.none(),
};

export interface OrganizationDefinition<
  Connectors extends ReadonlyArray<InstalledConnector> = ReadonlyArray<InstalledConnector>,
  Workflows extends ReadonlyArray<OrganizationWorkflow> = ReadonlyArray<OrganizationWorkflow>,
> {
  readonly _tag: "OrganizationDefinition";
  readonly name: string;
  readonly maybeObservability: Option.Option<OrganizationObservabilityConfig>;
  readonly connectors: Connectors;
  readonly workflowNames: ReadonlyArray<string>;
  readonly workflows: Workflows;
  readonly resources: ReadonlyArray<OrganizationResource>;
  readonly teams: ReadonlyArray<TeamDefinition>;
  readonly teamNames: ReadonlyArray<string>;
  readonly policy: TeamPolicy;
  readonly repositoryGrants: ReadonlyArray<RepositoryGrantRule>;
  readonly workflowGrants: ReadonlyArray<WorkflowGrantRule>;
  readonly authzPolicy: OrganizationAuthzPolicy;
  readonly twoFactorRules: ReadonlyArray<ResourceTwoFactorRule>;
  readonly twoFactorPolicy: TwoFactorPolicy;
  readonly maybeWorkers: Option.Option<OrganizationWorkersConfig>;
  readonly maybeCompute: Option.Option<OrganizationComputeConfig>;
  readonly maybeRepositoryAccounts: Option.Option<OrganizationRepositoryAccountsConfig>;
  readonly maybeDependencies: Option.Option<OrganizationDependenciesConfig>;
  readonly comments: boolean;
  readonly proposals: boolean;
  readonly maybeExtensions: Option.Option<OrganizationExtensionsConfig>;
  findTeam(name: string): Option.Option<TeamDefinition>;
}

/**
 * Declares an organization as Infrastructure as Code: its connectors, workflows, resources, teams, and 2FA rules.
 *
 * Every organization automatically includes the default `admin` team (`ADMIN_TEAM`) with full organization capabilities.
 * Export the returned value as `organizationDefinition` so `jive-organization cicd audit` validates it.
 */
export const createOrganization = <
  const Connectors extends ReadonlyArray<InstalledConnector> = ReadonlyArray<InstalledConnector>,
  const Workflows extends ReadonlyArray<OrganizationWorkflow> = ReadonlyArray<OrganizationWorkflow>,
>(
  input: CreateOrganizationInput<Connectors, Workflows> | Omit<CreateOrganizationInput<Connectors, Workflows>, "maybeObservability">,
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

  const repositoryGrants = Object.freeze([...input.repositoryGrants]);
  for (const rule of repositoryGrants) {
    for (const grant of rule.resourceGrants) {
      if (input.connectors.length > 0 && !connectorMounts.has(grant.connectorMount)) {
        throw new Error(
          `Repository grant rule for ${JSON.stringify(rule.repositoryId)} grants ${grant.provider}/${grant.resourceType} (${JSON.stringify(grant.instance)}) on connector mount ${JSON.stringify(grant.connectorMount)}, which is not installed in ${JSON.stringify(input.name)}.`,
        );
      }
    }
  }

  const workflowGrants = Object.freeze([...input.workflowGrants]);
  for (const rule of workflowGrants) {
    for (const grant of rule.resourceGrants) {
      if (input.connectors.length > 0 && !connectorMounts.has(grant.connectorMount)) {
        throw new Error(
          `Workflow grant rule for ${JSON.stringify(rule.workflow)} grants ${grant.provider}/${grant.resourceType} (${JSON.stringify(grant.instance)}) on connector mount ${JSON.stringify(grant.connectorMount)}, which is not installed in ${JSON.stringify(input.name)}.`,
        );
      }
    }
  }

  const authzPolicy = createOrganizationAuthzPolicy({
    organization: input.name,
    teamPolicy: policy,
    declaredResources,
    repositoryGrants,
    workflowGrants,
  });

  const twoFactorPolicy = createTwoFactorPolicy(input.name, input.twoFactor);
  for (const rule of twoFactorPolicy.rules) {
    if (input.connectors.length > 0 && !connectorMounts.has(rule.connectorMount)) {
      throw new Error(
        `2FA rule on ${rule.provider}/${rule.resourceType} (${JSON.stringify(rule.instance)}) references connector mount ${JSON.stringify(rule.connectorMount)}, which is not installed in ${JSON.stringify(input.name)}.`,
      );
    }
  }

  return Object.freeze({
    _tag: "OrganizationDefinition" as const,
    name: input.name,
    maybeObservability: "maybeObservability" in input ? declaredObservability(input.maybeObservability) : Option.none(),
    connectors: input.connectors,
    workflowNames: Object.freeze([...workflowNames]),
    workflows: input.workflows,
    resources: Object.freeze([...declaredResources]),
    teams: policy.teams,
    teamNames: policy.teamNames,
    policy,
    repositoryGrants,
    workflowGrants,
    authzPolicy,
    twoFactorRules: twoFactorPolicy.rules,
    twoFactorPolicy,
    maybeWorkers: input.maybeWorkers,
    maybeCompute: input.maybeCompute,
    maybeRepositoryAccounts: input.maybeRepositoryAccounts,
    maybeDependencies: input.maybeDependencies,
    comments: input.comments,
    proposals: input.proposals,
    maybeExtensions: input.maybeExtensions,
    findTeam: (name: string) => Record.get(policy.teamsByName, name),
  });
};

export interface SerializedDeclaredResource {
  readonly provider: string;
  readonly resourceType: string;
  readonly module: string;
  readonly connectorMount: string;
  readonly id: string;
  readonly immutableId: string;
  readonly hasImmutableId: boolean;
  readonly name: string;
  readonly hasName: boolean;
  readonly availablePermissions: ReadonlyArray<string>;
}

export interface SerializedResourceGrant {
  readonly provider: string;
  readonly resourceType: string;
  readonly module: string;
  readonly connectorMount: string;
  readonly instance: string;
  readonly immutableId: string;
  readonly hasImmutableId: boolean;
  readonly resourceName: string;
  readonly hasResourceName: boolean;
  readonly permissions: ReadonlyArray<string>;
}

export interface SerializedTeamDefinition {
  readonly name: string;
  readonly description: string;
  readonly hasDescription: boolean;
  readonly capabilities: ReadonlyArray<OrgCapability>;
  readonly passkeys: ReadonlyArray<PasskeyPermission>;
  readonly resourceGrants: ReadonlyArray<SerializedResourceGrant>;
}

export interface SerializedTwoFactorRule {
  readonly provider: string;
  readonly resourceType: string;
  readonly module: string;
  readonly connectorMount: string;
  readonly instance: string;
  readonly immutableId: string;
  readonly hasImmutableId: boolean;
  readonly resourceName: string;
  readonly hasResourceName: boolean;
  readonly permissions: ReadonlyArray<string>;
  readonly functions: ReadonlyArray<string>;
  readonly hasFunctions: boolean;
  readonly human: boolean;
  readonly agent: boolean;
  readonly description: string;
  readonly hasDescription: boolean;
}

export interface SerializedRepositoryGrantRule {
  readonly repositoryId: string;
  readonly repository: string;
  readonly hasRepository: boolean;
  readonly scope: RepositoryGrantScope;
  readonly environment: string;
  readonly hasEnvironment: boolean;
  readonly resourceGrants: ReadonlyArray<SerializedResourceGrant>;
}

export interface SerializedWorkflowGrantRule {
  readonly workflow: string;
  readonly resourceGrants: ReadonlyArray<SerializedResourceGrant>;
}

export interface SerializedOrganizationSnapshot extends SerializedObservability {
  readonly name: string;
  readonly workflowNames: ReadonlyArray<string>;
  readonly resources: ReadonlyArray<SerializedDeclaredResource>;
  readonly teams: ReadonlyArray<SerializedTeamDefinition>;
  readonly repositoryGrants: ReadonlyArray<SerializedRepositoryGrantRule>;
  readonly workflowGrants: ReadonlyArray<SerializedWorkflowGrantRule>;
  readonly twoFactorRules: ReadonlyArray<SerializedTwoFactorRule>;
}

/**
 * Reconstructs an `OrganizationDefinition` inside generated Convex code (`dist/convex/organizationDefinition.ts`)
 * from build-time serialized metadata plus the runtime connector and workflow arrays, so generated Convex code never
 * needs to import the organization's Node/Bun entrypoint (`src/index.ts`).
 */
export const hydrateOrganizationDefinition = (input: {
  readonly snapshot: SerializedOrganizationSnapshot;
  readonly connectors: ReadonlyArray<InstalledConnector>;
  readonly workflows: ReadonlyArray<OrganizationWorkflow>;
}): OrganizationDefinition => {
  const connectorsByMount = new Map<string, OrganizationConnector>();
  for (const item of input.connectors) {
    connectorsByMount.set(item.mount, connector(item));
  }
  const resources: ReadonlyArray<OrganizationResource> = input.snapshot.resources.map((item) => {
    const maybeConnector = Option.fromUndefinedOr(connectorsByMount.get(item.connectorMount));
    if (Option.isNone(maybeConnector)) {
      throw new Error(`Declared resource ${JSON.stringify(item.id)} references unknown connector mount ${JSON.stringify(item.connectorMount)}.`);
    }
    return Object.freeze({
      _tag: "OrganizationResource" as const,
      provider: item.provider,
      resourceType: item.resourceType,
      module: item.module,
      connector: maybeConnector.value,
      id: item.id,
      maybeImmutableId: item.hasImmutableId ? Option.some(item.immutableId) : Option.none(),
      maybeName: item.hasName ? Option.some(item.name) : Option.none(),
      availablePermissions: Object.freeze([...item.availablePermissions]),
    });
  });
  const hydrateGrant = (grant: SerializedResourceGrant): ResourceGrantPermission =>
    Object.freeze({
      kind: "resource" as const,
      provider: grant.provider,
      resourceType: grant.resourceType,
      module: grant.module,
      connectorMount: grant.connectorMount,
      instance: grant.instance,
      maybeImmutableId: grant.hasImmutableId ? Option.some(grant.immutableId) : Option.none(),
      maybeResourceName: grant.hasResourceName ? Option.some(grant.resourceName) : Option.none(),
      permissions: Object.freeze([...grant.permissions]),
    });
  const teams: ReadonlyArray<TeamDefinition> = input.snapshot.teams.map((item) =>
    Object.freeze({
      _tag: "TeamDefinition" as const,
      name: item.name,
      maybeDescription: item.hasDescription ? Option.some(item.description) : Option.none(),
      capabilities: Object.freeze([...item.capabilities]),
      passkeys: Object.freeze(item.passkeys.map((passkey) => Object.freeze({ ...passkey }))),
      resourceGrants: Object.freeze(item.resourceGrants.map(hydrateGrant)),
    }),
  );
  const repositoryGrants: ReadonlyArray<RepositoryGrantRule> = input.snapshot.repositoryGrants.map((rule) =>
    Object.freeze({
      _tag: "RepositoryGrantRule" as const,
      repositoryId: rule.repositoryId,
      maybeRepository: rule.hasRepository ? Option.some(rule.repository) : Option.none(),
      scope: rule.scope,
      maybeEnvironment: rule.hasEnvironment ? Option.some(rule.environment) : Option.none(),
      resourceGrants: Object.freeze(rule.resourceGrants.map(hydrateGrant)),
    }),
  );
  const workflowGrants: ReadonlyArray<WorkflowGrantRule> = input.snapshot.workflowGrants.map((rule) =>
    Object.freeze({
      _tag: "WorkflowGrantRule" as const,
      workflow: rule.workflow,
      resourceGrants: Object.freeze(rule.resourceGrants.map(hydrateGrant)),
    }),
  );
  const twoFactorRules: ReadonlyArray<ResourceTwoFactorRule> = input.snapshot.twoFactorRules.map((rule) =>
    Object.freeze({
      _tag: "ResourceTwoFactorRule" as const,
      provider: rule.provider,
      resourceType: rule.resourceType,
      module: rule.module,
      connectorMount: rule.connectorMount,
      instance: rule.instance,
      maybeImmutableId: rule.hasImmutableId ? Option.some(rule.immutableId) : Option.none(),
      maybeResourceName: rule.hasResourceName ? Option.some(rule.resourceName) : Option.none(),
      permissions: Object.freeze([...rule.permissions]),
      maybeFunctions: rule.hasFunctions ? Option.some(Object.freeze([...rule.functions])) : Option.none(),
      human: rule.human,
      agent: rule.agent,
      maybeDescription: rule.hasDescription ? Option.some(rule.description) : Option.none(),
    }),
  );
  return createOrganization({
    ...ORGANIZATION_DEFAULTS,
    name: input.snapshot.name,
    maybeObservability: Option.fromUndefinedOr(input.snapshot.observability),
    connectors: input.connectors,
    workflowNames: input.snapshot.workflowNames,
    workflows: input.workflows,
    resources,
    teams,
    repositoryGrants,
    workflowGrants,
    twoFactor: twoFactorRules,
  });
};

export const isOrganizationDefinition = (value: unknown): value is OrganizationDefinition => isOrganizationDefinitionShape(value);
