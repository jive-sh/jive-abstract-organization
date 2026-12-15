import { computeLauncherFunctions as platformFunctions, type ComputeLauncherInput } from "@jive-sh/workflow-platform"
import { workflowInstallation, type WorkflowInstallation } from "../workflows/functions"
import { workflowHolder } from "../workflows/resources"
import { readSpendingLimit } from "../workflows/spending-limit"
import { organizationIssuer, signWorkerToken, WORKER_SIGNING_KEY_VARIABLE } from "../worker-access/organization-tokens"
import { prepareCompute, requireActiveCompute } from "./prepare"

interface ComputeInstallation extends Pick<ComputeLauncherInput, "module" | "mount" | "workerModule" | "workerScopedPool" | "workflows" | "components" | "organization"> {
  readonly connectors: WorkflowInstallation["connectors"]
}

/** The app supplies its own installed components, live bindings and token issuer. Only the platform schedules work. */
export function computeLauncherFunctions(input: ComputeInstallation) {
  const { organization, connectors, workflows, mount } = input
  if (!organization || connectors.organization !== organization ||
      connectors.installed.filter((one) => one.mount === mount).length !== 1) {
    throw new Error("Compute requires one installed connector of this organization")
  }
  const { resources, inventory } = workflowInstallation({ ...input, workflowNames: workflows.map((one) => one.name) })
  const platform = platformFunctions({
    ...input,
    resources: {
      async requirementsFor(ctx, workflow) {
        await requireActiveCompute(ctx.db, organization, mount, input.workerScopedPool)
        return resources.requirementsFor(ctx, workflow)
      },
      firstAvailableModel: (ctx, workflow, names, bound) => resources.firstAvailableModel(ctx, workflow, names, bound),
      reconcileGrants: (ctx, args) => resources.reconcileGrants(ctx, args),
      grantsOn: (ctx, args) => resources.grantsOn(ctx, args),
    },
    inventory: {
      async connections(ctx) {
        await requireActiveCompute(ctx.db, organization, mount, input.workerScopedPool)
        const enabled = []
        for (const entry of await inventory.connections(ctx)) {
          if (entry.connection.startsWith(mount + ":") && await inventory.computeConnection(ctx, entry.connection, "worker")) enabled.push(entry)
        }
        return enabled
      },
    },
    workflowHolder,
    readSpendingLimit,
    organizationIssuer,
    signingKey: () => process.env[WORKER_SIGNING_KEY_VARIABLE],
    signWorkerToken,
  })
  return { ...platform, prepare: prepareCompute(organization, mount, input.components[mount]!, input.workerScopedPool) }
}
