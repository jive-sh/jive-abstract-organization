import { getWorkerSessionToken } from "../session-sync/crypto";
import {
  computeHostLauncherFunctions,
  migrateLegacyVolumeBindings,
  readSpendingLimit,
  workflowInstallation,
  type ComputeHostLauncherInput,
  type ConnectorContract,
} from "@jive-sh/workflow-platform";
import { Array as Arr, Option } from "effect";
import { ConnectorInventory, type InstalledConnector } from "../connectors/inventory";
import { ORGANIZATION_BOUND_CALL_PROVIDERS } from "../workflows/resource-call";
import { findComputeConnectionsOfAccount } from "./connections";
import { computeLauncherReadback } from "./readback";

export type { ConnectorContract };

export interface ComputeInstallation extends Pick<
  ComputeHostLauncherInput,
  "module" | "mount" | "workerModule" | "maybeWorkerScopedPool" | "connector" | "workflows" | "components" | "organization"
> {
  readonly connectors: {
    readonly organization: string;
    readonly installed: ReadonlyArray<InstalledConnector>;
  };
}

/** Organization wiring around `@jive-sh/workflow-platform`'s `computeHostLauncherFunctions`. */
export const computeLauncherFunctions = (input: ComputeInstallation) => {
  const { organization, connectors, workflows, mount, components, module, workerModule, maybeWorkerScopedPool, connector } = input;
  const mounted = connectors.installed.filter((one) => one.mount === mount);
  const maybeSystem = mounted.length === 1 ? Option.map(Arr.head(mounted), ({ identity }) => identity.system) : Option.none<string>();
  if (connector.contract === "machine" && Option.exists(maybeSystem, (system) => connector.system !== system)) {
    throw new Error(`Compute connector contract system "${connector.system}" does not match installed mount "${mount}"`);
  }
  const inventory = new ConnectorInventory({ ...connectors, components });
  const { resources, models } = workflowInstallation({
    organization,
    components,
    inventory,
    workflows,
    workflowNames: workflows.map(({ name }) => name),
    workerModelResources: {},
    otherUses: [],
    boundCalls: ORGANIZATION_BOUND_CALL_PROVIDERS,
  });

  const launcher = computeHostLauncherFunctions({
    organization,
    mount,
    workflows,
    module,
    workerModule,
    components,
    connectors,
    maybeWorkerScopedPool,
    connector,
    resources: {
      requirementsFor: (ctx, workflow) => resources.requirementsFor(ctx, workflow),
      findAvailableModel: (ctx, names, bound) => models.findAvailableModel(ctx, names, bound),
      modelChoiceAvailable: async (ctx, workflow, group, bound) => Option.isSome(await models.selectModel(ctx, workflow, group, bound, Option.none())),
      findBoundFor: (ctx, asked) => resources.findBoundOfStep(ctx, asked),
      findConnectionsOfAccount: (ctx, asked) =>
        Option.match(maybeSystem, {
          onNone: () => Promise.resolve([]),
          onSome: (system) => findComputeConnectionsOfAccount(ctx, { organization, mount, system, maybeWorkerScopedPool, components }, asked),
        }),
    },
    readSpendingLimit,
    findOrganizationSiteUrl: () => Option.fromUndefinedOr(process.env["CONVEX_SITE_URL"]),
    getWorkerSessionToken,
    maybeMigrateLegacyBindings: Option.some(migrateLegacyVolumeBindings),
  });

  return {
    ...launcher,
    readback: computeLauncherReadback({ organization, mount, module, maybeWorkerScopedPool }),
  };
};
