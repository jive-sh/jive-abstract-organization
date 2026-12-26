import { computeLauncherFunctions as platformFunctions, type ComputeLauncherInput, type WorkerCapability } from "@jive-sh/workflow-platform"
import { Option } from "effect"
import { workflowInstallation, type WorkflowInstallation } from "../workflows/functions"
import { workflowHolder } from "../workflows/resources"
import { readSpendingLimit } from "../workflows/spending-limit"
import { ownIssuerOfServer, signWorkerToken, WORKER_SIGNING_KEY_VARIABLE } from "../worker-access/organization-tokens"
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
  const scope = { organization, mount, maybeWorkerScopedPool: Option.fromUndefinedOr(input.workerScopedPool) }
  const { resources, installed } = workflowInstallation({ ...input, workflowNames: workflows.map((one) => one.name) })
  const platform = platformFunctions({
    organization, mount, workflows, module: input.module, workerModule: input.workerModule,
    ...(input.workerScopedPool === undefined ? {} : { workerScopedPool: input.workerScopedPool }),
    components: input.components,
    resources: {
      async requirementsFor(ctx, workflow) {
        await requireActiveCompute(ctx.db, scope)
        return resources.requirementsFor(ctx, workflow)
      },
      firstAvailableModel: (ctx, workflow, names, bound) => resources.firstAvailableModel(ctx, workflow, names, bound),
      modelChoiceAvailable: async (ctx, workflow, group, bound) => (await resources.selectModel(ctx, workflow, group, bound)) !== null,
      async workerCapability(ctx, request) {
        await requireActiveCompute(ctx.db, scope)
        const { workflow, step, resource, binding, permission } = request
        const graph = installed(workflow).definition.graph
        const declared = graph.resources?.[resource]
        const machine = graph.steps.find((one) => one.id === step)
        if (!machine?.machine || !machine.access?.resources?.includes(resource) || permission !== "run" ||
            declared?.provider !== "compute" || declared.type !== "worker" || !declared.permissions?.includes(permission)) return null
        const current = (await resources.boundFor(ctx, { workflow, step }))?.[resource]
        if (!current || current.provider !== binding.provider || current.type !== binding.type ||
            current.connection !== binding.connection || current.instance !== binding.instance || !current.connection.startsWith(mount + ":")) return null
        const { workers } = input.components[mount] as Pick<WorkerCapability, "workers">
        return {
          caller: { organization, holder: workflowHolder(workflow) },
          workers: { createBound: workers.createBound, getBound: workers.getBound, removeBound: workers.removeBound },
        }
      },
    },
    readSpendingLimit,
    organizationIssuer: () => Option.getOrUndefined(ownIssuerOfServer()),
    signingKey: () => process.env[WORKER_SIGNING_KEY_VARIABLE],
    signWorkerToken,
  })
  return { ...platform, prepare: prepareCompute({ ...scope, components: input.components, module: input.module }) }
}
