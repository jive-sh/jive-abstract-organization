import { Array, Option, Order, pipe, Result } from "effect";
import type { ActiveConnection } from "./catalog";
import type { CliState } from "./cli-state";
import { findSoleAccount } from "./repository-accounts";

/** Verified GitHub repository identity carried by a CI job caller. */
export interface RepositoryScope {
  readonly id: string;
  readonly owner: string;
  readonly name: string;
}

/** One `(provider, resource)` pair being resolved to an active connection. */
export interface ResourceTarget {
  readonly provider: string;
  readonly resource: string;
}

/** A connection the organization bound the caller to, or why that one can't be used. None where it bound the caller to none. */
export type BoundConnection = Option.Option<Result.Result<ActiveConnection, string>>;

/** What a query-side repository pin lookup knows about one multi-account mount for a single repository. */
export type MountPinLookup =
  { readonly status: "unavailable" } | { readonly status: "unpinned" } | { readonly status: "pinned"; readonly componentConnection: string };

/** Effective repository account selection for one `(provider, resource)` pair when no explicit binding applies. */
export interface EffectiveRepositorySelection {
  readonly provider: string;
  readonly resource: string;
  readonly connection: ActiveConnection;
}

export const repositoryFullName = (repository: RepositoryScope): string => `${repository.owner}/${repository.name}`;

export const matchesRepositoryScope = (repository: RepositoryScope, scopeId: string): boolean =>
  scopeId === repository.id || scopeId.toLowerCase() === repositoryFullName(repository).toLowerCase();

export const connectionProvides = ({ types }: ActiveConnection, asked: ResourceTarget): boolean =>
  types.some((one) => one.provider === asked.provider && one.type === asked.resource);

export const usableBoundConnection = (
  active: ReadonlyArray<ActiveConnection>,
  connectionId: string,
  scope: { readonly kind: string; readonly name: string },
  asked: ResourceTarget,
): Result.Result<ActiveConnection, string> =>
  pipe(
    Array.findFirst(active, (one) => one.connectionId === connectionId),
    Result.fromOption(() => `The bound connection ${connectionId} for ${scope.kind} ${scope.name} is no longer connected.`),
    Result.filterOrFail(
      (bound) => connectionProvides(bound, asked),
      () => `The bound connection ${connectionId} does not provide ${asked.provider}.${asked.resource}.`,
    ),
  );

/**
 * The connection a repository or a workflow is explicitly bound to in `connectorRepositoryBindings`.
 * A binding whose connection can't be used refuses, and nothing else is tried.
 */
export const findExplicitScopeBinding = (
  asked: ResourceTarget,
  { bindings }: CliState,
  active: ReadonlyArray<ActiveConnection>,
  scope: { readonly kind: "repository" | "workflow"; readonly id: string; readonly name: string },
): BoundConnection => {
  const isExact = ({ maybeResource }: CliState["bindings"][number]) => Option.contains(maybeResource, asked.resource);
  const matches = bindings.filter(
    (row) =>
      row.scopeKind === scope.kind &&
      row.provider === asked.provider &&
      (Option.isNone(row.maybeResource) || isExact(row)) &&
      (row.scopeId === scope.id || (scope.kind === "repository" && row.scopeId.toLowerCase() === scope.name.toLowerCase())),
  );
  // A binding by the repository's id comes before one by its name, which can be reused; then one for this very resource.
  const rank = (row: CliState["bindings"][number]): number => (row.scopeId === scope.id ? 0 : 2) + (isExact(row) ? 0 : 1);
  return Option.map(Array.head(Array.sortWith(matches, rank, Order.Number)), ({ connectionId }) => usableBoundConnection(active, connectionId, scope, asked));
};

/**
 * Resolves the effective component connection for one mount on a repository, matching
 * `repositoryAccountFunctions.findAccountInUse` identically:
 * - Unmanaged mounts use `findSoleAccount(mountConnections)`.
 * - Managed mounts with a saved pin use that pin ONLY while it is still active (never falling through on disconnect).
 * - Managed mounts with no saved pin use `findSoleAccount(mountConnections)`.
 */
export const resolveEffectiveMountAccount = (
  active: ReadonlyArray<ActiveConnection>,
  mount: string,
  supportsMultipleAccounts: boolean,
  pinLookup: MountPinLookup,
): Option.Option<string> => {
  const mountConnections = active.filter((one) => one.connector.mount === mount).map(({ componentConnection }) => componentConnection);
  if (!supportsMultipleAccounts) return findSoleAccount(mountConnections);
  switch (pinLookup.status) {
    case "unavailable":
      return Option.none();
    case "unpinned":
      return findSoleAccount(mountConnections);
    case "pinned":
      return mountConnections.includes(pinLookup.componentConnection) ? Option.some(pinLookup.componentConnection) : Option.none();
  }
};

/**
 * Selects the unique repository account across all active mounts providing `(provider, resource)`.
 * Returns `Option.some(connection)` ONLY when exactly one mount resolves to an active providing connection;
 * otherwise returns `Option.none()` so callers fall back to the provider default.
 */
export const selectUniqueRepositoryAccount = (
  active: ReadonlyArray<ActiveConnection>,
  asked: ResourceTarget,
  findMountAccount: (mount: string) => Option.Option<string>,
): Option.Option<ActiveConnection> => {
  const providing = active.filter((one) => connectionProvides(one, asked));
  const mounts = Array.dedupe(providing.map(({ connector }) => connector.mount));
  const pinned: Array<ActiveConnection> = [];
  for (const mount of mounts) {
    const maybePin = findMountAccount(mount);
    pinned.push(...Array.fromOption(Array.findFirst(providing, (one) => one.connector.mount === mount && Option.contains(maybePin, one.componentConnection))));
  }
  return pinned.length === 1 ? Array.head(pinned) : Option.none();
};

/**
 * Computes every `(provider, resource)` pair where `connectors:on` selects a unique repository account ahead of the
 * provider default (i.e. no explicit repository binding covers `(provider, resource)`, and `selectUniqueRepositoryAccount`
 * resolves to a single active connection).
 */
export const effectiveRepositoryAccountSelections = (
  state: CliState,
  active: ReadonlyArray<ActiveConnection>,
  repository: RepositoryScope,
  findMountAccount: (mount: string) => Option.Option<string>,
): Array<EffectiveRepositorySelection> => {
  const scope = { kind: "repository" as const, id: repository.id, name: repositoryFullName(repository) };
  const seen = new Set<string>();
  const selections: Array<EffectiveRepositorySelection> = [];
  for (const connection of active) {
    for (const { provider, type: resource } of connection.types) {
      const key = `${provider}\0${resource}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const asked: ResourceTarget = { provider, resource };
      // If an explicit binding exists (even if disconnected or invalid), `on.ts` never falls through to repository accounts.
      if (Option.isSome(findExplicitScopeBinding(asked, state, active, scope))) continue;
      const maybeSelected = selectUniqueRepositoryAccount(active, asked, findMountAccount);
      if (Option.isSome(maybeSelected)) {
        selections.push({ provider, resource, connection: maybeSelected.value });
      }
    }
  }
  return selections;
};
