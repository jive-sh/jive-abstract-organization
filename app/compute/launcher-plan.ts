import { budgetOfStepKind, type WorkflowGraph } from "@jive-sh/workflow-platform"
import type { ConnectorGrant } from "../connectors/inventory"

/** A workflow's task counts as its component's `workflows.counts` answers them. */
export interface WorkflowCounts {
  readonly lines: ReadonlyArray<{ readonly line: string; readonly tasks: number }>
  readonly steps: ReadonlyArray<{ readonly step: string; readonly tasks: number }>
  readonly budgets: { readonly agents: { readonly inUse: number; readonly limit: number }; readonly cpu: { readonly inUse: number; readonly limit: number } }
}

/** What the launcher does for one compute resource of a workflow on one turn. */
export interface ResourcePlan {
  /** Tasks waiting on the lines into the resource's steps, and tasks in those steps now. */
  readonly queued: number
  readonly inSteps: number
  /** The most machines the resource may have at once: its workflow's budget for its steps' kinds, capped by the organization. */
  readonly limit: number
  /** How many machines to start now. */
  readonly start: number
  /** Whether every machine it has is to be removed: nothing is queued for its steps and nothing is in them. */
  readonly removeAll: boolean
}

/**
 * How many machines a workflow's compute resource needs now. One machine runs one step at a time, so the resource needs
 * a machine per task queued in front of its steps, up to its workflow's budget for those steps' kinds (the CPU budget for
 * code steps, the agent budget for agent steps) and the organization's own cap, less the machines it has. With nothing
 * queued and nothing running, it needs none. Pure.
 */
export const planResource = (input: {
  readonly graph: WorkflowGraph
  readonly steps: ReadonlyArray<string>
  readonly counts: WorkflowCounts
  /** The organization's cap on this resource's machines at once. */
  readonly most: number
  /** Machines started for it that haven't ended. */
  readonly live: number
}): ResourcePlan => {
  const steps = new Set(input.steps)
  const into = new Set(input.graph.lines.filter((line) => "step" in line.to && steps.has(line.to.step)).map((line) => line.id))
  const queued = input.counts.lines.filter((line) => into.has(line.line)).reduce((sum, line) => sum + line.tasks, 0)
  const inSteps = input.counts.steps.filter((step) => steps.has(step.step)).reduce((sum, step) => sum + step.tasks, 0)
  const kinds = new Set(input.graph.steps.filter((step) => steps.has(step.id)).map((step) => budgetOfStepKind(step.kind)))
  const budget = [...kinds].reduce((sum, kind) => sum + (kind === "none" ? 0 : input.counts.budgets[kind].limit), 0)
  const limit = Math.max(0, Math.min(budget, input.most))
  return {
    queued,
    inSteps,
    limit,
    start: Math.max(0, Math.min(queued, limit - input.live)),
    removeAll: queued === 0 && inSteps === 0,
  }
}

/**
 * A workflow's grants on its compute connection, one list since a holder's grants on a connection are replaced whole:
 * `run` in its pool and on each of its own machines, never on every machine, and what its other resources bound to
 * that connection grant it (`bound`). Pure.
 */
export const machineGrants = (input: { readonly pool: string; readonly workers: ReadonlyArray<string>; readonly bound: ReadonlyArray<ConnectorGrant> }): ReadonlyArray<ConnectorGrant> => [
  ...[input.pool, ...input.workers].map((instance) => ({ resourceType: "worker", instance, permission: "run" })),
  ...input.bound,
]

/** A worker's name in its pool: the workflow's name in the connector's spelling, then a unique part; at most 40 characters. */
export const workerNameOf = (input: { readonly workflow: string; readonly unique: string }): string => {
  const slug = input.workflow.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  const unique = input.unique.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16)
  const head = slug.slice(0, 40 - unique.length - 1).replace(/-+$/g, "")
  return head.length === 0 ? unique : `${head}-${unique}`
}

/** A package a machine may install: `name@version` or `@scope/name@version`, nothing a shell could read as more. */
const PACKAGE_SPEC = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@[0-9A-Za-z][0-9A-Za-z.+-]*$/

/** The platform's compute worker, inside the machine's install directory. */
export const COMPUTE_WORKER_ENTRY = "node_modules/@jive-sh/workflow-platform/worker/compute-worker.ts"

/**
 * The machine's command: install `packages` with Bun into an empty directory, then run the platform's compute worker,
 * which exits once no task is left. Refuses a package spec that is not plainly a name and a version.
 */
export const machineCommand = (packages: ReadonlyArray<string>): ReadonlyArray<string> => {
  const bad = packages.find((one) => !PACKAGE_SPEC.test(one))
  if (bad !== undefined) throw new Error(`"${bad}" is no package name and version a machine may install`)
  if (!packages.some((one) => one.startsWith("@jive-sh/workflow-platform@"))) throw new Error("a machine installs @jive-sh/workflow-platform, whose compute worker it runs")
  const script = [
    "set -e",
    "mkdir -p /work && cd /work",
    `echo '{"private":true}' > package.json`,
    `bun add --no-progress ${packages.join(" ")} > /dev/null`,
    `exec bun ${COMPUTE_WORKER_ENTRY}`,
  ].join("; ")
  return ["sh", "-c", script]
}
