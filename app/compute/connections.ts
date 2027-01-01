import { Array as Arr, Option, Schema } from "effect";
import { findComponentFunction } from "../connectors/component-function";
import { ProvidedTypesWithPermissions, ResourceType } from "../connectors/connection-answers";
import type { InventoryReader } from "../connectors/inventory";

/** What `connection:forOrganization` returns for each connection attached to this organization. */
const AccountConnection = Schema.Struct({
  connection: Schema.NonEmptyString,
  account: Schema.Struct({ id: Schema.String }),
  resources: Schema.OptionFromOptionalKey(Schema.Array(ResourceType)),
  status: Schema.OptionFromOptionalKey(Schema.Struct({ _tag: Schema.String })),
});
const decodeAccountConnections = Schema.decodeUnknownOption(Schema.Array(AccountConnection));
const decodeTypesWithPermissions = Schema.decodeUnknownOption(ProvidedTypesWithPermissions);

const ExportedConnectionUse = Schema.Struct({
  organization: Schema.String,
  reach: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
});

/**
 * Ownership, account, enabled resources, and reach read from `connection:exportSealed`.
 * Sealed credentials are omitted from the schema and discarded on decode.
 */
const ExportedConnectionAccess = Schema.OptionFromNullOr(
  Schema.Struct({
    organization: Schema.String,
    system: Schema.String,
    account: Schema.OptionFromOptionalKey(Schema.Struct({ id: Schema.String })),
    reach: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
    resources: Schema.OptionFromOptionalKey(Schema.Array(ResourceType)),
    uses: Schema.OptionFromOptionalKey(Schema.Array(ExportedConnectionUse)),
  }),
);
const decodeExportedConnectionAccess = Schema.decodeUnknownOption(ExportedConnectionAccess);

interface EnabledResource {
  readonly provider: string;
  readonly resourceType: string;
}

interface InitialConnectionReads {
  readonly rawTypes: unknown;
  readonly rawAttached: unknown;
}

/** Whether `part` (case-insensitive) falls within a connection's `reach` (`"*"` reaches every pool). */
const reachIncludes = (reach: ReadonlyArray<string>, part: string): boolean =>
  reach.some((entry) => entry === "*" || entry.toLowerCase() === part.toLowerCase());

const enablesComputeWorker = (resources: ReadonlyArray<EnabledResource>): boolean =>
  resources.some((entry) => entry.provider === "compute" && entry.resourceType === "worker");

const isValidPool = (pool: string): boolean => pool.trim().length > 0 && pool === pool.trim() && !/[/*\s]/.test(pool);

export interface FindConnectionsOfAccountInput {
  readonly organization: string;
  readonly mount: string;
  readonly system: string;
  readonly maybeWorkerScopedPool: Option.Option<string>;
  readonly components: Readonly<Record<string, object>>;
}

export interface AskedAccountPool {
  readonly account: string;
  readonly pool: string;
}

/**
 * Finds the compute connector's active connections belonging to THIS organization for the exact cloud `account`
 * that reach `pool`, returning connector-internal connection IDs (without `${mount}:`).
 *
 * Fails closed: never returns disconnected, expired/incomplete, wrong-organization, wrong-system, wrong-account,
 * non-worker-enabled, out-of-scope, or non-pool-reaching connections.
 */
export const findComputeConnectionsOfAccount = async (
  ctx: InventoryReader,
  config: FindConnectionsOfAccountInput,
  asked: AskedAccountPool,
): Promise<ReadonlyArray<string>> => {
  const { organization, mount, system, maybeWorkerScopedPool, components } = config;
  const account = asked.account;
  const pool = asked.pool;
  if (
    organization.trim().length === 0 ||
    system.trim().length === 0 ||
    account.trim().length === 0 ||
    account !== account.trim() ||
    !isValidPool(pool) ||
    Option.exists(maybeWorkerScopedPool, (scopedPool) => scopedPool !== pool)
  ) {
    return [];
  }

  const maybeRefs = Option.all({
    types: findComponentFunction<"query">(components, { mount, module: "connection", name: "types" }),
    forOrganization: findComponentFunction<"query">(components, { mount, module: "connection", name: "forOrganization" }),
    exportSealed: findComponentFunction<"query">(components, { mount, module: "connection", name: "exportSealed" }),
  });
  if (Option.isNone(maybeRefs)) return [];

  const initialReads = Promise.all([ctx.runQuery(maybeRefs.value.types, {}), ctx.runQuery(maybeRefs.value.forOrganization, { organization })]);
  const maybeInitial = await initialReads.then(
    ([rawTypes, rawAttached]) => Option.some<InitialConnectionReads>({ rawTypes, rawAttached }),
    () => Option.none<InitialConnectionReads>(),
  );
  if (Option.isNone(maybeInitial)) return [];

  const maybeTypes = decodeTypesWithPermissions(maybeInitial.value.rawTypes);
  if (Option.isNone(maybeTypes)) return [];
  const workerTypes = maybeTypes.value.filter((entry) => entry.provider === "compute" && entry.type === "worker");
  const maybeWorkerPermissions = Option.flatMap(Arr.head(workerTypes), (entry) => entry.permissions);
  const hasWorkerRun = workerTypes.length === 1 && Option.exists(maybeWorkerPermissions, (permissions) => permissions.includes("run"));
  if (!hasWorkerRun) return [];

  const maybeAttached = decodeAccountConnections(maybeInitial.value.rawAttached);
  if (Option.isNone(maybeAttached)) return [];

  const candidates = maybeAttached.value.filter((entry) => {
    const isConnected = Option.match(entry.status, {
      onNone: () => true,
      onSome: ({ _tag }) => _tag === "Connected",
    });
    return entry.account.id === account && Option.exists(entry.resources, enablesComputeWorker) && isConnected;
  });

  const matched: Array<string> = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.connection)) continue;
    const maybeRawExported = await ctx.runQuery(maybeRefs.value.exportSealed, { connection: candidate.connection, organization }).then(
      (value) => Option.some(value),
      () => Option.none<unknown>(),
    );
    if (Option.isNone(maybeRawExported)) continue;
    const maybeDecoded = decodeExportedConnectionAccess(maybeRawExported.value);
    if (Option.isNone(maybeDecoded) || Option.isNone(maybeDecoded.value)) continue;
    const exported = maybeDecoded.value.value;
    if (exported.system !== system) continue;
    if (Option.exists(exported.account, (exportedAccount) => exportedAccount.id !== account)) continue;
    if (Option.exists(exported.resources, (resources) => !enablesComputeWorker(resources))) continue;

    const reachesPool = Option.match(exported.uses, {
      onNone: () => exported.organization === organization && Option.exists(exported.reach, (reach) => reachIncludes(reach, pool)),
      onSome: (uses) => {
        if (!/^account:.+/.test(exported.organization)) return false;
        const maybeOrgUse = Arr.findFirst(uses, (use) => use.organization === organization);
        const maybeOrgReach = Option.flatMap(maybeOrgUse, (use) => use.reach);
        return Option.exists(maybeOrgReach, (reach) => reachIncludes(reach, pool));
      },
    });
    if (!reachesPool) continue;
    seen.add(candidate.connection);
    matched.push(candidate.connection);
  }
  return matched;
};
