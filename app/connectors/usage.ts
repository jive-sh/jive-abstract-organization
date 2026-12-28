import type { OrganizationWorkflow } from "@jive-sh/workflow-platform";
import { Array, Option } from "effect";
import { ORGANIZATION_REQUIRED_RESOURCES } from "../required-resources";
import type { SourceRepository } from "../dependencies/source-repository";
import type { InstalledConnector } from "./inventory";

/** Consumer label for the organization's own deploying infrastructure repository. */
export const ORGANIZATION_REPOSITORY_LABEL = "Organization repository";

const resourceKey = (provider: string, resourceType: string): string => `${provider}/${resourceType}`;

const orderLabels = (labels: ReadonlySet<string>, priority: ReadonlyArray<string>): Array<string> => {
  const ordered: Array<string> = [];
  for (const label of priority) {
    if (labels.has(label) && !ordered.includes(label)) ordered.push(label);
  }
  const rest = [...labels].filter((label) => !ordered.includes(label)).sort((a, b) => a.localeCompare(b));
  return [...ordered, ...rest];
};

const requiredResourceLabel = (required: (typeof ORGANIZATION_REQUIRED_RESOURCES)[number]): string =>
  required.deploysServer ? ORGANIZATION_REPOSITORY_LABEL : required.label;

/**
 * Derives human-readable consumer labels needing each `{ provider, resourceType }` pair across the organization:
 * the organization's own required resources (`ORGANIZATION_REQUIRED_RESOURCES`), every installed workflow's declared
 * resources (`workflow.graph.resources`), and any live workflow `resourceBindings` rows.
 */
export const neededForByResource = (input: {
  readonly workflows: ReadonlyArray<OrganizationWorkflow>;
  readonly workflowResourceBindings: ReadonlyArray<{
    readonly workflow: string;
    readonly provider: string;
    readonly type: string;
  }>;
}): ((provider: string, resourceType: string) => Array<string>) => {
  const byKey = new Map<string, Set<string>>();
  const priorityLabels = ORGANIZATION_REQUIRED_RESOURCES.map(requiredResourceLabel);
  const record = (provider: string, resourceType: string, label: string) => {
    const key = resourceKey(provider, resourceType);
    const maybeExisting = Option.fromUndefinedOr(byKey.get(key));
    const bucket = Option.getOrElse(maybeExisting, () => new Set<string>());
    bucket.add(label);
    byKey.set(key, bucket);
  };

  for (const required of ORGANIZATION_REQUIRED_RESOURCES) {
    record(required.provider, required.type, requiredResourceLabel(required));
  }
  for (const workflow of input.workflows) {
    for (const declared of Object.values(Option.getOrElse(Option.fromUndefinedOr(workflow.graph.resources), () => ({})))) {
      record(declared.provider, declared.type, workflow.name);
    }
  }
  for (const binding of input.workflowResourceBindings) {
    record(binding.provider, binding.type, binding.workflow);
  }

  return (provider: string, resourceType: string): Array<string> =>
    Option.match(Option.fromUndefinedOr(byKey.get(resourceKey(provider, resourceType))), {
      onNone: () => [],
      onSome: (labels) => orderLabels(labels, priorityLabels),
    });
};

export interface ConnectionUsageTarget {
  readonly mount: string;
  readonly connectionId: string;
  readonly types: ReadonlyArray<{
    readonly provider: string;
    readonly type: string;
  }>;
  readonly enabled: ReadonlyArray<{
    readonly provider: string;
    readonly resourceType: string;
  }>;
}

/**
 * Derives human-readable consumer labels currently using each active `connectionId`: live workflow `resourceBindings`,
 * explicit `connectorRepositoryBindings`, pinned `repositoryAccounts`, and the active connection serving the
 * organization's deploying repository when no explicit pin overrides it.
 */
export const usedByConnection = (input: {
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly connections: ReadonlyArray<ConnectionUsageTarget>;
  readonly workflowResourceBindings: ReadonlyArray<{
    readonly workflow: string;
    readonly connection: string;
  }>;
  readonly cliBindings: ReadonlyArray<{
    readonly scopeKind: "repository" | "workflow";
    readonly scopeId: string;
    readonly provider: string;
    readonly connectionId: string;
  }>;
  readonly defaults: ReadonlyArray<{
    readonly provider: string;
    readonly connectionId: string;
  }>;
  readonly repositoryAccounts: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly connectionId: Option.Option<string>;
  }>;
  readonly hasRepositoryAccounts: boolean;
  readonly maybeSourceRepository: Option.Option<SourceRepository>;
}): ((connectionId: string) => Array<string>) => {
  const byConnection = new Map<string, Set<string>>();
  const activeIds = new Set(input.connections.map(({ connectionId }) => connectionId));
  const priorityLabels = ORGANIZATION_REQUIRED_RESOURCES.map(requiredResourceLabel);

  const record = (connectionId: string, label: string) => {
    const maybeExisting = Option.fromUndefinedOr(byConnection.get(connectionId));
    const bucket = Option.getOrElse(maybeExisting, () => new Set<string>());
    bucket.add(label);
    byConnection.set(connectionId, bucket);
  };

  const isSourceRepoScope = (scopeId: string): boolean =>
    Option.exists(input.maybeSourceRepository, (source) => scopeId === source.immutableId || scopeId.toLowerCase() === source.id);
  const isSourceRepoId = (repositoryId: string): boolean => Option.exists(input.maybeSourceRepository, (source) => repositoryId === source.immutableId);

  for (const binding of input.workflowResourceBindings) {
    record(binding.connection, binding.workflow);
  }
  for (const binding of input.cliBindings) {
    const label = binding.scopeKind === "workflow" ? binding.scopeId : isSourceRepoScope(binding.scopeId) ? ORGANIZATION_REPOSITORY_LABEL : binding.scopeId;
    record(binding.connectionId, label);
  }
  for (const repository of input.repositoryAccounts) {
    if (Option.isSome(repository.connectionId)) {
      record(repository.connectionId.value, isSourceRepoId(repository.id) ? ORGANIZATION_REPOSITORY_LABEL : repository.name);
    }
  }

  if (Option.isSome(input.maybeSourceRepository) && !input.hasRepositoryAccounts) {
    const activeMounts = new Set(input.connections.map(({ mount }) => mount));
    const replacedMounts = new Set(
      input.installed.flatMap((connector) => (activeMounts.has(connector.mount) ? connector.movesFrom.map(({ mount }) => mount) : [])),
    );
    for (const required of ORGANIZATION_REQUIRED_RESOURCES) {
      if (!required.deploysServer) continue;
      const hasExplicitSourceBinding = input.cliBindings.some(
        (binding) =>
          binding.scopeKind === "repository" &&
          binding.provider === required.provider &&
          isSourceRepoScope(binding.scopeId) &&
          activeIds.has(binding.connectionId),
      );
      if (hasExplicitSourceBinding) continue;
      const eligible = input.connections.filter(
        ({ mount, types, enabled }) =>
          !replacedMounts.has(mount) &&
          types.some((one) => one.provider === required.provider && one.type === required.type) &&
          (enabled.length === 0 || enabled.some((one) => one.provider === required.provider && one.resourceType === required.type)),
      );
      const maybeConfiguredDefault = Option.flatMap(
        Array.findLast(input.defaults, (one) => one.provider === required.provider),
        (choice) => Array.findFirst(eligible, ({ connectionId }) => connectionId === choice.connectionId),
      );
      const maybeServing = Option.orElse(maybeConfiguredDefault, () => (eligible.length === 1 ? Array.head(eligible) : Option.none()));
      if (Option.isSome(maybeServing)) record(maybeServing.value.connectionId, requiredResourceLabel(required));
    }
  }

  return (connectionId: string): Array<string> =>
    Option.match(Option.fromUndefinedOr(byConnection.get(connectionId)), {
      onNone: () => [],
      onSome: (labels) => orderLabels(labels, priorityLabels),
    });
};
