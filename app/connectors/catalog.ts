import type { OrganizationWorkflow } from "@jive-sh/workflow-platform";
import { v, type Infer } from "convex/values";
import { Array, Option, Record, Result, Schema } from "effect";
import { sourceRepositoryOf } from "../dependencies/source-repository";
import type { OrganizationResource } from "../teams/index";
import { nameConnections, type CliState, type NamedConnection } from "./cli-state";
import { providerSchemaValidator, type ConnectorProviderSchema } from "./cli-tables";
import { findComponentFunction } from "./component-function";
import {
  canonicalConnectionIdOf,
  connectDeclarationValidator,
  connectOptionValidator,
  NO_SIGN_IN,
  readConnectOptions,
  singleDeclarationOf,
  type ConnectOption,
} from "./connect-declaration";
import { ListedConnection, ProvidedTypesWithPermissions, type ProvidedTypes } from "./connection-answers";
import type { InstalledConnector, InventoryReader } from "./inventory";
import type { Repository } from "./repository-accounts";
import { neededByResource, neededForByResource, usedByConnection, type ConnectionUsageTarget, type NeededBy } from "./usage";

export const requestedResourceValidator = v.object({
  provider: v.string(),
  resourceType: v.string(),
});

export const discoveredConnectionValidator = v.object({
  ref: v.string(),
  connector: v.string(),
  id: v.string(),
  canonicalId: v.optional(v.string()),
  mount: v.string(),
  connectionId: v.string(),
  method: v.optional(v.string()),
  account: v.object({ id: v.string(), name: v.string() }),
  expiresAt: v.union(v.number(), v.null()),
  enabled: v.array(requestedResourceValidator),
  enabledRestricted: v.optional(v.boolean()),
  usedBy: v.array(v.string()),
});
export type DiscoveredConnection = Infer<typeof discoveredConnectionValidator>;

export const discoveredConnectorValidator = v.object({
  connector: v.string(),
  mount: v.string(),
  name: v.string(),
  connect: v.union(connectDeclarationValidator, v.null()),
  connectOptions: v.array(connectOptionValidator),
  schemaAvailable: v.boolean(),
  providers: v.array(providerSchemaValidator),
  connections: v.array(discoveredConnectionValidator),
});
export type DiscoveredConnector = Infer<typeof discoveredConnectorValidator>;

export const providerDefaultValidator = v.object({
  provider: v.string(),
  ref: v.string(),
  connector: v.string(),
  id: v.string(),
  mount: v.string(),
  connectionId: v.string(),
  source: v.union(v.literal("configured"), v.literal("first-connected")),
});
export type ProviderDefault = Infer<typeof providerDefaultValidator>;

/** One account as its connector lists it (`connection.forOrganization`). */
const AttachedAccount = Schema.Struct({
  ...ListedConnection.fields,
  account: Schema.Struct({ id: Schema.String, name: Schema.String }),
  expiresAt: Schema.OptionFromOptionalNullOr(Schema.Number),
  reach: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
});

const Strings = Schema.mutable(Schema.Array(Schema.String));
const SerializedFields = Schema.Record(Schema.String, Schema.Struct({ fieldType: Schema.Unknown, optional: Schema.Boolean }));
const AuthorizeAt = Schema.optionalKey(Schema.Literal("createdIn"));
const OperationExecution = Schema.optionalKey(Schema.Literals(["action", "mutation", "query"]));
/** What a connector's `connection.schema` answers, as `providerSchemaValidator` names it. */
const ProviderSchemas = Schema.mutable(
  Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      resourceTypes: Schema.mutable(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            module: Schema.String,
            label: Schema.String,
            description: Schema.String,
            permissions: Strings,
            permissionCapabilities: Schema.optionalKey(Schema.Record(Schema.String, Strings)),
            requires: Schema.Struct({
              create: Schema.String,
              get: Schema.String,
              list: Schema.String,
              update: Schema.String,
              remove: Schema.String,
            }),
            spec: Schema.Record(Schema.String, Schema.Unknown),
            resource: Schema.Unknown,
            changes: Schema.Unknown,
            parent: Schema.Unknown,
            idParts: Schema.optionalKey(Strings),
            setup: Schema.optionalKey(
              Schema.Struct({
                requires: Schema.String,
                authorizeAt: AuthorizeAt,
                resourceArguments: Schema.mutable(
                  Schema.Array(
                    Schema.Struct({
                      argument: Schema.String,
                      provider: Schema.String,
                      resourceType: Schema.String,
                      optional: Schema.Boolean,
                    }),
                  ),
                ),
                args: SerializedFields,
                returns: Schema.Unknown,
              }),
            ),
            operations: Schema.mutable(
              Schema.Array(
                Schema.Struct({
                  name: Schema.String,
                  requires: Schema.String,
                  authorizeAt: AuthorizeAt,
                  execution: OperationExecution,
                  watchable: Schema.optionalKey(Schema.Boolean),
                  idArguments: Schema.mutable(
                    Schema.Array(
                      Schema.Struct({
                        argument: Schema.String,
                        resourceType: Schema.String,
                        permission: Schema.String,
                      }),
                    ),
                  ),
                  args: SerializedFields,
                  returns: Schema.Unknown,
                }),
              ),
            ),
          }),
        ),
      ),
    }),
  ),
);

const encodeExpiry = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));
/** What is sent for a part of a resource type that its connector doesn't describe. */
const UNDESCRIBED = Schema.encodeSync(
  Schema.Struct({
    spec: Schema.OptionFromNullOr(Schema.Never),
    resource: Schema.OptionFromNullOr(Schema.Never),
    changes: Schema.OptionFromNullOr(Schema.Never),
    parent: Schema.OptionFromNullOr(Schema.Never),
  }),
)({
  spec: Option.none(),
  resource: Option.none(),
  changes: Option.none(),
  parent: Option.none(),
});
const undescribed = (
  name: string,
  permissions: ReadonlyArray<string>,
  neededFor: Array<string>,
  neededBy: NeededBy,
): ConnectorProviderSchema["resourceTypes"][number] => ({
  name,
  module: "",
  label: name,
  description: "",
  permissions: [...permissions],
  requires: { create: "", get: "", list: "", update: "", remove: "" },
  ...UNDESCRIBED,
  operations: [],
  neededFor,
  neededBy,
});
/** The providers of a connector that doesn't say its schema: only which types it has. */
const namesOnly = (
  mount: string,
  types: typeof ProvidedTypesWithPermissions.Type,
  neededForOf: (provider: string, resourceType: string) => Array<string>,
  neededByOf: (provider: string, resourceType: string, maybeMount: Option.Option<string>) => NeededBy,
): Array<ConnectorProviderSchema> =>
  Array.dedupe(types.map(({ provider }) => provider)).map((provider) => ({
    provider,
    resourceTypes: Array.dedupe(types.filter((one) => one.provider === provider).map(({ type }) => type)).map((name) => {
      const maybePermissions = Option.flatMap(
        Array.findFirst(types, (one) => one.provider === provider && one.type === name),
        (one) => one.permissions,
      );
      return undescribed(
        name,
        Option.getOrElse(maybePermissions, () => []),
        neededForOf(provider, name),
        neededByOf(provider, name, Option.some(mount)),
      );
    }),
  }));

/** A connection of the organization's that is attached now, with what its connector provides. */
export interface ActiveConnection extends NamedConnection {
  readonly types: typeof ProvidedTypes.Type;
  /** None for a connector that doesn't say its schema. */
  readonly maybeProviders: Option.Option<ReadonlyArray<ConnectorProviderSchema>>;
  /** Enabled `(provider, resourceType)` pairs reported by `connection.forOrganization`, or none if unrestricted. */
  readonly maybeEnabledResources: Option.Option<ReadonlyArray<{ readonly provider: string; readonly resourceType: string }>>;
  /** Reach entries reported by `connection.forOrganization`, or none when the connector does not report reach. */
  readonly maybeReach: Option.Option<ReadonlyArray<string>>;
}

/** The installed connectors, the organization's connections to them, and the one each provider is reached through by default. */
export interface Catalog {
  readonly connectors: Array<DiscoveredConnector>;
  readonly active: ReadonlyArray<ActiveConnection>;
  readonly defaults: Record<string, ProviderDefault>;
}

/** The provider's default: the one the organization chose, while it is attached and provides it, otherwise the first that does. */
const findDefault = (active: ReadonlyArray<ActiveConnection>, chosen: CliState["defaults"], provider: string): Option.Option<ProviderDefault> => {
  const providing = active.filter(({ types }) => types.some((type) => type.provider === provider));
  const maybeChosen = Option.flatMap(
    Array.findLast(chosen, (one) => one.provider === provider),
    (choice) => Array.findFirst(providing, ({ connectionId }) => connectionId === choice.connectionId),
  );
  return Option.map(
    Option.orElse(maybeChosen, () => Array.head(providing)),
    ({ ref, connector, id, connectionId }) => ({
      provider,
      ref,
      connector: connector.identity.system,
      id,
      mount: connector.mount,
      connectionId,
      source: Option.isSome(maybeChosen) ? "configured" : "first-connected",
    }),
  );
};

export interface CatalogUsageContext {
  readonly workflows: ReadonlyArray<OrganizationWorkflow>;
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
  readonly knownRepositories: ReadonlyArray<Repository>;
  readonly repositoryAccounts: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly connectionId: Option.Option<string>;
  }>;
  readonly hasRepositoryAccounts: boolean;
  /** When set (for CI job callers), restricts all usage metadata (`usedBy`, `neededFor`, `neededBy`) strictly to this repository. */
  readonly maybeScopedRepository: Option.Option<Repository>;
}

export const CATALOG_USAGE_DEFAULTS: CatalogUsageContext = {
  workflows: [],
  declaredResources: [],
  knownRepositories: [],
  repositoryAccounts: [],
  hasRepositoryAccounts: false,
  maybeScopedRepository: Option.none(),
};

/** Reads every installed connector as it is now, and names its connections by what the organization calls them (`state`). */
export const readCatalog = async (
  ctx: InventoryReader,
  input: {
    readonly organization: string;
    readonly installed: ReadonlyArray<InstalledConnector>;
    readonly components: Readonly<Record<string, object>>;
  },
  state: CliState,
  usage: CatalogUsageContext = CATALOG_USAGE_DEFAULTS,
): Promise<Catalog> => {
  /** What a connector says since `connection.schema` existed: none where it doesn't say, or not in a form this server knows. */
  const readSchema = async (mount: string): Promise<Option.Option<typeof ProviderSchemas.Type>> => {
    const maybeRead = findComponentFunction<"query">(input.components, {
      mount,
      module: "connection",
      name: "schema",
    });
    if (Option.isNone(maybeRead)) return Option.none();
    try {
      return Schema.decodeUnknownOption(ProviderSchemas)(await ctx.runQuery(maybeRead.value, {}));
    } catch {
      return Option.none();
    }
  };
  const maybeRawSourceRepository = Result.getSuccess(sourceRepositoryOf(process.env));
  const matchesScopedRepository = (scoped: Repository, candidate: { readonly id: string; readonly name: string }): boolean =>
    candidate.id === scoped.id || candidate.name.toLowerCase() === scoped.name.toLowerCase();
  const matchesScopedScopeId = (scoped: Repository, scopeId: string): boolean => scopeId === scoped.id || scopeId.toLowerCase() === scoped.name.toLowerCase();
  const maybeSourceRepository = Option.match(usage.maybeScopedRepository, {
    onNone: () => maybeRawSourceRepository,
    onSome: (scoped) =>
      Option.filter(maybeRawSourceRepository, (source) => matchesScopedScopeId(scoped, source.immutableId) || matchesScopedScopeId(scoped, source.id)),
  });
  const includeOrganizationRequired = Option.isNone(usage.maybeScopedRepository) || Option.isSome(maybeSourceRepository);
  const scopedWorkflows = Option.isSome(usage.maybeScopedRepository) ? [] : usage.workflows;
  const scopedWorkflowResourceBindings = Option.isSome(usage.maybeScopedRepository) ? [] : state.workflowResourceBindings;
  const scopedCliBindings = Option.match(usage.maybeScopedRepository, {
    onNone: () => state.bindings,
    onSome: (scoped) => state.bindings.filter((binding) => binding.scopeKind === "repository" && matchesScopedScopeId(scoped, binding.scopeId)),
  });
  const scopedDeclaredResources = Option.isSome(usage.maybeScopedRepository) ? [] : usage.declaredResources;
  const scopedKnownRepositories = Option.match(usage.maybeScopedRepository, {
    onNone: () => usage.knownRepositories,
    onSome: (scoped) => [scoped, ...usage.knownRepositories.filter((repo) => matchesScopedRepository(scoped, repo))],
  });
  const scopedRepositoryAccounts = Option.match(usage.maybeScopedRepository, {
    onNone: () => usage.repositoryAccounts,
    onSome: (scoped) => usage.repositoryAccounts.filter((repo) => matchesScopedRepository(scoped, repo)),
  });
  const neededForOf = neededForByResource(
    {
      workflows: scopedWorkflows,
      workflowResourceBindings: scopedWorkflowResourceBindings,
    },
    includeOrganizationRequired,
  );
  const neededByOf = neededByResource(
    {
      workflows: scopedWorkflows,
      workflowResourceBindings: scopedWorkflowResourceBindings,
      cliBindings: scopedCliBindings,
      declaredResources: scopedDeclaredResources,
      knownRepositories: scopedKnownRepositories,
      repositoryAccounts: scopedRepositoryAccounts,
      maybeSourceRepository,
    },
    includeOrganizationRequired,
  );
  const nameConnection = nameConnections(state);
  const rawConnectors: Array<{
    readonly connector: InstalledConnector;
    readonly connectOptions: Array<ConnectOption>;
    readonly maybeProviders: Option.Option<Array<ConnectorProviderSchema>>;
    readonly providers: Array<ConnectorProviderSchema>;
    readonly connections: Array<Omit<DiscoveredConnection, "usedBy">>;
  }> = [];
  const active: Array<ActiveConnection> = [];
  const usageTargets: Array<ConnectionUsageTarget> = [];
  for (const connector of input.installed) {
    const {
      mount,
      identity: { system },
    } = connector;
    const maybeReads = Option.all({
      types: findComponentFunction<"query">(input.components, {
        mount,
        module: "connection",
        name: "types",
      }),
      forOrganization: findComponentFunction<"query">(input.components, {
        mount,
        module: "connection",
        name: "forOrganization",
      }),
    });
    if (Option.isNone(maybeReads)) continue;
    const rawTypes = Schema.decodeUnknownSync(ProvidedTypesWithPermissions)(await ctx.runQuery(maybeReads.value.types, {}));
    const types = rawTypes.map(({ provider, type }) => ({ provider, type }));
    const attached = Schema.decodeUnknownSync(Schema.Array(AttachedAccount))(
      await ctx.runQuery(maybeReads.value.forOrganization, {
        organization: input.organization,
      }),
    );
    const connectOptions = await readConnectOptions(ctx, input.components, connector, input.organization);
    const maybeProviders = Option.map(await readSchema(mount), (providers) =>
      providers.map((providerSchema) => ({
        ...providerSchema,
        resourceTypes: providerSchema.resourceTypes.map((rt) => ({
          ...rt,
          neededFor: neededForOf(providerSchema.provider, rt.name),
          neededBy: neededByOf(providerSchema.provider, rt.name, Option.some(mount)),
        })),
      })),
    );
    const connections = attached.map(({ connection, account, method, expiresAt, resources, reach }) => {
      const named = nameConnection(connector, connection);
      const enabled = [...Option.getOrElse(resources, () => [])];
      const enabledRestricted = Option.isSome(resources);
      const maybeCanonicalId = canonicalConnectionIdOf({
        options: connectOptions,
        maybeMethod: method,
        maybeVendorId: Option.some(account.id),
        fallbackVendorId: account.name,
      });
      active.push({ ...named, types, maybeProviders, maybeEnabledResources: resources, maybeReach: reach });
      usageTargets.push({
        mount,
        connectionId: named.connectionId,
        types,
        enabled,
      });
      return {
        ref: named.ref,
        connector: system,
        id: named.id,
        ...Record.getSomes({ canonicalId: maybeCanonicalId }),
        mount,
        connectionId: named.connectionId,
        account,
        ...Record.getSomes({ method }),
        ...encodeExpiry({ expiresAt }),
        enabled,
        enabledRestricted,
      };
    });
    rawConnectors.push({
      connector,
      connectOptions,
      maybeProviders,
      providers: Option.getOrElse(maybeProviders, () => namesOnly(mount, rawTypes, neededForOf, neededByOf)),
      connections,
    });
  }
  const usedByOf = usedByConnection({
    installed: input.installed,
    connections: usageTargets,
    workflowResourceBindings: scopedWorkflowResourceBindings,
    cliBindings: scopedCliBindings,
    defaults: state.defaults,
    knownRepositories: scopedKnownRepositories,
    repositoryAccounts: scopedRepositoryAccounts,
    hasRepositoryAccounts: usage.hasRepositoryAccounts,
    maybeSourceRepository,
  });
  const connectors: Array<DiscoveredConnector> = rawConnectors.map(({ connector, connectOptions, maybeProviders, providers, connections }) => ({
    connector: connector.identity.system,
    mount: connector.mount,
    name: connector.identity.name,
    ...Option.match(singleDeclarationOf(connectOptions), {
      onNone: () => NO_SIGN_IN,
      onSome: (connect) => ({ connect }),
    }),
    connectOptions,
    schemaAvailable: Option.isSome(maybeProviders),
    providers,
    connections: connections.map((connection) => ({
      ...connection,
      usedBy: usedByOf(connection.connectionId),
    })),
  }));
  const providers = Array.dedupe(connectors.flatMap((one) => one.providers.map(({ provider }) => provider)));
  return {
    connectors,
    active,
    defaults: Record.getSomes(Record.fromIterableWith(providers, (provider) => [provider, findDefault(active, state.defaults, provider)])),
  };
};
