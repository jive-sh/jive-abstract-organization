import type { OrganizationWorkflow } from "@jive-sh/workflow-platform";
import { v, type Infer } from "convex/values";
import { Array, Option } from "effect";
import { ORGANIZATION_REQUIRED_RESOURCES } from "../required-resources";
import type { SourceRepository } from "../dependencies/source-repository";
import type { OrganizationResource } from "../teams/index";
import type { InstalledConnector } from "./inventory";
import type { Repository } from "./repository-accounts";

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
export const neededForByResource = (
  input: {
    readonly workflows: ReadonlyArray<OrganizationWorkflow>;
    readonly workflowResourceBindings: ReadonlyArray<{
      readonly workflow: string;
      readonly provider: string;
      readonly type: string;
    }>;
  },
  includeOrganizationRequired = true,
): ((provider: string, resourceType: string) => Array<string>) => {
  const byKey = new Map<string, Set<string>>();
  const priorityLabels = ORGANIZATION_REQUIRED_RESOURCES.map(requiredResourceLabel);
  const record = (provider: string, resourceType: string, label: string) => {
    const key = resourceKey(provider, resourceType);
    const maybeExisting = Option.fromUndefinedOr(byKey.get(key));
    const bucket = Option.getOrElse(maybeExisting, () => new Set<string>());
    bucket.add(label);
    byKey.set(key, bucket);
  };

  if (includeOrganizationRequired) {
    for (const required of ORGANIZATION_REQUIRED_RESOURCES) {
      record(required.provider, required.type, requiredResourceLabel(required));
    }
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

export const neededByValidator = v.object({
  workflows: v.array(v.string()),
  repositories: v.array(v.string()),
});
export type NeededBy = Infer<typeof neededByValidator>;

const repositorySlug = /^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/;

/**
 * Derives structured consumer lists (`workflows` and `repositories`) needing each `{ provider, resourceType }` pair
 * across the organization, optionally scoped to a specific connector `mount` for IaC-declared repositories.
 */
export const neededByResource = (
  input: {
    readonly workflows: ReadonlyArray<OrganizationWorkflow>;
    readonly workflowResourceBindings: ReadonlyArray<{
      readonly workflow: string;
      readonly provider: string;
      readonly type: string;
    }>;
    readonly cliBindings: ReadonlyArray<{
      readonly scopeKind: "repository" | "workflow";
      readonly scopeId: string;
      readonly provider: string;
      readonly maybeResource: Option.Option<string>;
    }>;
    readonly declaredResources: ReadonlyArray<OrganizationResource>;
    readonly knownRepositories: ReadonlyArray<Repository>;
    readonly repositoryAccounts: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
    }>;
    readonly maybeSourceRepository: Option.Option<SourceRepository>;
  },
  includeOrganizationRequired = true,
) => {
  const workflowsByKey = new Map<string, Set<string>>();
  const recordWorkflow = (provider: string, resourceType: string, workflow: string) => {
    const key = resourceKey(provider, resourceType);
    const bucket = Option.getOrElse(Option.fromUndefinedOr(workflowsByKey.get(key)), () => new Set<string>());
    bucket.add(workflow);
    workflowsByKey.set(key, bucket);
  };

  for (const workflow of input.workflows) {
    for (const declared of Object.values(Option.getOrElse(Option.fromUndefinedOr(workflow.graph.resources), () => ({})))) {
      recordWorkflow(declared.provider, declared.type, workflow.name);
    }
  }
  for (const binding of input.workflowResourceBindings) {
    recordWorkflow(binding.provider, binding.type, binding.workflow);
  }

  const { maybeSourceRepository } = input;
  const isSourceRepoScope = (scopeId: string): boolean =>
    Option.exists(maybeSourceRepository, (source) => scopeId === source.immutableId || scopeId.toLowerCase() === source.id.toLowerCase());
  const repositories = [...input.repositoryAccounts, ...input.knownRepositories];
  const byId = new Map(repositories.map(({ id, name }) => [id, name]));
  const byName = new Map(repositories.map(({ name }) => [name.toLowerCase(), name]));
  const resolveRepositoryScope = (scopeId: string): Option.Option<string> => {
    if (Option.isSome(maybeSourceRepository) && isSourceRepoScope(scopeId)) {
      return Option.some(maybeSourceRepository.value.id);
    }
    const maybeName = Option.orElse(Option.fromUndefinedOr(byId.get(scopeId)), () => Option.fromUndefinedOr(byName.get(scopeId.toLowerCase())));
    if (Option.isSome(maybeName)) return maybeName;
    return repositorySlug.test(scopeId) ? Option.some(scopeId) : Option.none();
  };

  return (provider: string, resourceType: string, maybeMount: Option.Option<string> = Option.none()): NeededBy => {
    const workflowNames = new Set(Option.getOrElse(Option.fromUndefinedOr(workflowsByKey.get(resourceKey(provider, resourceType))), () => new Set<string>()));
    const repositoryNames = new Map<string, string>();
    const recordRepository = (name: string) => {
      const key = name.toLowerCase();
      if (!repositoryNames.has(key)) repositoryNames.set(key, name);
    };

    if (includeOrganizationRequired) {
      for (const required of ORGANIZATION_REQUIRED_RESOURCES) {
        if (required.provider !== provider || required.type !== resourceType) continue;
        recordRepository(required.deploysServer && Option.isSome(maybeSourceRepository) ? maybeSourceRepository.value.id : requiredResourceLabel(required));
      }
    }

    if (provider === "git-host" && resourceType === "repository") {
      for (const resource of input.declaredResources) {
        if (resource.provider !== "git-host" || resource.resourceType !== "repository" || resource.id === "*") continue;
        if (Option.isSome(maybeMount) && resource.connector.mount !== maybeMount.value) continue;
        recordRepository(resource.id);
      }
    }

    for (const binding of input.cliBindings) {
      if (binding.provider !== provider) continue;
      if (Option.isSome(binding.maybeResource) && binding.maybeResource.value !== resourceType) continue;
      if (binding.scopeKind === "workflow") {
        workflowNames.add(binding.scopeId);
      } else {
        const maybeResolved = resolveRepositoryScope(binding.scopeId);
        if (Option.isSome(maybeResolved)) recordRepository(maybeResolved.value);
      }
    }

    return {
      workflows: [...workflowNames].sort((a, b) => a.localeCompare(b)),
      repositories: [...repositoryNames.values()].sort((a, b) => a.localeCompare(b)),
    };
  };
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

export const usedByItem = v.union(
  v.object({
    kind: v.literal("workflow"),
    label: v.string(),
    workflow: v.string(),
  }),
  v.object({
    kind: v.literal("repository"),
    label: v.string(),
    repository: v.string(),
    url: v.optional(v.string()),
  }),
);
export type UsedByItem = Readonly<Infer<typeof usedByItem>>;

interface ConnectionBindings {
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
}

/** Repository names can resolve CLI bindings independently of account pins. */
type ConnectionUsage = ConnectionBindings | (ConnectionBindings & { readonly knownRepositories: ReadonlyArray<Repository> });

/** Resolve live bindings, account pins and the deploying repository once for both connector queries. */
export const usedByItemsConnection = (input: ConnectionUsage): ((connectionId: string) => Array<UsedByItem>) => {
  const byConnection = new Map<string, Map<string, UsedByItem>>();
  const activeIds = new Set(input.connections.map(({ connectionId }) => connectionId));

  const record = (connectionId: string, item: UsedByItem) => {
    const bucket = Option.getOrElse(Option.fromUndefinedOr(byConnection.get(connectionId)), () => new Map<string, UsedByItem>());
    bucket.set(`${item.kind}:${item.label.toLowerCase()}`, item);
    byConnection.set(connectionId, bucket);
  };
  const recordWorkflow = (connectionId: string, workflow: string) => record(connectionId, { kind: "workflow", label: workflow, workflow });
  const recordRepository = (connectionId: string, repository: string, label = repository) =>
    record(connectionId, {
      kind: "repository",
      label,
      repository,
      ...(repositorySlug.test(repository) ? { url: `https://github.com/${repository}` } : {}),
    });

  const { maybeSourceRepository } = input;
  const isSourceRepoScope = (scopeId: string): boolean =>
    Option.exists(maybeSourceRepository, (source) => scopeId === source.immutableId || scopeId.toLowerCase() === source.id);

  for (const binding of input.workflowResourceBindings) {
    recordWorkflow(binding.connection, binding.workflow);
  }
  const knownRepositories = "knownRepositories" in input ? input.knownRepositories : [];
  const repositories = [...input.repositoryAccounts, ...knownRepositories];
  const byId = new Map(repositories.map(({ id, name }) => [id, name]));
  const byName = new Map(repositories.map(({ name }) => [name.toLowerCase(), name]));
  for (const { scopeKind, scopeId, connectionId } of input.cliBindings) {
    if (scopeKind === "workflow") {
      recordWorkflow(connectionId, scopeId);
    } else if (Option.isSome(maybeSourceRepository) && isSourceRepoScope(scopeId)) {
      recordRepository(connectionId, maybeSourceRepository.value.id, ORGANIZATION_REPOSITORY_LABEL);
    } else {
      const maybeName = Option.orElse(Option.fromUndefinedOr(byId.get(scopeId)), () => Option.fromUndefinedOr(byName.get(scopeId.toLowerCase())));
      if (Option.isSome(maybeName)) recordRepository(connectionId, maybeName.value);
      else if (repositorySlug.test(scopeId)) recordRepository(connectionId, scopeId);
    }
  }
  for (const { id, name, connectionId } of input.repositoryAccounts) {
    if (Option.isNone(connectionId)) continue;
    if (Option.isSome(maybeSourceRepository) && id === maybeSourceRepository.value.immutableId) {
      recordRepository(connectionId.value, maybeSourceRepository.value.id, ORGANIZATION_REPOSITORY_LABEL);
    } else {
      recordRepository(connectionId.value, name);
    }
  }

  if (Option.isSome(maybeSourceRepository) && !input.hasRepositoryAccounts) {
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
      if (Option.isSome(maybeServing)) recordRepository(maybeServing.value.connectionId, maybeSourceRepository.value.id, requiredResourceLabel(required));
    }
  }

  return (connectionId) =>
    Option.match(Option.fromUndefinedOr(byConnection.get(connectionId)), {
      onNone: () => [],
      onSome: (items) =>
        [...items.values()].sort(
          (a, b) => Number(b.label === ORGANIZATION_REPOSITORY_LABEL) - Number(a.label === ORGANIZATION_REPOSITORY_LABEL) || a.label.localeCompare(b.label),
        ),
    });
};

export const usedByConnection = (input: ConnectionUsage): ((connectionId: string) => Array<string>) => {
  const itemsOf = usedByItemsConnection(input);
  return (connectionId) => itemsOf(connectionId).map(({ label }) => label);
};
