import { getWorkerSessionToken } from "../session-sync/crypto";
import {
  computeHostLauncherFunctions,
  migrateLegacyVolumeBindings,
  readSpendingLimit,
  workflowInstallation,
  type ComputeHostLauncherInput,
} from "@jive-sh/workflow-platform";
import { Option } from "effect";
import { ConnectorInventory, type InstalledConnector } from "../connectors/inventory";
import { ORGANIZATION_BOUND_CALL_PROVIDERS } from "../workflows/resource-call";
import { computeLauncherReadback } from "./readback";

interface ComputeInstallation extends Pick<
  ComputeHostLauncherInput,
  "module" | "mount" | "workerModule" | "maybeWorkerScopedPool" | "workflows" | "components" | "organization"
> {
  readonly connectors: {
    readonly organization: string;
    readonly installed: ReadonlyArray<InstalledConnector>;
  };
}

/** Organization wiring around `@jive-sh/workflow-platform`'s `computeHostLauncherFunctions`. */
export const computeLauncherFunctions = (input: ComputeInstallation) => {
  const { organization, connectors, workflows, mount, components, module, workerModule, maybeWorkerScopedPool } = input;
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
    resources: {
      requirementsFor: (ctx, workflow) => resources.requirementsFor(ctx, workflow),
      findAvailableModel: (ctx, workflow, names, bound) => models.findAvailableModel(ctx, workflow, names, bound),
      modelChoiceAvailable: async (ctx, workflow, group, bound) => Option.isSome(await models.selectModel(ctx, workflow, group, bound, Option.none())),
      findBoundFor: (ctx, asked) => resources.findBoundOfStep(ctx, asked),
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
