import type { resourceTables } from "@jive-sh/workflow-platform";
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
import { Array, Option, Predicate, Record, Result, Schema } from "effect";
import type { ResolvedConnection } from "../../src/shared/connectors-on";
import {
  RepositorySubmodulesOutcomeSchema,
  isCanonicalGitHostRepositoryId,
  isValidRepositorySubmoduleCommit,
  readRepositorySubmodulesArgsFields,
  readRepositorySubmodulesResultValidator,
  resolveRepositoryReadConnectionArgsFields,
  resolveRepositoryReadConnectionResultValidator,
  validateSubmoduleEntries,
  type ReadRepositorySubmodulesResult,
  type ResolveRepositoryReadConnectionResult,
} from "../../src/shared/repository-submodules";
import { resolvePersonCaller, type PersonCaller } from "../callers";
import { sourceRepositoryOf } from "../dependencies/source-repository";
import { isCiSessionToken } from "../session-sync/ci-session";
import { COMPUTE_SESSION_PREFIX } from "../session-sync/crypto";
import { DEFAULT_SESSION_SYNC_MODULE, type sessionSyncTables } from "../session-sync/index";
import {
  authorizePersonCapability,
  resolvePersonTeams,
  type OrganizationResource,
  type ResourceGrantPermission,
  type TeamAuthCtx,
  type teamTables,
} from "../teams/index";
import { enforceKnownActionTwoFactor, permissionForSchemaAction, type TwoFactorSettings } from "../two-factor/index";
import {
  authorizeConnectorAction,
  effectiveAuthzPolicy,
  operationExecutionOf,
  operationOwnerTarget,
  resolveAuthorizedActionImmutableIds,
  specTakesOwner,
  type ConnectorActionSchema,
  type ConnectorOperationExecution,
  type EnabledResourceEntry,
  type OrganizationAuthzSettings,
} from "./authorization";
import { readCatalog, type ActiveConnection, type Catalog } from "./catalog";
import { CliState, findNamed, readCliState, readStoredCliState } from "./cli-state";
import { parseConnectionSpecifier, type connectorCliTables } from "./cli-tables";
import { findComponentFunction } from "./component-function";
import { connectionProvides } from "./connection-selection";
import type { InstalledConnector, InventoryReader } from "./inventory";
import type { Repository, RepositoryAccounts, repositoryAccountTables } from "./repository-accounts";
import { NOOP_CONNECTOR_TELEMETRY_EMITTER, type ConnectorInvocationOutcome, type ConnectorTelemetryEmitter } from "./telemetry";

const GIT_HOST_PROVIDER = "git-host";
const REPOSITORY_RESOURCE = "repository";
const SUBMODULES_ACTION = "submodules";
const GIT_HOST_REPOSITORY_TARGET = { provider: GIT_HOST_PROVIDER, resource: REPOSITORY_RESOURCE } as const;
const CONTROL_OR_WHITESPACE_PATTERN = /[\s\p{Cc}\p{Cf}]/u;

type CoreRepositoryReadTables = typeof connectorCliTables & typeof repositoryAccountTables & typeof teamTables;
type RepositoryReadTables = CoreRepositoryReadTables & typeof sessionSyncTables & Pick<typeof resourceTables, "resourceBindings">;

type RepositoryReadModel = DataModelFromSchemaDefinition<SchemaDefinition<RepositoryReadTables, true>>;

const query: QueryBuilder<RepositoryReadModel, "public"> = queryGeneric;
const internalQuery: QueryBuilder<RepositoryReadModel, "internal"> = internalQueryGeneric;
const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;

const RepositoryReadStateSchema = Schema.Struct({
  cliState: CliState,
  knownRepositories: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
});
type RepositoryReadState = typeof RepositoryReadStateSchema.Type;

const StrictConnectorRefusedSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});

const refused = (reason: string) => ({ status: "refused" as const, reason });

const isSafeImmutableIdArgument = (value: string): boolean => value.length > 0 && !CONTROL_OR_WHITESPACE_PATTERN.test(value) && !value.includes("/");

const isNumericScopeId = (scopeId: string): boolean => scopeId.length > 0 && !scopeId.includes("/");

const isRepositoryResourceEnabled = (maybeEnabled: Option.Option<ReadonlyArray<EnabledResourceEntry>>): boolean => {
  if (Option.isNone(maybeEnabled)) return true;
  return maybeEnabled.value.some((one) => one.provider === GIT_HOST_PROVIDER && one.resourceType === REPOSITORY_RESOURCE);
};

const advertisesSubmodulesWhenSchemaPresent = (connection: ActiveConnection): boolean => {
  return Option.match(connection.maybeProviders, {
    onNone: () => true,
    onSome: (providers) => {
      const maybeProvider = Array.findFirst(providers, (one) => one.provider === GIT_HOST_PROVIDER);
      const maybeRepo = Option.flatMap(maybeProvider, ({ resourceTypes }) => Array.findFirst(resourceTypes, ({ name }) => name === REPOSITORY_RESOURCE));
      return Option.exists(maybeRepo, ({ operations }) => operations.some((op) => op.name === SUBMODULES_ACTION));
    },
  });
};

const rowsOf = async <Row>(read: () => Promise<ReadonlyArray<Row>>): Promise<ReadonlyArray<Row>> => {
  try {
    return await read();
  } catch {
    return [];
  }
};

interface ReadStoredRepositoryReadStateInput {
  readonly organization: string;
  readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>;
}

const readStoredRepositoryReadState = async (
  ctx: InventoryReader & { readonly db: Pick<GenericDatabaseReader<RepositoryReadModel>, "query"> },
  input: ReadStoredRepositoryReadStateInput,
): Promise<RepositoryReadState> => {
  const [cliState, dbKnownRepos] = await Promise.all([
    readStoredCliState(ctx.db, input.organization),
    rowsOf(() => ctx.db.query("automationRepositories").withIndex("by_creation_time").take(512)),
  ]);
  const knownById = new Map<string, Repository>();
  const maybeSource = Result.getSuccess(sourceRepositoryOf(process.env));
  if (Option.isSome(maybeSource)) {
    knownById.set(maybeSource.value.immutableId, { id: maybeSource.value.immutableId, name: maybeSource.value.id });
  }
  if (Option.isSome(input.maybeRepositoryAccounts)) {
    const apiKnown = await input.maybeRepositoryAccounts.value.knownRepositories(ctx).catch(() => []);
    for (const repo of apiKnown) {
      knownById.set(repo.id, { id: repo.id, name: repo.name });
    }
  }
  for (const repo of dbKnownRepos) {
    if (!knownById.has(repo.id)) knownById.set(repo.id, { id: repo.id, name: repo.name });
  }
  return {
    cliState,
    knownRepositories: [...knownById.values()],
  };
};

const readRepositoryReadState = async (ctx: Pick<GenericActionCtx<GenericDataModel>, "runQuery">, module: string): Promise<RepositoryReadState> => {
  const reference = makeFunctionReference<"query", DefaultFunctionArgs, unknown>(`${module}:_repositoryReadState`);
  try {
    const maybeDecoded = Schema.decodeUnknownOption(RepositoryReadStateSchema)(await ctx.runQuery(reference, {}));
    if (Option.isSome(maybeDecoded)) return maybeDecoded.value;
  } catch {
    // Fall back to _cliState plus env source repository if _repositoryReadState is unavailable in a custom harness.
  }
  const maybeSource = Result.getSuccess(sourceRepositoryOf(process.env));
  return {
    cliState: await readCliState(ctx, module),
    knownRepositories: Option.match(maybeSource, {
      onNone: () => [],
      onSome: (source) => [{ id: source.immutableId, name: source.id }],
    }),
  };
};

interface CollectCallerRepositoryReadGrantsInput {
  readonly organization: string;
  readonly person: PersonCaller;
  readonly settings: OrganizationAuthzSettings;
}

interface CallerRepositoryReadGrants {
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
  readonly grants: ReadonlyArray<ResourceGrantPermission>;
}

const collectCallerRepositoryReadGrants = async (ctx: TeamAuthCtx, input: CollectCallerRepositoryReadGrantsInput): Promise<CallerRepositoryReadGrants> => {
  const maybePolicy = effectiveAuthzPolicy(input.organization, input.settings);
  if (Option.isNone(maybePolicy)) {
    return { declaredResources: [], grants: [] };
  }
  const policy = maybePolicy.value;
  const effectiveTeams = await resolvePersonTeams(ctx, {
    organization: input.organization,
    person: input.person,
    policy: policy.teamPolicy,
    teamsModule: input.settings.teamsModule,
  });
  const grants: Array<ResourceGrantPermission> = [];
  for (const teamName of effectiveTeams) {
    const maybeTeam = Record.get(policy.teamPolicy.teamsByName, teamName);
    if (Option.isNone(maybeTeam)) continue;
    for (const grant of maybeTeam.value.resourceGrants) {
      if (grant.resourceType === REPOSITORY_RESOURCE && (grant.provider === GIT_HOST_PROVIDER || grant.provider === "") && grant.permissions.includes("read")) {
        grants.push(grant);
      }
    }
  }
  return {
    declaredResources: policy.declaredResources,
    grants,
  };
};

export interface RepositoryReadSelectionInput {
  readonly repository: string;
  readonly maybeCallerImmutableId: Option.Option<string>;
  readonly state: CliState;
  readonly catalog: Catalog;
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
  readonly callerRepositoryReadGrants: ReadonlyArray<ResourceGrantPermission>;
  readonly knownRepositories: ReadonlyArray<Repository>;
}

/**
 * Pure, authoritative per-repository read connection selection for a member.
 *
 * Security invariants:
 * - Strictly scoped to `input.repository`; never discloses unrelated repositories or bindings.
 * - Numeric immutable IDs are established ONLY from authoritative org-side records (`declaredResources`, matching caller
 *   `resourceGrants`, `knownRepositories`). `maybeCallerImmutableId` NEVER establishes a name↔ID mapping on its own and
 *   NEVER triggers a numeric binding lookup for an unmapped repository; it only fails closed (`conflict`) if it disagrees
 *   with an authoritative org-known ID.
 * - Explicit repository bindings (including disconnected rows) always block fallback to another live account.
 * - Declared `git-host.organization` owners grant zero repository access and never narrow repository connections.
 * - Never falls back to `defaults["git-host"]`.
 */
export const resolveRepositoryReadSelection = (input: RepositoryReadSelectionInput): ResolveRepositoryReadConnectionResult => {
  const repositoryLower = input.repository.toLowerCase();

  // 1. Authoritative org-side numeric identity resolution (strictly excluding caller-supplied repositoryImmutableId).
  const authoritativeIds = new Set<string>();
  const matchingDeclaredRepositories: Array<OrganizationResource> = [];
  for (const resource of input.declaredResources) {
    if (
      resource.resourceType !== REPOSITORY_RESOURCE ||
      (resource.provider !== GIT_HOST_PROVIDER && resource.provider !== "") ||
      resource.id === "*" ||
      resource.id.toLowerCase() !== repositoryLower
    ) {
      continue;
    }
    matchingDeclaredRepositories.push(resource);
    if (Option.isSome(resource.maybeImmutableId) && resource.maybeImmutableId.value.trim().length > 0) {
      authoritativeIds.add(resource.maybeImmutableId.value);
    }
  }
  for (const grant of input.callerRepositoryReadGrants) {
    if (
      grant.resourceType !== REPOSITORY_RESOURCE ||
      (grant.provider !== GIT_HOST_PROVIDER && grant.provider !== "") ||
      !grant.permissions.includes("read") ||
      grant.instance === "*" ||
      grant.instance.toLowerCase() !== repositoryLower
    ) {
      continue;
    }
    if (Option.isSome(grant.maybeImmutableId) && grant.maybeImmutableId.value.trim().length > 0) {
      authoritativeIds.add(grant.maybeImmutableId.value);
    }
  }
  for (const known of input.knownRepositories) {
    if (known.name.toLowerCase() === repositoryLower && known.id.trim().length > 0) {
      authoritativeIds.add(known.id);
    }
  }

  if (authoritativeIds.size > 1) {
    return {
      status: "conflict",
      reason: `Conflicting immutable repository IDs are recorded in the organization for ${input.repository}.`,
    };
  }
  const maybeResolvedImmutableId = Array.head([...authoritativeIds]);
  if (
    Option.isSome(maybeResolvedImmutableId) &&
    Option.isSome(input.maybeCallerImmutableId) &&
    input.maybeCallerImmutableId.value !== maybeResolvedImmutableId.value
  ) {
    return {
      status: "conflict",
      reason: `Supplied repository immutable ID conflicts with the organization's recorded ID for ${input.repository}.`,
    };
  }

  // 2. Explicit repository bindings (including disconnected rows).
  const repoGitHostBindings = input.state.bindings.filter((row) => {
    return (
      row.scopeKind === "repository" &&
      row.provider === GIT_HOST_PROVIDER &&
      (Option.isNone(row.maybeResource) || Option.contains(row.maybeResource, REPOSITORY_RESOURCE))
    );
  });
  const matchingBindings = repoGitHostBindings.filter((row) => {
    const matchesNumeric = Option.isSome(maybeResolvedImmutableId) && row.scopeId === maybeResolvedImmutableId.value;
    const matchesName = row.scopeId.toLowerCase() === repositoryLower;
    return matchesNumeric || matchesName;
  });

  if (matchingBindings.length > 0) {
    const exactResourceMatches = matchingBindings.filter((row) => Option.contains(row.maybeResource, REPOSITORY_RESOURCE));
    const providerWideMatches = matchingBindings.filter((row) => Option.isNone(row.maybeResource));

    // Cross-axis conflict: numeric provider-wide vs named exact-resource (without a numeric exact-resource override) pointing to different connections.
    if (exactResourceMatches.length > 0 && providerWideMatches.length > 0 && Option.isSome(maybeResolvedImmutableId)) {
      const hasNumericExact = exactResourceMatches.some((row) => row.scopeId === maybeResolvedImmutableId.value);
      const numericProviderConnections = Array.dedupe(
        providerWideMatches.filter((row) => row.scopeId === maybeResolvedImmutableId.value).map(({ connectionId }) => connectionId),
      );
      const exactConnections = Array.dedupe(exactResourceMatches.map(({ connectionId }) => connectionId));
      if (!hasNumericExact && numericProviderConnections.length > 0) {
        const combined = Array.dedupe([...numericProviderConnections, ...exactConnections]);
        if (combined.length > 1) {
          return {
            status: "conflict",
            reason: `Conflicting numeric and named git-host bindings exist for ${input.repository}.`,
          };
        }
      }
    }

    const winningTier = exactResourceMatches.length > 0 ? exactResourceMatches : providerWideMatches;
    const distinctConnections = Array.dedupe(winningTier.map(({ connectionId }) => connectionId));
    if (distinctConnections.length > 1) {
      return {
        status: "conflict",
        reason: `Multiple conflicting git-host bindings exist for ${input.repository}.`,
      };
    }

    const maybeWinningConnectionId = Array.head(distinctConnections);
    if (Option.isNone(maybeWinningConnectionId)) {
      return { status: "conflict", reason: `Unable to determine an unambiguous binding for ${input.repository}.` };
    }
    const boundConnectionId = maybeWinningConnectionId.value;
    const maybeActive = Array.findFirst(input.catalog.active, (one) => one.connectionId === boundConnectionId);
    if (Option.isNone(maybeActive)) {
      return {
        status: "unavailable",
        reason: `The explicit git-host binding for ${input.repository} points to a disconnected connection.`,
      };
    }
    const bound = maybeActive.value;
    if (!connectionProvides(bound, GIT_HOST_REPOSITORY_TARGET)) {
      return {
        status: "unavailable",
        reason: `The explicit git-host binding for ${input.repository} does not provide git-host.repository.`,
      };
    }
    if (!isRepositoryResourceEnabled(bound.maybeEnabledResources)) {
      return {
        status: "unavailable",
        reason: `git-host.repository is not enabled on the explicit connection bound to ${input.repository}.`,
      };
    }
    if (!advertisesSubmodulesWhenSchemaPresent(bound)) {
      return {
        status: "unavailable",
        reason: `The explicit connection bound to ${input.repository} does not advertise repositories.submodules.`,
      };
    }
    return {
      status: "active",
      source: "binding",
      connectionId: bound.connectionId,
      ref: bound.ref,
      mount: bound.connector.mount,
    };
  }

  // 3. Unbound fallback (zero fallback to defaults["git-host"]).
  if (Option.isNone(maybeResolvedImmutableId) && repoGitHostBindings.some((row) => isNumericScopeId(row.scopeId))) {
    return {
      status: "ambiguous",
      reason: `Cannot uniquely resolve a git-host connection for ${input.repository} because numeric repository bindings exist and its ID is unknown.`,
    };
  }

  const declaredMounts = Array.dedupe(matchingDeclaredRepositories.map((resource) => resource.connector.mount));
  if (declaredMounts.length > 1) {
    return {
      status: "conflict",
      reason: `Multiple git-host connector mounts are declared for ${input.repository}.`,
    };
  }
  const maybeDeclaredMount = Array.head(declaredMounts);
  const mountScopedActive = Option.match(maybeDeclaredMount, {
    onNone: () => input.catalog.active,
    onSome: (mount) => input.catalog.active.filter((one) => one.connector.mount === mount),
  });

  const eligible = mountScopedActive.filter(
    (one) => connectionProvides(one, GIT_HOST_REPOSITORY_TARGET) && isRepositoryResourceEnabled(one.maybeEnabledResources),
  );
  if (eligible.length === 0) {
    return {
      status: "unbound",
      reason: `No active git-host.repository connection is available for ${input.repository}.`,
    };
  }
  if (eligible.length > 1) {
    return {
      status: "ambiguous",
      reason: `Multiple active git-host.repository connections exist and ${input.repository} has no explicit repository binding.`,
    };
  }
  const maybeSole = Array.head(eligible);
  if (Option.isNone(maybeSole)) {
    return {
      status: "unbound",
      reason: `No active git-host.repository connection is available for ${input.repository}.`,
    };
  }
  const sole = maybeSole.value;
  if (!advertisesSubmodulesWhenSchemaPresent(sole)) {
    return {
      status: "unavailable",
      reason: `The active git-host.repository connection for ${input.repository} does not advertise repositories.submodules.`,
    };
  }
  return {
    status: "active",
    source: "unique",
    connectionId: sole.connectionId,
    ref: sole.ref,
    mount: sole.connector.mount,
  };
};

const dedupeDeclaredResources = (
  primary: ReadonlyArray<OrganizationResource>,
  secondary: ReadonlyArray<OrganizationResource>,
): ReadonlyArray<OrganizationResource> => {
  const seen = new Set<string>();
  const combined: Array<OrganizationResource> = [];
  for (const resource of [...primary, ...secondary]) {
    const immutablePart = Option.getOrElse(resource.maybeImmutableId, () => "");
    const key = `${resource.connector.mount}\0${resource.provider}\0${resource.resourceType}\0${resource.id.toLowerCase()}\0${immutablePart}`;
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(resource);
  }
  return combined;
};

export interface RepositorySubmodulesFunctionsInput extends OrganizationAuthzSettings, TwoFactorSettings {
  readonly organization: string;
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly components: Readonly<Record<string, object>>;
  readonly module: string;
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
  readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>;
}

/**
 * Authoritative per-repository read connection selection (`connectors:resolveRepositoryReadConnection`) and
 * member-authorized read-only submodule metadata reads (`connectors:readRepositorySubmodules`).
 */
export const repositorySubmodulesFunctions = (
  input: RepositorySubmodulesFunctionsInput,
  emitTelemetry: ConnectorTelemetryEmitter = NOOP_CONNECTOR_TELEMETRY_EMITTER,
) => {
  const { organization, installed, components, module, maybeRepositoryAccounts } = input;

  const invokeSubmodulesComponent = async (
    ctx: Pick<GenericActionCtx<GenericDataModel>, "runAction" | "runMutation" | "runQuery">,
    mount: string,
    resourceModule: string,
    execution: ConnectorOperationExecution,
    args: Readonly<Record<string, unknown>>,
  ): Promise<Option.Option<unknown>> => {
    const at = { mount, module: resourceModule, name: SUBMODULES_ACTION };
    switch (execution) {
      case "query": {
        const maybeFn = findComponentFunction<"query">(components, at);
        if (Option.isNone(maybeFn)) return Option.none();
        return Option.some(await ctx.runQuery(maybeFn.value, { ...args }));
      }
      case "mutation": {
        const maybeFn = findComponentFunction<"mutation">(components, at);
        if (Option.isNone(maybeFn)) return Option.none();
        return Option.some(await ctx.runMutation(maybeFn.value, { ...args }));
      }
      case "action": {
        const maybeFn = findComponentFunction<"action">(components, at);
        if (Option.isNone(maybeFn)) return Option.none();
        return Option.some(await ctx.runAction(maybeFn.value, { ...args }));
      }
    }
  };

  return {
    /** Internal snapshot of CLI bindings and known repositories for read-time TOCTOU rechecks. */
    _repositoryReadState: internalQuery({
      args: {},
      handler: async (ctx) => {
        const readState = await readStoredRepositoryReadState(ctx, { organization, maybeRepositoryAccounts });
        return Schema.encodeSync(RepositoryReadStateSchema)(readState);
      },
    }),

    /**
     * Authoritative per-repository member selection query (`connectors:resolveRepositoryReadConnection`).
     * Strictly scoped to `args.repository`, never discloses unrelated repository bindings, detects disconnected
     * explicit bindings, and never allows caller-supplied `repositoryImmutableId` to establish a mapping or oracle.
     */
    resolveRepositoryReadConnection: query({
      args: resolveRepositoryReadConnectionArgsFields,
      returns: resolveRepositoryReadConnectionResultValidator,
      handler: async (ctx, args): Promise<ResolveRepositoryReadConnectionResult> => {
        if (args.sessionToken.startsWith(COMPUTE_SESSION_PREFIX) || isCiSessionToken(args.sessionToken)) {
          return refused("Only an organization member may resolve a repository read connection.");
        }
        const who = await resolvePersonCaller(
          ctx,
          { organization, sessionToken: args.sessionToken },
          { sessionSyncModule: DEFAULT_SESSION_SYNC_MODULE, maybeNow: Option.some(Date.now()) },
        );
        if (who.status !== "allowed") return refused(who.reason);
        const canRead = await authorizePersonCapability(ctx, {
          organization,
          person: who.caller,
          teams: input,
          capability: "connectors:read",
          ownerOnlyFallback: false,
        });
        if (!canRead) return refused("Only a member of this organization may read its connectors.");

        if (!isCanonicalGitHostRepositoryId(args.repository)) {
          return refused("Expected a canonical <owner>/<repo> repository name.");
        }
        const maybeCallerImmutableId = Option.fromUndefinedOr(args.repositoryImmutableId);
        if (Option.isSome(maybeCallerImmutableId) && !isSafeImmutableIdArgument(maybeCallerImmutableId.value)) {
          return refused("Expected a valid repository immutable ID.");
        }

        const [readState, authzContext] = await Promise.all([
          readStoredRepositoryReadState(ctx, { organization, maybeRepositoryAccounts }),
          collectCallerRepositoryReadGrants(ctx, { organization, person: who.caller, settings: input }),
        ]);
        const catalog = await readCatalog(ctx, { organization, installed, components }, readState.cliState);
        const declaredResources = dedupeDeclaredResources(input.declaredResources, authzContext.declaredResources);

        return resolveRepositoryReadSelection({
          repository: args.repository,
          maybeCallerImmutableId,
          state: readState.cliState,
          catalog,
          declaredResources,
          callerRepositoryReadGrants: authzContext.grants,
          knownRepositories: readState.knownRepositories,
        });
      },
    }),

    /**
     * Member-authorized read-only repository submodule metadata action (`connectors:readRepositorySubmodules`).
     * Rechecks the exact chosen connection against current policy, bindings, active status, membership, repository read
     * authorization, immutable pin, and connector reach at read time; calls `repositories:submodules` via
     * `findComponentFunction`; strictly validates and sanitizes returned metadata; returns zero credentials or tokens.
     */
    readRepositorySubmodules: action({
      args: readRepositorySubmodulesArgsFields,
      returns: readRepositorySubmodulesResultValidator,
      handler: async (ctx, args): Promise<ReadRepositorySubmodulesResult> => {
        if (args.sessionToken.startsWith(COMPUTE_SESSION_PREFIX) || isCiSessionToken(args.sessionToken)) {
          return refused("Only an organization member may read repository submodules.");
        }
        const who = await resolvePersonCaller(
          ctx,
          { organization, sessionToken: args.sessionToken },
          { sessionSyncModule: DEFAULT_SESSION_SYNC_MODULE, maybeNow: Option.some(Date.now()) },
        );
        if (who.status !== "allowed") return refused(who.reason);
        const canRead = await authorizePersonCapability(ctx, {
          organization,
          person: who.caller,
          teams: input,
          capability: "connectors:read",
          ownerOnlyFallback: false,
        });
        if (!canRead) return refused("Only a member of this organization may read its connectors.");

        if (!isCanonicalGitHostRepositoryId(args.repository)) {
          return refused("Expected a canonical <owner>/<repo> repository name.");
        }
        if (Option.isNone(parseConnectionSpecifier(args.connector))) {
          return refused("Expected an explicit connector or connection identifier.");
        }
        const maybeCommit = Option.fromUndefinedOr(args.commit);
        if (Option.isSome(maybeCommit) && !isValidRepositorySubmoduleCommit(maybeCommit.value)) {
          return refused("Expected a 40-character lowercase hexadecimal commit SHA.");
        }
        const maybeCallerImmutableId = Option.fromUndefinedOr(args.repositoryImmutableId);
        if (Option.isSome(maybeCallerImmutableId) && !isSafeImmutableIdArgument(maybeCallerImmutableId.value)) {
          return refused("Expected a valid repository immutable ID.");
        }
        const maybeTwoFactorApprovalId = Option.fromUndefinedOr(args.twoFactorApprovalId);

        const startedAt = Date.now();
        let connectorSystem = "";
        let connectorMount = "";
        let callerHolder = who.caller.holder;
        const emit = async (outcome: ConnectorInvocationOutcome, maybeReason: Option.Option<string>): Promise<void> => {
          await emitTelemetry(ctx, {
            kind: "invocation",
            surface: "on",
            connectorSystem,
            connectorMount,
            provider: GIT_HOST_PROVIDER,
            resource: REPOSITORY_RESOURCE,
            action: SUBMODULES_ACTION,
            callerKind: "person",
            callerHolder,
            source: "explicit",
            outcome,
            durationMs: Math.max(0, Date.now() - startedAt),
            maybeWorkflow: Option.none(),
            maybeReason,
          });
        };
        const finish = async (
          result: ReadRepositorySubmodulesResult,
          outcome: ConnectorInvocationOutcome,
          maybeReason: Option.Option<string>,
        ): Promise<ReadRepositorySubmodulesResult> => {
          await emit(outcome, maybeReason);
          return result;
        };

        try {
          const [readState, authzContext] = await Promise.all([
            readRepositoryReadState(ctx, module),
            collectCallerRepositoryReadGrants(ctx, { organization, person: who.caller, settings: input }),
          ]);
          const catalog = await readCatalog(ctx, { organization, installed, components }, readState.cliState);
          const maybeChosen = findNamed(catalog.active, args.connector);
          if (Option.isNone(maybeChosen)) {
            const reason = `Connection ${args.connector} is not an active connection of this organization.`;
            return await finish(refused(reason), "refused", Option.some(reason));
          }
          const chosen = maybeChosen.value;
          const { connector, componentConnection, connectionId, id, ref, maybeProviders, maybeEnabledResources } = chosen;
          const { system } = connector.identity;
          connectorSystem = system;
          connectorMount = connector.mount;
          const connection: ResolvedConnection = {
            ref,
            connector: system,
            id,
            mount: connector.mount,
            connectionId,
            source: "explicit",
          };
          const finishRefusedOn = (reason: string): Promise<ReadRepositorySubmodulesResult> => {
            return finish({ status: "refused", reason, connection }, "refused", Option.some(reason));
          };

          // TOCTOU recheck: confirm the chosen connection still matches authoritative per-repository selection now.
          const declaredResources = dedupeDeclaredResources(input.declaredResources, authzContext.declaredResources);
          const currentSelection = resolveRepositoryReadSelection({
            repository: args.repository,
            maybeCallerImmutableId,
            state: readState.cliState,
            catalog,
            declaredResources,
            callerRepositoryReadGrants: authzContext.grants,
            knownRepositories: readState.knownRepositories,
          });
          if (currentSelection.status !== "active") {
            return await finishRefusedOn(
              `Repository read connection for ${args.repository} is no longer active (${currentSelection.status}): ${currentSelection.reason}`,
            );
          }
          if (currentSelection.connectionId !== connectionId || currentSelection.mount !== connector.mount) {
            return await finishRefusedOn(`Connection ${connectionId} no longer matches the current authoritative git-host connection for ${args.repository}.`);
          }

          if (Option.isNone(maybeProviders)) {
            return await finishRefusedOn(`Connector ${system} does not expose connection.schema; upgrade it to jive-abstract-connector 0.12.0 or later.`);
          }
          const maybeType = Option.flatMap(
            Array.findFirst(maybeProviders.value, (one) => one.provider === GIT_HOST_PROVIDER),
            ({ resourceTypes }) => Array.findFirst(resourceTypes, ({ name }) => name === REPOSITORY_RESOURCE),
          );
          if (Option.isNone(maybeType)) {
            return await finishRefusedOn(`Connector ${system} does not provide ${GIT_HOST_PROVIDER}.${REPOSITORY_RESOURCE}.`);
          }
          const resourceType = maybeType.value;
          const maybeSubmodulesOp = Array.findFirst(resourceType.operations, (op) => op.name === SUBMODULES_ACTION);
          if (Option.isNone(maybeSubmodulesOp)) {
            return await finishRefusedOn(`${GIT_HOST_PROVIDER}.${REPOSITORY_RESOURCE} has no action ${SUBMODULES_ACTION} on ${system}.`);
          }
          if (maybeSubmodulesOp.value.requires !== "read") {
            return await finishRefusedOn(`Connector ${system} must declare ${SUBMODULES_ACTION} with read permission.`);
          }

          const maybeIdParts = Option.fromUndefinedOr(resourceType.idParts);
          const actionSchema: ConnectorActionSchema = {
            provider: GIT_HOST_PROVIDER,
            name: resourceType.name,
            module: resourceType.module,
            requires: resourceType.requires,
            createTakesOwner: specTakesOwner(resourceType.spec, maybeIdParts),
            operations: resourceType.operations.map((op) => ({
              name: op.name,
              requires: op.requires,
              maybeAuthorizeAt: Option.fromUndefinedOr(op.authorizeAt),
              maybeExecution: Option.fromUndefinedOr(op.execution),
              ownerTarget: operationOwnerTarget(op.args, op.idArguments, maybeIdParts),
              idArguments: op.idArguments,
            })),
            maybeIdParts,
          };

          const operationArgs: Readonly<Record<string, unknown>> = {
            id: args.repository,
            ...Record.getSomes({ commit: maybeCommit }),
          };
          const rawAuthzDecision = await authorizeConnectorAction(ctx, {
            organization,
            settings: input,
            caller: who.caller,
            connectorMount: connector.mount,
            schema: actionSchema,
            action: SUBMODULES_ACTION,
            source: "explicit",
            args: operationArgs,
            maybeEnabledResources,
          });
          if (rawAuthzDecision.status === "refused") {
            return await finishRefusedOn(rawAuthzDecision.reason);
          }

          const authzDecision = await resolveAuthorizedActionImmutableIds(ctx, components, {
            organization,
            settings: input,
            connectorMount: connector.mount,
            componentConnection,
            schema: actionSchema,
            action: SUBMODULES_ACTION,
            originalArgs: operationArgs,
            decision: rawAuthzDecision,
            maybeResolveModule: Option.none(),
          });
          if (authzDecision.status === "refused") {
            return await finishRefusedOn(authzDecision.reason);
          }
          if (
            Option.isSome(maybeCallerImmutableId) &&
            authzDecision.resolvedInstance !== args.repository &&
            authzDecision.resolvedInstance !== maybeCallerImmutableId.value
          ) {
            return await finishRefusedOn(`Resolved repository immutable ID conflicts with the supplied ID for ${args.repository}.`);
          }
          callerHolder = authzDecision.matchedBy;

          if (Option.isSome(input.maybeTwoFactor) || Option.isSome(maybeTwoFactorApprovalId)) {
            const gate = await enforceKnownActionTwoFactor(ctx, {
              settings: input,
              actor: "human",
              requestedBy: who.caller.holder,
              provider: GIT_HOST_PROVIDER,
              resourceType: REPOSITORY_RESOURCE,
              module: resourceType.module,
              connectorMount: connector.mount,
              maybeConnectionId: Option.some(connectionId),
              instance: authzDecision.resolvedInstance,
              maybePermission: permissionForSchemaAction(resourceType, SUBMODULES_ACTION),
              functionName: SUBMODULES_ACTION,
              actionArgs: authzDecision.resolvedArgs,
              maybeSubmittedActionArgs: Option.some(operationArgs),
              maybeResourceTypeLabel: Option.filter(Option.some(resourceType.label), (value) => value.trim().length > 0),
              maybeDeviceId: who.caller.maybeDeviceId,
              maybeDeviceName: who.caller.maybeDeviceName,
              maybeWorkflow: Option.none(),
              maybeStep: Option.none(),
              maybeRun: Option.none(),
              maybeApprovalId: maybeTwoFactorApprovalId,
            });
            if (gate.status === "two_factor_required") {
              return await finish({ ...gate.response, connection }, "two_factor_required", Option.none());
            }
            if (gate.status === "refused") {
              return await finishRefusedOn(gate.reason);
            }
          }

          const execution = operationExecutionOf(actionSchema, SUBMODULES_ACTION);
          const componentArgs = {
            ...authzDecision.resolvedArgs,
            connection: componentConnection,
            organization,
          };
          const maybeRaw = await invokeSubmodulesComponent(ctx, connector.mount, resourceType.module, execution, componentArgs);
          if (Option.isNone(maybeRaw)) {
            return await finishRefusedOn(`${resourceType.module}.${SUBMODULES_ACTION} is not available on connector ${system}.`);
          }

          const raw = maybeRaw.value;
          const maybeRefused = Schema.decodeUnknownOption(StrictConnectorRefusedSchema, { onExcessProperty: "error" })(raw);
          if (Option.isSome(maybeRefused)) {
            const reason = maybeRefused.value.reason.trim().length > 0 ? maybeRefused.value.reason : "Connector refused the submodule read.";
            return await finishRefusedOn(reason);
          }
          if (Predicate.isObject(raw) && raw["status"] === "refused") {
            return await finishRefusedOn("Connector refused the submodule read with an unexpected response shape.");
          }

          const maybeOutcome = Schema.decodeUnknownOption(RepositorySubmodulesOutcomeSchema, { onExcessProperty: "error" })(raw);
          if (Option.isNone(maybeOutcome)) {
            return await finish(
              { status: "incomplete", connection, reason: "Connector returned malformed or unexpected submodule metadata." },
              "answered",
              Option.none(),
            );
          }

          const outcome = maybeOutcome.value;
          if (outcome.status === "missing") {
            return await finish({ status: "missing", connection }, "answered", Option.none());
          }
          if (outcome.status === "incomplete") {
            return await finish({ status: "incomplete", connection, reason: outcome.reason }, "answered", Option.none());
          }
          if (Option.exists(maybeCommit, (requested) => requested !== outcome.commit)) {
            return await finish(
              { status: "incomplete", connection, reason: "Connector returned submodule metadata for a different commit than requested." },
              "answered",
              Option.none(),
            );
          }
          const validated = validateSubmoduleEntries(outcome.submodules);
          if (Result.isFailure(validated)) {
            return await finish({ status: "incomplete", connection, reason: validated.failure }, "answered", Option.none());
          }
          const completeResult: ReadRepositorySubmodulesResult = {
            status: "complete",
            connection,
            commit: outcome.commit,
            submodules: validated.success,
          };
          return await finish(completeResult, "answered", Option.none());
        } catch (error) {
          await emit("error", Option.none());
          throw error;
        }
      },
    }),
  };
};
