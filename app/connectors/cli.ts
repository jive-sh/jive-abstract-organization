import type { OrganizationWorkflow } from "@jive-sh/workflow-platform";
import { internalQueryGeneric, queryGeneric, type GenericActionCtx, type GenericDataModel, type QueryBuilder } from "convex/server";
import { v, type Infer } from "convex/values";
import { Array, Option, Record, Schema } from "effect";
import { pipelineIdentitiesOf } from "../ci-gate/claims";
import { authorizePersonCapability, type OrganizationResource, type TeamAuthCtx, type TeamAuthSettings } from "../teams/index";
import type { TwoFactorSettings } from "../two-factor/index";
import {
  CATALOG_USAGE_DEFAULTS,
  discoveredConnectorValidator,
  providerDefaultValidator,
  readCatalog,
  type ActiveConnection,
  type CatalogUsageContext,
} from "./catalog";
import { cliCallerOf, type CliCaller } from "./cli-caller";
import { CliState, findNamed, readCliState, readStoredCliState, type CliModel } from "./cli-state";
import { CI_DISCOVER_PATH, CI_ON_PATH } from "./cli-tables";
import { connectFunctions } from "./connect";
import { connectRecords } from "./connect-records";
import { connectionChoiceFunctions } from "./connection-choices";
import type { InstalledConnector, InventoryReader } from "./inventory";
import type { InstallConnector } from "./missing-connector";
import { onFunction } from "./on";
import type { RepositoryAccounts } from "./repository-accounts";
import { NOOP_CONNECTOR_TELEMETRY_EMITTER, type ConnectorTelemetryEmitter } from "./telemetry";

const query: QueryBuilder<CliModel, "public"> = queryGeneric;
const internalQuery: QueryBuilder<CliModel, "internal"> = internalQueryGeneric;

export const discoveredBindingValidator = v.object({
  scopeKind: v.union(v.literal("repository"), v.literal("workflow")),
  scopeId: v.string(),
  provider: v.string(),
  resource: v.optional(v.string()),
  ref: v.string(),
  connectionId: v.string(),
});
export type DiscoveredBinding = Infer<typeof discoveredBindingValidator>;

export const declaredResourceValidator = v.object({
  provider: v.string(),
  resourceType: v.string(),
  connectorMount: v.string(),
  id: v.string(),
  immutableId: v.optional(v.string()),
  name: v.optional(v.string()),
});
export type DeclaredResource = Infer<typeof declaredResourceValidator>;

export const discoverResultValidator = v.union(
  v.object({
    status: v.literal("discovered"),
    organization: v.string(),
    canManage: v.boolean(),
    connectors: v.array(discoveredConnectorValidator),
    defaults: v.record(v.string(), providerDefaultValidator),
    bindings: v.array(discoveredBindingValidator),
    declaredResources: v.array(declaredResourceValidator),
  }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);
export type DiscoverResult = Infer<typeof discoverResultValidator>;

const summarizeDeclaredResource = (resource: OrganizationResource): DeclaredResource => ({
  provider: resource.provider,
  resourceType: resource.resourceType,
  connectorMount: resource.connector.mount,
  id: resource.id,
  ...Record.getSomes({ immutableId: resource.maybeImmutableId, name: resource.maybeName }),
});

/** The functions `jive org <org> connect|disconnect|on` calls, and the ones a CI job reaches by their routes. */
export const cliFunctions = (
  input: TeamAuthSettings &
    TwoFactorSettings & {
      readonly organization: string;
      readonly installed: ReadonlyArray<InstalledConnector>;
      readonly components: Readonly<Record<string, object>>;
      /** The Convex module that exports these functions, for references to its internal ones. */
      readonly module: string;
      readonly dependenciesModule: string;
      readonly workflows: ReadonlyArray<OrganizationWorkflow>;
      readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>;
      readonly maybeInstallConnector: Option.Option<InstallConnector>;
      readonly declaredResources: ReadonlyArray<OrganizationResource>;
    },
  emitTelemetry: ConnectorTelemetryEmitter = NOOP_CONNECTOR_TELEMETRY_EMITTER,
) => {
  const { organization, module } = input;
  const declaredResources = input.declaredResources.map(summarizeDeclaredResource);
  const pipelineIdentities = pipelineIdentitiesOf(input.installed);

  const discoverFor = async (ctx: InventoryReader & TeamAuthCtx, caller: CliCaller, state: CliState, usage: CatalogUsageContext): Promise<DiscoverResult> => {
    if (caller.kind === "person") {
      const canRead = await authorizePersonCapability(ctx, {
        organization,
        person: caller,
        teams: input,
        capability: "connectors:read",
        ownerOnlyFallback: false,
      });
      if (!canRead) return { status: "refused", reason: "Only a member of this organization may read its connectors." };
    }
    const { connectors, active, defaults } = await readCatalog(ctx, input, state, usage);
    /** A CI job is told only what its own repository is bound to. */
    const mayRead = ({ scopeKind, scopeId }: CliState["bindings"][number]): boolean => {
      if (caller.kind === "person") return true;
      const { id, owner, name } = caller.job.repository;
      return scopeKind === "repository" && (scopeId === id || scopeId.toLowerCase() === `${owner}/${name}`.toLowerCase());
    };
    const canManage =
      caller.kind === "person" &&
      (await authorizePersonCapability(ctx, {
        organization,
        person: caller,
        teams: input,
        capability: "connectors:manage",
        ownerOnlyFallback: true,
      }));
    return {
      status: "discovered",
      organization,
      canManage,
      connectors,
      defaults,
      bindings: state.bindings.filter(mayRead).flatMap(({ scopeKind, scopeId, provider, maybeResource, connectionId }) =>
        Array.fromOption(Array.findFirst(active, (one) => one.connectionId === connectionId)).map(({ ref }) => ({
          scopeKind,
          scopeId,
          provider,
          ...Record.getSomes({ resource: maybeResource }),
          ref,
          connectionId,
        })),
      ),
      declaredResources: caller.kind === "person" ? declaredResources : [],
    };
  };
  const records = connectRecords(input);
  const { on, dispatchOn } = onFunction(input, emitTelemetry);

  return {
    functions: {
      /**
       * Dynamic schema & connection discovery: returns installed connectors, their live `connection.schema` (falling back
       * to `connection.types` on pre-0.12.0 connectors), active connections (`<connector>.<id>`), effective default per
       * `<resource-provider>`, and visible bindings. Readable by organization members/owners and verified CI jobs.
       */
      discover: query({
        args: { sessionToken: v.string() },
        returns: discoverResultValidator,
        handler: async (ctx, args): Promise<DiscoverResult> => {
          const who = await cliCallerOf(ctx, {
            organization,
            pipelineIdentities,
            allowNarrowCiJob: true,
            credential: { sessionToken: args.sessionToken },
          });
          if (who.status !== "allowed") return who;
          const { maybeRepositoryAccounts } = input;
          const knownRepositories = Option.isSome(maybeRepositoryAccounts) ? await maybeRepositoryAccounts.value.knownRepositories(ctx).catch(() => []) : [];
          const repositoryAccounts: Array<{ readonly id: string; readonly name: string; readonly connectionId: Option.Option<string> }> = [];
          if (Option.isSome(maybeRepositoryAccounts)) {
            const known = maybeRepositoryAccounts.value;
            for (const { mount } of input.installed) {
              if (!known.supportsMultipleAccounts(mount)) continue;
              try {
                const listed = await known.list(ctx, mount, Option.some(knownRepositories));
                for (const repo of listed) {
                  repositoryAccounts.push({ id: repo.id, name: repo.name, connectionId: Option.fromNullOr(repo.connectionId) });
                }
              } catch {
                // Schemas without repository account tables fall back cleanly.
              }
            }
          }
          return await discoverFor(ctx, who.caller, await readStoredCliState(ctx.db, organization), {
            workflows: input.workflows,
            declaredResources: who.caller.kind === "person" ? input.declaredResources : [],
            knownRepositories,
            repositoryAccounts,
            hasRepositoryAccounts: Option.isSome(maybeRepositoryAccounts),
          });
        },
      }),
      ...connectFunctions({ ...input, records }),
      ...records.functions,
      on,
      ...connectionChoiceFunctions(input),
      _cliState: internalQuery({
        args: {},
        handler: async (ctx) => Schema.encodeSync(CliState)(await readStoredCliState(ctx.db, organization)),
      }),
    },
    records,
    discoverAction: async (ctx: GenericActionCtx<GenericDataModel>): Promise<DiscoverResult> => {
      const who = await cliCallerOf(ctx, {
        organization,
        pipelineIdentities,
        allowNarrowCiJob: true,
        credential: { ci: true },
      });
      if (who.status !== "allowed") return who;
      return await discoverFor(ctx, who.caller, await readCliState(ctx, module), { ...CATALOG_USAGE_DEFAULTS, workflows: input.workflows });
    },
    dispatchOn,
    /** The connection a person names, as one of the organization's that is attached now. */
    findActive: async (ctx: GenericActionCtx<GenericDataModel>, specifier: string): Promise<Option.Option<ActiveConnection>> =>
      findNamed((await readCatalog(ctx, input, await readCliState(ctx, module))).active, specifier),
    forgetConnection: records.forgetConnection,
    ciPaths: { discover: CI_DISCOVER_PATH, on: CI_ON_PATH },
  };
};
