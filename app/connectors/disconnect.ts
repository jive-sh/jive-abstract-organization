import type { OrganizationWorkflow, resourceTables } from "@jive-sh/workflow-platform";
import {
  actionGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  queryGeneric,
  type ActionBuilder,
  type DataModelFromSchemaDefinition,
  type DefaultFunctionArgs,
  type GenericActionCtx,
  type GenericDatabaseReader,
  type GenericDataModel,
  type QueryBuilder,
  type SchemaDefinition,
} from "convex/server";
import { v } from "convex/values";
import { Array, Option, Record, Result, Schema } from "effect";
import {
  disconnectExecuteArgsFields,
  disconnectExecuteArgsValidator,
  disconnectExecuteResultValidator,
  disconnectPreviewArgsFields,
  disconnectPreviewArgsValidator,
  disconnectPreviewResultValidator,
  type DisconnectAccount,
  type DisconnectDeclaredResourceDependency,
  type DisconnectDependencies,
  type DisconnectExecuteArgs,
  type DisconnectExecuteResult,
  type DisconnectPreviewArgs,
  type DisconnectPreviewResult,
  type DisconnectRepositoryDependency,
  type DisconnectRepositoryDependencyReason,
  type DisconnectTarget,
  type DisconnectWorkflowDependency,
  type DisconnectWorkflowDependencyReason,
} from "../../src/shared/connectors-disconnect";
import { sourceRepositoryOf, type SourceRepository } from "../dependencies/source-repository";
import { ORGANIZATION_REQUIRED_RESOURCES } from "../required-resources";
import type { sessionSyncTables } from "../session-sync/index";
import type { OrganizationResource, TeamAuthSettings, teamTables } from "../teams/index";
import { readCatalog, type Catalog, type CatalogUsageContext } from "./catalog";
import { ownerOf } from "./cli-caller";
import { CliState, findNamed, readCliState, readStoredCliState } from "./cli-state";
import { parseConnectionSpecifier, type connectorCliTables } from "./cli-tables";
import { findComponentFunction } from "./component-function";
import type { ConnectRecords } from "./connect-records";
import { Refused } from "./connection-answers";
import { ConnectorInventory, type InstalledConnector, type InventoryReader } from "./inventory";
import type { Repository, RepositoryAccounts, repositoryAccountTables } from "./repository-accounts";
import { checkUninstallAvailability, uninstallConnector, type UninstallConnector } from "./uninstall-connector";
import { ORGANIZATION_REPOSITORY_LABEL } from "./usage";

export {
  disconnectExecuteArgsFields,
  disconnectExecuteArgsValidator,
  disconnectExecuteResultValidator,
  disconnectPreviewArgsFields,
  disconnectPreviewArgsValidator,
  disconnectPreviewResultValidator,
  type DisconnectAccount,
  type DisconnectDependencies,
  type DisconnectExecuteArgs,
  type DisconnectExecuteResult,
  type DisconnectPreviewArgs,
  type DisconnectPreviewResult,
  type DisconnectTarget,
};

type CoreDisconnectTables = typeof connectorCliTables & typeof repositoryAccountTables & typeof teamTables & typeof sessionSyncTables;
type DisconnectTables = CoreDisconnectTables & Pick<typeof resourceTables, "resourceBindings">;

type DisconnectModel = DataModelFromSchemaDefinition<SchemaDefinition<DisconnectTables, true>>;

const query: QueryBuilder<DisconnectModel, "public"> = queryGeneric;
const internalQuery: QueryBuilder<DisconnectModel, "internal"> = internalQueryGeneric;
const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;

const CONNECTOR_PACKAGE_PREFIX = "jive-connector-";
const REPOSITORY_SLUG = /^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/;
const WORKFLOW_REASON_ORDER: ReadonlyArray<DisconnectWorkflowDependencyReason> = ["workflow_resource_binding", "cli_binding", "required_by_workflow"];
const REPOSITORY_REASON_ORDER: ReadonlyArray<DisconnectRepositoryDependencyReason> = [
  "organization_repository",
  "repository_account_pin",
  "cli_binding",
  "declared_resource",
];

const isDisconnected = Schema.is(Schema.Struct({ status: Schema.Literal("disconnected") }));
const refused = (reason: string) => ({ status: "refused" as const, reason });

const RepositoryAccountPinSchema = Schema.Struct({
  mount: Schema.String,
  repositoryId: Schema.String,
  name: Schema.OptionFromOptionalKey(Schema.String),
  connectionId: Schema.String,
});
export type RepositoryAccountPin = typeof RepositoryAccountPinSchema.Type;

const DisconnectStateSchema = Schema.Struct({
  cliState: CliState,
  knownRepositories: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  repositoryAccountPins: Schema.Array(RepositoryAccountPinSchema),
});
type DisconnectState = typeof DisconnectStateSchema.Type;

const rowsOf = async <Row>(read: () => Promise<ReadonlyArray<Row>>): Promise<ReadonlyArray<Row>> => {
  try {
    return await read();
  } catch {
    return [];
  }
};

const packageNameOf = (connector: InstalledConnector): string => `${CONNECTOR_PACKAGE_PREFIX}${connector.identity.system.toLowerCase()}`;

const resourceKey = (provider: string, resourceType: string): string => `${provider}/${resourceType}`;

const normalizeConnectorQuery = (value: string): { readonly raw: string; readonly system: string } => {
  const raw = value.trim();
  const lower = raw.toLowerCase();
  const system = lower.startsWith(CONNECTOR_PACKAGE_PREFIX) ? lower.slice(CONNECTOR_PACKAGE_PREFIX.length) : lower;
  return { raw, system };
};

const resolveInstalledConnector = (installed: ReadonlyArray<InstalledConnector>, name: string): Result.Result<InstalledConnector, string> => {
  const { raw, system } = normalizeConnectorQuery(name);
  if (raw === "") return Result.fail("Connector name must not be empty.");
  const matched = installed.filter((one) => one.mount === raw || one.identity.system.toLowerCase() === system);
  const maybeFirst = Array.head(matched);
  if (Option.isNone(maybeFirst)) return Result.fail(`Connector "${raw}" is not installed on this organization.`);
  if (matched.length > 1) {
    const mounts = matched.map((one) => one.mount).join(", ");
    return Result.fail(`Connector "${raw}" matches multiple installed mounts (${mounts}); specify an unambiguous mount.`);
  }
  return Result.succeed(maybeFirst.value);
};

export interface DisconnectResolvedAccount extends DisconnectAccount {
  readonly componentConnection: string;
}

export interface ResolvedDisconnectTarget {
  readonly connector: InstalledConnector;
  readonly packageName: string;
  readonly willUninstall: boolean;
  readonly accounts: ReadonlyArray<DisconnectResolvedAccount>;
}

const toPublicAccount = (account: DisconnectResolvedAccount): DisconnectAccount => ({
  connectionId: account.connectionId,
  ref: account.ref,
  connector: account.connector,
  id: account.id,
  mount: account.mount,
  account: { id: account.account.id, name: account.account.name },
  usedBy: [...account.usedBy],
});

const accountsFromCatalog = (catalog: Catalog): ReadonlyArray<DisconnectResolvedAccount> => {
  const activeById = new Map(catalog.active.map((one) => [one.connectionId, one]));
  return catalog.connectors.flatMap((connector) =>
    connector.connections.flatMap((connection) =>
      Option.match(Option.fromUndefinedOr(activeById.get(connection.connectionId)), {
        onNone: () => [],
        onSome: (active) => [
          {
            connectionId: connection.connectionId,
            ref: connection.ref,
            connector: connection.connector,
            id: connection.id,
            mount: connection.mount,
            account: { id: connection.account.id, name: connection.account.name },
            usedBy: [...connection.usedBy],
            componentConnection: active.componentConnection,
          },
        ],
      }),
    ),
  );
};

const findAccountOnMount = (
  accounts: ReadonlyArray<DisconnectResolvedAccount>,
  mount: string,
  accountId: string,
): Result.Result<DisconnectResolvedAccount, string> => {
  const trimmed = accountId.trim();
  if (trimmed === "") return Result.fail("Account id must not be empty.");
  const onMount = accounts.filter((one) => one.mount === mount);
  const byAlias = onMount.filter((one) => one.id === trimmed);
  const maybeAlias = Array.head(byAlias);
  if (Option.isSome(maybeAlias)) {
    if (byAlias.length > 1) return Result.fail(`Account "${trimmed}" is ambiguous on mount ${mount}.`);
    return Result.succeed(maybeAlias.value);
  }
  const byComponentId = onMount.filter((one) => one.componentConnection === trimmed);
  const maybeComponent = Array.head(byComponentId);
  if (Option.isSome(maybeComponent)) {
    if (byComponentId.length > 1) return Result.fail(`Account "${trimmed}" is ambiguous on mount ${mount}.`);
    return Result.succeed(maybeComponent.value);
  }
  return Result.fail("That account is not connected.");
};

/** Resolves a `DisconnectTarget` (`account`, `connection`, or `connector`) against the installed connectors and live catalog. */
export const resolveDisconnectTarget = (input: {
  readonly target: DisconnectTarget;
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly catalog: Catalog;
}): Result.Result<ResolvedDisconnectTarget, string> => {
  const { target, installed, catalog } = input;
  const accounts = accountsFromCatalog(catalog);

  switch (target.kind) {
    case "connector": {
      const resolvedConnector = resolveInstalledConnector(installed, target.connector);
      if (Result.isFailure(resolvedConnector)) return Result.fail(resolvedConnector.failure);
      const connector = resolvedConnector.success;
      return Result.succeed({
        connector,
        packageName: packageNameOf(connector),
        willUninstall: true,
        accounts: accounts.filter((one) => one.mount === connector.mount),
      });
    }
    case "account": {
      const resolvedConnector = resolveInstalledConnector(installed, target.connector);
      if (Result.isFailure(resolvedConnector)) return Result.fail(resolvedConnector.failure);
      const connector = resolvedConnector.success;
      const resolvedAccount = findAccountOnMount(accounts, connector.mount, target.id);
      if (Result.isFailure(resolvedAccount)) return Result.fail(resolvedAccount.failure);
      return Result.succeed({
        connector,
        packageName: packageNameOf(connector),
        willUninstall: false,
        accounts: [resolvedAccount.success],
      });
    }
    case "connection": {
      const trimmed = target.connection.trim();
      const maybeParsed = parseConnectionSpecifier(trimmed);
      if (Option.isNone(maybeParsed)) return Result.fail("That account is not connected.");
      const parsed = maybeParsed.value;
      if (parsed.kind === "mount") {
        const maybeConnector = Array.findFirst(installed, (one) => one.mount === parsed.mount);
        if (Option.isNone(maybeConnector)) return Result.fail("That account is not connected.");
        const maybeAccount = Array.findFirst(accounts, (one) => one.mount === parsed.mount && one.componentConnection === parsed.componentConnection);
        if (Option.isNone(maybeAccount)) return Result.fail("That account is not connected.");
        return Result.succeed({
          connector: maybeConnector.value,
          packageName: packageNameOf(maybeConnector.value),
          willUninstall: false,
          accounts: [maybeAccount.value],
        });
      }
      const resolvedConnector = resolveInstalledConnector(installed, parsed.connector);
      if (Result.isFailure(resolvedConnector)) {
        if (resolvedConnector.failure.includes("matches multiple installed mounts")) return Result.fail(resolvedConnector.failure);
        return Result.fail("That account is not connected.");
      }
      const connector = resolvedConnector.success;
      const resolvedAccount = findAccountOnMount(accounts, connector.mount, parsed.id);
      if (Result.isFailure(resolvedAccount)) return Result.fail(resolvedAccount.failure);
      return Result.succeed({
        connector,
        packageName: packageNameOf(connector),
        willUninstall: false,
        accounts: [resolvedAccount.success],
      });
    }
  }
};

/** Exact unordered set equality check for confirmed connection IDs, rejecting duplicate entries. */
export const accountSetMatches = (expectedConnectionIds: ReadonlyArray<string>, currentConnectionIds: ReadonlyArray<string>): boolean => {
  const expectedSet = new Set(expectedConnectionIds);
  if (expectedSet.size !== expectedConnectionIds.length) return false;
  const currentSet = new Set(currentConnectionIds);
  if (currentSet.size !== currentConnectionIds.length) return false;
  if (expectedSet.size !== currentSet.size) return false;
  return expectedConnectionIds.every((id) => currentSet.has(id));
};

const orderReasons = <Reason extends string>(reasons: ReadonlySet<Reason>, order: ReadonlyArray<Reason>): Array<Reason> =>
  order.filter((reason) => reasons.has(reason));

const sortedStrings = (values: ReadonlySet<string>): Array<string> => [...values].sort((a, b) => a.localeCompare(b));

interface WorkflowDependencyAccumulator {
  readonly reasons: Set<DisconnectWorkflowDependencyReason>;
  readonly connectionIds: Set<string>;
}

interface RepositoryDependencyAccumulator {
  readonly repository: string;
  readonly label: string;
  readonly maybeUrl: Option.Option<string>;
  readonly reasons: Set<DisconnectRepositoryDependencyReason>;
  readonly connectionIds: Set<string>;
}

/** Computes all blocking workflow, repository, and declared-resource dependencies for an account or bare-connector disconnect. */
export const disconnectDependenciesOf = (input: {
  readonly targetMount: string;
  readonly affectedConnectionIds: ReadonlySet<string>;
  readonly willUninstall: boolean;
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly catalog: Catalog;
  readonly state: CliState;
  readonly workflows: ReadonlyArray<OrganizationWorkflow>;
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
  readonly knownRepositories: ReadonlyArray<Repository>;
  readonly repositoryAccountPins: ReadonlyArray<RepositoryAccountPin>;
  readonly hasRepositoryAccounts: boolean;
  readonly maybeSourceRepository: Option.Option<SourceRepository>;
}): DisconnectDependencies => {
  const { targetMount, affectedConnectionIds, willUninstall, installed, catalog, state, workflows, declaredResources, maybeSourceRepository } = input;
  const mountPrefix = `${targetMount}:`;
  const matchesAffected = (connectionId: string): boolean => {
    if (affectedConnectionIds.has(connectionId)) return true;
    return willUninstall && connectionId.startsWith(mountPrefix);
  };

  const workflowMap = new Map<string, WorkflowDependencyAccumulator>();
  const recordWorkflow = (workflow: string, reason: DisconnectWorkflowDependencyReason, maybeConnectionId: Option.Option<string>) => {
    const maybeExisting = Option.fromUndefinedOr(workflowMap.get(workflow));
    const entry = Option.getOrElse(maybeExisting, () => ({
      reasons: new Set<DisconnectWorkflowDependencyReason>(),
      connectionIds: new Set<string>(),
    }));
    entry.reasons.add(reason);
    if (Option.isSome(maybeConnectionId)) entry.connectionIds.add(maybeConnectionId.value);
    workflowMap.set(workflow, entry);
  };

  const repositoryMap = new Map<string, RepositoryDependencyAccumulator>();
  const recordRepository = (
    identity: { readonly key: string; readonly repository: string; readonly label: string; readonly maybeUrl: Option.Option<string> },
    reason: DisconnectRepositoryDependencyReason,
    maybeConnectionId: Option.Option<string>,
  ) => {
    const maybeExisting = Option.fromUndefinedOr(repositoryMap.get(identity.key));
    const entry = Option.match(maybeExisting, {
      onNone: () => ({
        repository: identity.repository,
        label: identity.label,
        maybeUrl: identity.maybeUrl,
        reasons: new Set<DisconnectRepositoryDependencyReason>(),
        connectionIds: new Set<string>(),
      }),
      onSome: (existing) => {
        const isOrgRepo = existing.label === ORGANIZATION_REPOSITORY_LABEL || identity.label === ORGANIZATION_REPOSITORY_LABEL;
        return {
          repository: existing.repository,
          label: isOrgRepo ? ORGANIZATION_REPOSITORY_LABEL : existing.label,
          maybeUrl: Option.orElse(existing.maybeUrl, () => identity.maybeUrl),
          reasons: existing.reasons,
          connectionIds: existing.connectionIds,
        };
      },
    });
    entry.reasons.add(reason);
    if (Option.isSome(maybeConnectionId)) entry.connectionIds.add(maybeConnectionId.value);
    repositoryMap.set(identity.key, entry);
  };

  const declaredResourceMap = new Map<string, DisconnectDeclaredResourceDependency>();
  const recordDeclaredResource = (resource: DisconnectDeclaredResourceDependency) => {
    const key = `${resource.provider}/${resource.resourceType}/${resource.id}`;
    if (!declaredResourceMap.has(key)) declaredResourceMap.set(key, resource);
  };

  const isSourceRepoScope = (scopeId: string): boolean =>
    Option.exists(maybeSourceRepository, (source) => scopeId === source.immutableId || scopeId.toLowerCase() === source.id.toLowerCase());

  const byId = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const repo of input.knownRepositories) {
    byId.set(repo.id, repo.name);
    byName.set(repo.name.toLowerCase(), repo.name);
  }
  for (const pin of input.repositoryAccountPins) {
    if (Option.isSome(pin.name)) {
      if (!byId.has(pin.repositoryId)) byId.set(pin.repositoryId, pin.name.value);
      if (!byName.has(pin.name.value.toLowerCase())) byName.set(pin.name.value.toLowerCase(), pin.name.value);
    }
  }

  const repositoryUrlOf = (repository: string): Option.Option<string> =>
    REPOSITORY_SLUG.test(repository) ? Option.some(`https://github.com/${repository}`) : Option.none();

  const resolveRepositoryIdentity = (scopeId: string, maybePinName: Option.Option<string> = Option.none()) => {
    if (Option.isSome(maybeSourceRepository) && isSourceRepoScope(scopeId)) {
      const repo = maybeSourceRepository.value.id;
      return {
        key: repo.toLowerCase(),
        repository: repo,
        label: ORGANIZATION_REPOSITORY_LABEL,
        maybeUrl: repositoryUrlOf(repo),
      };
    }
    const maybeById = Option.fromUndefinedOr(byId.get(scopeId));
    const maybeByName = Option.fromUndefinedOr(byName.get(scopeId.toLowerCase()));
    const maybeKnown = Option.orElse(maybePinName, () => Option.orElse(maybeById, () => maybeByName));
    const repository = Option.getOrElse(maybeKnown, () => scopeId);
    return {
      key: repository.toLowerCase(),
      repository,
      label: repository,
      maybeUrl: repositoryUrlOf(repository),
    };
  };

  const providedByMount = new Map<string, ReadonlySet<string>>();
  for (const connector of catalog.connectors) {
    const keys = new Set<string>();
    for (const providerSchema of connector.providers) {
      for (const resourceType of providerSchema.resourceTypes) {
        keys.add(resourceKey(providerSchema.provider, resourceType.name));
      }
    }
    providedByMount.set(connector.mount, keys);
  }
  const mountProvides = (mount: string, provider: string, type: string): boolean =>
    Option.exists(Option.fromUndefinedOr(providedByMount.get(mount)), (keys) => keys.has(resourceKey(provider, type)));
  const anotherMountProvides = (provider: string, type: string): boolean =>
    catalog.connectors.some((connector) => connector.mount !== targetMount && mountProvides(connector.mount, provider, type));

  // 1. Live workflow `resourceBindings`
  for (const binding of state.workflowResourceBindings) {
    if (matchesAffected(binding.connection)) {
      recordWorkflow(binding.workflow, "workflow_resource_binding", Option.some(binding.connection));
    }
  }

  // 2. Live `connectorRepositoryBindings` (including unresolved immutable `scopeId`s and dangling mount bindings on uninstall)
  for (const binding of state.bindings) {
    if (!matchesAffected(binding.connectionId)) continue;
    if (binding.scopeKind === "workflow") {
      recordWorkflow(binding.scopeId, "cli_binding", Option.some(binding.connectionId));
    } else {
      const identity = resolveRepositoryIdentity(binding.scopeId);
      recordRepository(identity, "cli_binding", Option.some(binding.connectionId));
      const deploysServer = ORGANIZATION_REQUIRED_RESOURCES.some((required) => required.deploysServer && required.provider === binding.provider);
      if (isSourceRepoScope(binding.scopeId) && deploysServer) {
        recordRepository(identity, "organization_repository", Option.some(binding.connectionId));
      }
    }
  }

  // 3. `repositoryConnectorAccounts` pins (including dangling mount pins on uninstall)
  for (const pin of input.repositoryAccountPins) {
    if (!matchesAffected(pin.connectionId)) continue;
    const identity = resolveRepositoryIdentity(pin.repositoryId, pin.name);
    recordRepository(identity, "repository_account_pin", Option.some(pin.connectionId));
    if (
      isSourceRepoScope(pin.repositoryId) &&
      ORGANIZATION_REQUIRED_RESOURCES.some((required) => required.deploysServer && mountProvides(pin.mount, required.provider, required.type))
    ) {
      recordRepository(identity, "organization_repository", Option.some(pin.connectionId));
    }
  }

  // 4. Implicit `Organization repository` / `ORGANIZATION_REQUIRED_RESOURCES`
  const activeIds = new Set(catalog.active.map(({ connectionId }) => connectionId));
  const activeMounts = new Set(catalog.active.map(({ connector }) => connector.mount));
  const replacedMountList = installed.flatMap((connector) => {
    if (!activeMounts.has(connector.mount)) return [];
    return connector.movesFrom.map(({ mount }) => mount);
  });
  const replacedMounts = new Set(replacedMountList);
  for (const required of ORGANIZATION_REQUIRED_RESOURCES) {
    if (Option.isSome(maybeSourceRepository) && required.deploysServer) {
      const hasExplicitSourceBinding = state.bindings.some(
        (binding) =>
          binding.scopeKind === "repository" &&
          binding.provider === required.provider &&
          isSourceRepoScope(binding.scopeId) &&
          activeIds.has(binding.connectionId),
      );
      const matchesRequiredPin = (pin: RepositoryAccountPin): boolean =>
        isSourceRepoScope(pin.repositoryId) && mountProvides(pin.mount, required.provider, required.type) && activeIds.has(pin.connectionId);
      const hasExplicitSourcePin = input.hasRepositoryAccounts && input.repositoryAccountPins.some(matchesRequiredPin);
      if (!hasExplicitSourceBinding && !hasExplicitSourcePin) {
        const eligible = catalog.active.filter(
          ({ connector: { mount }, types, maybeEnabledResources }) =>
            !replacedMounts.has(mount) &&
            types.some((one) => one.provider === required.provider && one.type === required.type) &&
            Option.match(maybeEnabledResources, {
              onNone: () => true,
              onSome: (enabled) => {
                if (enabled.length === 0) return true;
                return enabled.some((one) => one.provider === required.provider && one.resourceType === required.type);
              },
            }),
        );
        const maybeConfiguredDefault = !input.hasRepositoryAccounts
          ? Option.flatMap(
              Array.findLast(state.defaults, (one) => one.provider === required.provider),
              (choice) => Array.findFirst(eligible, ({ connectionId }) => connectionId === choice.connectionId),
            )
          : Option.none();
        const maybeServing = Option.orElse(maybeConfiguredDefault, () => (eligible.length === 1 ? Array.head(eligible) : Option.none()));
        if (Option.isSome(maybeServing) && matchesAffected(maybeServing.value.connectionId)) {
          const identity = resolveRepositoryIdentity(maybeSourceRepository.value.id);
          recordRepository(identity, "organization_repository", Option.some(maybeServing.value.connectionId));
        }
      }
    }

    // For bare-connector uninstall, refusing removal of the sole installed connector providing a required org resource
    if (willUninstall && mountProvides(targetMount, required.provider, required.type) && !anotherMountProvides(required.provider, required.type)) {
      const label = required.deploysServer ? ORGANIZATION_REPOSITORY_LABEL : required.label;
      const identity =
        required.deploysServer && Option.isSome(maybeSourceRepository)
          ? resolveRepositoryIdentity(maybeSourceRepository.value.id)
          : {
              key: label.toLowerCase(),
              repository: label,
              label,
              maybeUrl: Option.none<string>(),
            };
      const matchingConnections = catalog.active.filter(
        (one) =>
          one.connector.mount === targetMount &&
          affectedConnectionIds.has(one.connectionId) &&
          one.types.some((type) => type.provider === required.provider && type.type === required.type),
      );
      if (matchingConnections.length === 0) {
        recordRepository(identity, "organization_repository", Option.none());
      } else {
        for (const connection of matchingConnections) {
          recordRepository(identity, "organization_repository", Option.some(connection.connectionId));
        }
      }
    }
  }

  // 5. Bare-connector-only checks: sole-provider workflow requirements and declared resources bound to `mount`
  if (willUninstall) {
    for (const workflow of workflows) {
      const declared = Object.values(Option.getOrElse(Option.fromUndefinedOr(workflow.graph.resources), () => ({})));
      for (const requirement of declared) {
        if (mountProvides(targetMount, requirement.provider, requirement.type) && !anotherMountProvides(requirement.provider, requirement.type)) {
          recordWorkflow(workflow.name, "required_by_workflow", Option.none());
        }
      }
    }

    for (const resource of declaredResources) {
      if (resource.connector.mount !== targetMount) continue;
      recordDeclaredResource({
        provider: resource.provider,
        resourceType: resource.resourceType,
        id: resource.id,
      });
      if (resource.provider === "git-host" && resource.resourceType === "repository" && resource.id !== "*") {
        const identity = resolveRepositoryIdentity(resource.id);
        recordRepository(identity, "declared_resource", Option.none());
      }
    }
  }

  const workflowDependencies: Array<DisconnectWorkflowDependency> = [...workflowMap.entries()].map(([workflow, entry]) => ({
    workflow,
    reasons: orderReasons(entry.reasons, WORKFLOW_REASON_ORDER),
    connectionIds: sortedStrings(entry.connectionIds),
  }));
  workflowDependencies.sort((a, b) => a.workflow.localeCompare(b.workflow));

  const repositoryDependencies: Array<DisconnectRepositoryDependency> = [...repositoryMap.values()].map((entry) => ({
    repository: entry.repository,
    label: entry.label,
    ...Record.getSomes({ url: entry.maybeUrl }),
    reasons: orderReasons(entry.reasons, REPOSITORY_REASON_ORDER),
    connectionIds: sortedStrings(entry.connectionIds),
  }));
  repositoryDependencies.sort((a, b) => {
    const orgDiff = Number(b.label === ORGANIZATION_REPOSITORY_LABEL) - Number(a.label === ORGANIZATION_REPOSITORY_LABEL);
    if (orgDiff !== 0) return orgDiff;
    const labelDiff = a.label.localeCompare(b.label);
    return labelDiff !== 0 ? labelDiff : a.repository.localeCompare(b.repository);
  });

  const declaredResourceDependencies: Array<DisconnectDeclaredResourceDependency> = [...declaredResourceMap.values()];
  declaredResourceDependencies.sort((a, b) => {
    const providerDiff = a.provider.localeCompare(b.provider);
    if (providerDiff !== 0) return providerDiff;
    const typeDiff = a.resourceType.localeCompare(b.resourceType);
    return typeDiff !== 0 ? typeDiff : a.id.localeCompare(b.id);
  });

  return {
    workflows: workflowDependencies,
    repositories: repositoryDependencies,
    declaredResources: declaredResourceDependencies,
  };
};

/** Returns true if any workflow, repository, or declared resource blocks disconnecting or uninstalling the target. */
export const hasBlockingDependencies = (dependencies: DisconnectDependencies): boolean =>
  dependencies.workflows.length > 0 || dependencies.repositories.length > 0 || dependencies.declaredResources.length > 0;

/** Formats a concise human-readable refusal message naming all blocking workflows, repositories, and declared resources. */
export const formatDependencyRefusalReason = (dependencies: DisconnectDependencies, targetLabel: string): string => {
  const parts: Array<string> = [];
  if (dependencies.workflows.length > 0) {
    parts.push(`workflows (${dependencies.workflows.map(({ workflow }) => workflow).join(", ")})`);
  }
  if (dependencies.repositories.length > 0) {
    parts.push(`repositories (${dependencies.repositories.map(({ label }) => label).join(", ")})`);
  }
  if (dependencies.declaredResources.length > 0) {
    const labels = dependencies.declaredResources.map(({ provider, resourceType, id }) => `${provider}.${resourceType} "${id}"`).join(", ");
    parts.push(`declared resources (${labels})`);
  }
  if (parts.length === 0) return `Cannot disconnect ${targetLabel} because it still has active dependencies.`;
  return `Cannot disconnect ${targetLabel} because it is still used by ${parts.join("; ")}.`;
};

const targetLabelOf = (target: DisconnectTarget, resolved: ResolvedDisconnectTarget): string => {
  if (target.kind === "connector") return `connector ${resolved.connector.identity.system}`;
  const maybeFirst = Array.head(resolved.accounts);
  return Option.match(maybeFirst, {
    onNone: () => resolved.connector.identity.system,
    onSome: ({ ref }) => ref,
  });
};

const usageFromDisconnectState = (
  input: {
    readonly workflows: ReadonlyArray<OrganizationWorkflow>;
    readonly declaredResources: ReadonlyArray<OrganizationResource>;
    readonly hasRepositoryAccounts: boolean;
  },
  state: DisconnectState,
): CatalogUsageContext => {
  const nameById = new Map(state.knownRepositories.map(({ id, name }) => [id, name]));
  return {
    workflows: input.workflows,
    declaredResources: input.declaredResources,
    knownRepositories: state.knownRepositories,
    repositoryAccounts: state.repositoryAccountPins.map((pin) => {
      const fallbackName = Option.getOrElse(Option.fromUndefinedOr(nameById.get(pin.repositoryId)), () => pin.repositoryId);
      return {
        id: pin.repositoryId,
        name: Option.getOrElse(pin.name, () => fallbackName),
        connectionId: Option.some(pin.connectionId),
      };
    }),
    hasRepositoryAccounts: input.hasRepositoryAccounts,
    maybeScopedRepository: Option.none(),
  };
};

const readStoredDisconnectState = async (
  ctx: InventoryReader & { readonly db: Pick<GenericDatabaseReader<DisconnectModel>, "query"> },
  input: {
    readonly organization: string;
    readonly installed: ReadonlyArray<InstalledConnector>;
    readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>;
  },
): Promise<DisconnectState> => {
  const [cliState, dbKnownRepos, dbPins] = await Promise.all([
    readStoredCliState(ctx.db, input.organization),
    rowsOf(() => ctx.db.query("automationRepositories").withIndex("by_creation_time").take(512)),
    rowsOf(() => ctx.db.query("repositoryConnectorAccounts").withIndex("by_creation_time").take(512)),
  ]);

  const knownById = new Map<string, Repository>();
  if (Option.isSome(input.maybeRepositoryAccounts)) {
    const apiKnown = await input.maybeRepositoryAccounts.value.knownRepositories(ctx).catch(() => []);
    for (const repo of apiKnown) {
      knownById.set(repo.id, { id: repo.id, name: repo.name });
    }
  }
  for (const repo of dbKnownRepos) {
    if (!knownById.has(repo.id)) knownById.set(repo.id, { id: repo.id, name: repo.name });
  }
  const knownRepositories = [...knownById.values()];

  const pinsByKey = new Map<string, RepositoryAccountPin>();
  const recordPin = (pin: RepositoryAccountPin) => {
    const key = `${pin.mount}:${pin.repositoryId}:${pin.connectionId}`;
    const maybeExisting = Option.fromUndefinedOr(pinsByKey.get(key));
    if (Option.isNone(maybeExisting) || (Option.isNone(maybeExisting.value.name) && Option.isSome(pin.name))) {
      pinsByKey.set(key, pin);
    }
  };

  if (Option.isSome(input.maybeRepositoryAccounts)) {
    const accounts = input.maybeRepositoryAccounts.value;
    for (const { mount } of input.installed) {
      if (!accounts.supportsMultipleAccounts(mount)) continue;
      try {
        const listed = await accounts.list(ctx, mount, Option.some(knownRepositories));
        for (const repo of listed) {
          const maybeConnectionId = Option.fromNullOr(repo.connectionId);
          if (Option.isNone(maybeConnectionId)) continue;
          recordPin({
            mount,
            repositoryId: repo.id,
            name: Option.some(repo.name),
            connectionId: maybeConnectionId.value,
          });
        }
      } catch {
        // Schemas without repository account tables fall back cleanly.
      }
    }
  }

  for (const row of dbPins) {
    const maybeRepo = Option.fromUndefinedOr(knownById.get(row.repositoryId));
    recordPin({
      mount: row.mount,
      repositoryId: row.repositoryId,
      name: Option.map(maybeRepo, ({ name }) => name),
      connectionId: `${row.mount}:${row.connection}`,
    });
  }

  return {
    cliState,
    knownRepositories,
    repositoryAccountPins: [...pinsByKey.values()],
  };
};

const readDisconnectState = async (ctx: Pick<GenericActionCtx<GenericDataModel>, "runQuery">, module: string): Promise<DisconnectState> => {
  const reference = makeFunctionReference<"query", DefaultFunctionArgs, unknown>(`${module}:_disconnectState`);
  try {
    const maybeDecoded = Schema.decodeUnknownOption(DisconnectStateSchema)(await ctx.runQuery(reference, {}));
    if (Option.isSome(maybeDecoded)) return maybeDecoded.value;
  } catch {
    // Fall back to _cliState if _disconnectState is unavailable in a custom harness.
  }
  return {
    cliState: await readCliState(ctx, module),
    knownRepositories: [],
    repositoryAccountPins: [],
  };
};

/**
 * Atomic single-account disconnect, bare-connector disconnect-all + uninstall, read-only preview, and hardened legacy
 * `connectors:disconnect` action.
 */
export const disconnectFunctions = (
  input: TeamAuthSettings & {
    readonly organization: string;
    readonly installed: ReadonlyArray<InstalledConnector>;
    readonly components: Readonly<Record<string, object>>;
    readonly module: string;
    readonly dependenciesModule: string;
    readonly workflows: ReadonlyArray<OrganizationWorkflow>;
    readonly declaredResources: ReadonlyArray<OrganizationResource>;
    readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>;
    readonly maybeUninstallConnector: Option.Option<UninstallConnector>;
    readonly records: ConnectRecords;
  },
) => {
  const {
    organization,
    installed,
    components,
    module,
    dependenciesModule,
    workflows,
    declaredResources,
    maybeRepositoryAccounts,
    maybeUninstallConnector,
    records,
  } = input;
  const caller = { organization, maybeTeams: input.maybeTeams, teamsModule: input.teamsModule };
  const inventory = new ConnectorInventory({ organization, installed, components });
  const usageContext = {
    workflows,
    declaredResources,
    hasRepositoryAccounts: Option.isSome(maybeRepositoryAccounts),
  };

  return {
    /** Internal snapshot of CLI bindings, known repositories, and repository account pins for disconnect actions. */
    _disconnectState: internalQuery({
      args: {},
      handler: async (ctx) => {
        const state = await readStoredDisconnectState(ctx, {
          organization,
          installed,
          maybeRepositoryAccounts,
        });
        return Schema.encodeSync(DisconnectStateSchema)(state);
      },
    }),

    /**
     * Read-only, snapshot-isolated preview of disconnecting an account, a specific connection, or an entire connector
     * (with uninstall). Strictly restricted to organization owners / `connectors:manage`.
     */
    previewDisconnect: query({
      args: disconnectPreviewArgsFields,
      returns: disconnectPreviewResultValidator,
      handler: async (ctx, args): Promise<DisconnectPreviewResult> => {
        const owner = await ownerOf(ctx, { ...caller, sessionToken: args.sessionToken });
        if (Result.isFailure(owner)) return owner.failure;
        const disconnectState = await readStoredDisconnectState(ctx, {
          organization,
          installed,
          maybeRepositoryAccounts,
        });
        const catalog = await readCatalog(
          ctx,
          { organization, installed, components },
          disconnectState.cliState,
          usageFromDisconnectState(usageContext, disconnectState),
        );
        const resolved = resolveDisconnectTarget({ target: args.target, installed, catalog });
        if (Result.isFailure(resolved)) return refused(resolved.failure);
        const targetInfo = resolved.success;
        const affectedConnectionIds = new Set(targetInfo.accounts.map(({ connectionId }) => connectionId));
        const dependencies = disconnectDependenciesOf({
          targetMount: targetInfo.connector.mount,
          affectedConnectionIds,
          willUninstall: targetInfo.willUninstall,
          installed,
          catalog,
          state: disconnectState.cliState,
          workflows,
          declaredResources,
          knownRepositories: disconnectState.knownRepositories,
          repositoryAccountPins: disconnectState.repositoryAccountPins,
          hasRepositoryAccounts: Option.isSome(maybeRepositoryAccounts),
          maybeSourceRepository: Result.getSuccess(sourceRepositoryOf(process.env)),
        });
        return {
          status: "preview",
          organization,
          target: args.target,
          connector: targetInfo.connector.identity.system,
          mount: targetInfo.connector.mount,
          packageName: targetInfo.packageName,
          willUninstall: targetInfo.willUninstall,
          accounts: targetInfo.accounts.map(toPublicAccount),
          confirmedConnectionIds: targetInfo.accounts.map(({ connectionId }) => connectionId),
          dependencies,
          blocked: hasBlockingDependencies(dependencies),
        };
      },
    }),

    /**
     * Executes a confirmed single-account disconnect or bare-connector disconnect-all + uninstall after re-checking
     * installation identity, confirmed account set, all live dependencies, and uninstall availability before mutating.
     * Strictly restricted to organization owners / `connectors:manage`.
     */
    executeDisconnect: action({
      args: disconnectExecuteArgsFields,
      returns: disconnectExecuteResultValidator,
      handler: async (ctx, args): Promise<DisconnectExecuteResult> => {
        // 1. Authenticate & authorize `connectors:manage` (`ownerOf`).
        const owner = await ownerOf(ctx, { ...caller, sessionToken: args.sessionToken });
        if (Result.isFailure(owner)) return owner.failure;

        const forgetUnreadable = Option.contains(Option.fromUndefinedOr(args.forgetUnreadable), true);
        if (forgetUnreadable && args.target.kind !== "connection") {
          return refused("forgetUnreadable is only supported when disconnecting a specific connection.");
        }
        if (new Set(args.expectedConnectionIds).size !== args.expectedConnectionIds.length) {
          return refused("expectedConnectionIds must not contain duplicate connection IDs.");
        }

        // 2. Read live state & catalog and validate/resolve target.
        const disconnectState = await readDisconnectState(ctx, module);
        const catalog = await readCatalog(
          ctx,
          { organization, installed, components },
          disconnectState.cliState,
          usageFromDisconnectState(usageContext, disconnectState),
        );
        const resolved = resolveDisconnectTarget({ target: args.target, installed, catalog });
        if (Result.isFailure(resolved)) return refused(resolved.failure);
        const targetInfo = resolved.success;

        // 3. Verify installation identity (mount + packageName) matches preview before any mutation.
        if (targetInfo.connector.mount !== args.expectedMount || targetInfo.packageName !== args.expectedPackageName) {
          const fromLabel = `${args.expectedMount} (${args.expectedPackageName})`;
          const toLabel = `${targetInfo.connector.mount} (${targetInfo.packageName})`;
          return {
            status: "installation_changed",
            organization,
            target: args.target,
            expectedMount: args.expectedMount,
            expectedPackageName: args.expectedPackageName,
            currentMount: targetInfo.connector.mount,
            currentPackageName: targetInfo.packageName,
            reason: `Connector installation changed from ${fromLabel} to ${toLabel}; run preview again to confirm.`,
          };
        }

        // 4. Verify confirmed account set as an exact unordered set.
        const currentConnectionIds = targetInfo.accounts.map(({ connectionId }) => connectionId);
        if (!accountSetMatches(args.expectedConnectionIds, currentConnectionIds)) {
          return {
            status: "account_set_changed",
            organization,
            target: args.target,
            connector: targetInfo.connector.identity.system,
            mount: targetInfo.connector.mount,
            expectedConnectionIds: [...args.expectedConnectionIds],
            currentConnectionIds: [...currentConnectionIds],
            currentAccounts: targetInfo.accounts.map(toPublicAccount),
            reason: `The connected accounts for ${targetInfo.connector.identity.system} changed since preview; run preview again to confirm.`,
          };
        }

        // 5. Pre-flight all confirmed accounts (presence, mount ownership, and `connection:disconnect` availability).
        for (const account of targetInfo.accounts) {
          const maybeAddress = inventory.findAddress(account.connectionId);
          if (
            account.mount !== targetInfo.connector.mount ||
            Option.isNone(maybeAddress) ||
            maybeAddress.value.connector.mount !== targetInfo.connector.mount ||
            maybeAddress.value.componentConnection !== account.componentConnection
          ) {
            return refused(`Connection ${account.connectionId} is no longer owned by mount ${targetInfo.connector.mount}.`);
          }
        }
        const maybeDisconnectFn =
          targetInfo.accounts.length > 0
            ? findComponentFunction<"action">(components, { mount: targetInfo.connector.mount, module: "connection", name: "disconnect" })
            : Option.none();
        if (targetInfo.accounts.length > 0 && Option.isNone(maybeDisconnectFn)) {
          return refused(`Connector ${targetInfo.connector.identity.system} does not support disconnecting accounts.`);
        }

        // 6. Re-check live workflow, repository, and declared-resource dependencies.
        const affectedConnectionIds = new Set(currentConnectionIds);
        const dependencies = disconnectDependenciesOf({
          targetMount: targetInfo.connector.mount,
          affectedConnectionIds,
          willUninstall: targetInfo.willUninstall,
          installed,
          catalog,
          state: disconnectState.cliState,
          workflows,
          declaredResources,
          knownRepositories: disconnectState.knownRepositories,
          repositoryAccountPins: disconnectState.repositoryAccountPins,
          hasRepositoryAccounts: Option.isSome(maybeRepositoryAccounts),
          maybeSourceRepository: Result.getSuccess(sourceRepositoryOf(process.env)),
        });
        if (hasBlockingDependencies(dependencies)) {
          return {
            status: "blocked_by_dependencies",
            organization,
            target: args.target,
            connector: targetInfo.connector.identity.system,
            mount: targetInfo.connector.mount,
            dependencies,
            reason: formatDependencyRefusalReason(dependencies, targetLabelOf(args.target, targetInfo)),
          };
        }

        // 7. For bare-connector teardown, pre-flight uninstall availability BEFORE disconnecting any account.
        if (targetInfo.willUninstall) {
          const availability = await checkUninstallAvailability(ctx, {
            package: targetInfo.packageName,
            maybeUninstallConnector,
            dependenciesModule,
            sessionToken: args.sessionToken,
          });
          if (Result.isFailure(availability)) return refused(availability.failure);
        }

        // 8. Mutate: disconnect each confirmed account and clear aliases & defaults.
        // Explicit `{ status: "refused" }` is a definitive non-mutation for that account; thrown or undecodable
        // connector/record failures are indeterminate (the account may already be disconnected) and propagate
        // so callers never receive a misleading zero-change refusal or untouched `remainingConnectionIds`.
        const disconnected: Array<DisconnectAccount> = [];
        const disconnectedIds: Array<string> = [];
        if (Option.isSome(maybeDisconnectFn)) {
          const disconnectFn = maybeDisconnectFn.value;
          for (const [index, account] of targetInfo.accounts.entries()) {
            const answer = await ctx.runAction(disconnectFn, {
              connection: account.componentConnection,
              organization,
              ...(forgetUnreadable ? { forgetUnreadable: true } : {}),
            });
            if (!isDisconnected(answer)) {
              const maybeRefused = Schema.decodeUnknownOption(Refused)(answer);
              if (Option.isNone(maybeRefused)) {
                const prefix = `Disconnect outcome for ${account.connectionId} is indeterminate`;
                throw new Error(`${prefix}: connector returned an unreadable response. Re-run preview to verify live state.`);
              }
              if (disconnected.length === 0) return refused(maybeRefused.value.reason);
              return {
                status: "partial_failure",
                organization,
                target: args.target,
                connector: targetInfo.connector.identity.system,
                mount: targetInfo.connector.mount,
                disconnected: [...disconnected],
                remainingConnectionIds: targetInfo.accounts.slice(index).map(({ connectionId }) => connectionId),
                failedStep: "disconnect_account",
                failedConnectionId: account.connectionId,
                reason: maybeRefused.value.reason,
              };
            }
            const deleteAliasRef = makeFunctionReference<"mutation", { connectionId: string }, unknown>(`${module}:_deleteConnectionAlias`);
            await ctx.runMutation(deleteAliasRef, { connectionId: account.connectionId });
            disconnected.push(toPublicAccount(account));
            disconnectedIds.push(account.connectionId);
          }
        }

        // 9. For bare-connector teardown, invoke uninstall after all confirmed accounts are disconnected.
        if (!targetInfo.willUninstall) {
          return {
            status: "disconnected",
            organization,
            target: args.target,
            connector: targetInfo.connector.identity.system,
            mount: targetInfo.connector.mount,
            disconnected: [...disconnected],
            connectionIds: [...disconnectedIds],
            uninstall: { status: "not_requested" },
          };
        }

        const uninstallOutcome = await uninstallConnector(ctx, {
          connector: targetInfo.connector.identity.system,
          mount: targetInfo.connector.mount,
          package: targetInfo.packageName,
          maybeUninstallConnector,
          dependenciesModule,
          sessionToken: args.sessionToken,
        });
        if (uninstallOutcome.status === "refused" || uninstallOutcome.status === "needsGitHost") {
          if (disconnected.length === 0) return refused(uninstallOutcome.reason);
          return {
            status: "partial_failure",
            organization,
            target: args.target,
            connector: targetInfo.connector.identity.system,
            mount: targetInfo.connector.mount,
            disconnected: [...disconnected],
            remainingConnectionIds: [],
            failedStep: "uninstall",
            reason: uninstallOutcome.reason,
          };
        }

        return {
          status: "disconnected",
          organization,
          target: args.target,
          connector: targetInfo.connector.identity.system,
          mount: targetInfo.connector.mount,
          disconnected: [...disconnected],
          connectionIds: [...disconnectedIds],
          uninstall: uninstallOutcome,
        };
      },
    }),

    /**
     * Legacy single-account disconnect (`<connector>.<id>` or `<mount>:<componentConnection>`), keeping its exact wire
     * contract while enforcing the same pre-mutation single-account dependency guard so no bypass exists.
     */
    disconnect: action({
      args: {
        connectionId: v.optional(v.string()),
        connection: v.optional(v.string()),
        forgetUnreadable: v.optional(v.boolean()),
        sessionToken: v.string(),
      },
      handler: async (ctx, args) => {
        const owner = await ownerOf(ctx, { ...caller, sessionToken: args.sessionToken });
        if (Result.isFailure(owner)) return owner.failure;
        const maybeNamed = Option.filter(
          Option.orElse(Option.fromUndefinedOr(args.connection), () => Option.fromUndefinedOr(args.connectionId)),
          (name) => name.trim() !== "",
        );
        if (Option.isNone(maybeNamed)) return refused("That account is not connected.");

        const disconnectState = await readDisconnectState(ctx, module);
        const catalog = await readCatalog(
          ctx,
          { organization, installed, components },
          disconnectState.cliState,
          usageFromDisconnectState(usageContext, disconnectState),
        );
        const maybeActive = findNamed(catalog.active, maybeNamed.value);
        const maybeOwn = Option.isSome(maybeActive)
          ? maybeActive
          : Option.flatMap(await inventory.findConnection(ctx, maybeNamed.value), () => inventory.findAddress(maybeNamed.value));
        if (Option.isNone(maybeOwn)) return refused("That account is not connected.");

        const { connector, componentConnection } = maybeOwn.value;
        const { mount } = connector;
        const connectionId = `${mount}:${componentConnection}`;
        const dependencies = disconnectDependenciesOf({
          targetMount: mount,
          affectedConnectionIds: new Set([connectionId]),
          willUninstall: false,
          installed,
          catalog,
          state: disconnectState.cliState,
          workflows,
          declaredResources,
          knownRepositories: disconnectState.knownRepositories,
          repositoryAccountPins: disconnectState.repositoryAccountPins,
          hasRepositoryAccounts: Option.isSome(maybeRepositoryAccounts),
          maybeSourceRepository: Result.getSuccess(sourceRepositoryOf(process.env)),
        });
        if (hasBlockingDependencies(dependencies)) {
          const label = Option.match(maybeActive, {
            onNone: () => connectionId,
            onSome: ({ ref }) => ref,
          });
          return refused(formatDependencyRefusalReason(dependencies, label));
        }

        const maybeDisconnectFn = findComponentFunction<"action">(components, { mount, module: "connection", name: "disconnect" });
        if (Option.isNone(maybeDisconnectFn)) return refused("Could not disconnect that account.");
        const result = await ctx.runAction(maybeDisconnectFn.value, {
          connection: componentConnection,
          organization,
          ...(Option.contains(Option.fromUndefinedOr(args.forgetUnreadable), true) ? { forgetUnreadable: true } : {}),
        });
        if (!isDisconnected(result)) return refused("Could not disconnect that account.");
        await records.forgetConnection(ctx, connectionId);
        return {
          status: "disconnected" as const,
          connectionId,
          ...Record.getSomes({ ref: Option.map(maybeActive, ({ ref }) => ref) }),
        };
      },
    }),
  };
};
