import { computeResourcesOf, type Workflow } from "@jive-sh/workflow-platform"
import { internalActionGeneric, internalMutationGeneric, internalQueryGeneric, makeFunctionReference } from "convex/server"
import { v } from "convex/values"
import { type ConnectorGrant, ConnectorInventory, type InstalledConnector } from "../connectors/inventory"
import { OrganizationResources } from "../workflows/resources"
import { organizationIssuer, signWorkerToken, WORKER_SIGNING_KEY_VARIABLE } from "../worker-access/organization-tokens"
import { workflowHolder } from "./launcher-tables"
import { machineCommand, machineGrants, planResource, workerNameOf, type WorkflowCounts } from "./launcher-plan"

/** The network a machine's container may reach, as the compute provider names it. */
export type MachineNetwork =
  | { readonly kind: "none" }
  | { readonly kind: "addresses"; readonly addresses: ReadonlyArray<string>; readonly ports?: ReadonlyArray<number> }
  | { readonly kind: "internet" }

/**
 * The machines an organization gives one compute resource of one of its workflows. The organization sets them in its
 * install list, beside the workflow, so its own repository decides what its workflows may cost.
 */
export interface ComputeMachines {
  /** The packages each machine installs with Bun: `@jive-sh/workflow-platform`, `convex`, `effect` and the workflow's package, each `name@version`. */
  readonly install: ReadonlyArray<string>
  /** The module exporting the workflow's definition, as the machine imports it (`<package>/workflows`). */
  readonly module: string
  readonly cpus: number
  readonly memoryGib: number
  /** How long one machine may run; its token lasts as long. */
  readonly timeoutSeconds: number
  /** What it may reach: a machine reaches the organization's server and npm, so `internet` unless those are listed. */
  readonly network: MachineNetwork
  /** The most machines at once, below the workflow's budget. */
  readonly most: number
  /** The container image; `oven/bun:1` unless set. */
  readonly image?: string
}

/** The image a machine runs unless its organization names another: Bun, which installs and runs the worker. */
export const DEFAULT_MACHINE_IMAGE = "oven/bun:1"

/** The holder of the launcher's checks of the compute connection. */
export const CHECK_HOLDER = "organization:compute-check"

/** How long a machine's grant outlives its deadline, so the connector's own removal at the deadline still holds one. */
const GRANT_AFTER_DEADLINE_MS = 10 * 60_000

/** The compute connector's component, as the launcher calls it. */
interface ComputeComponent {
  readonly connection: { readonly allow: any }
  readonly workers: { readonly create: any; readonly get: any; readonly remove: any }
}

/**
 * THE COMPUTE LAUNCHER: the organization's server starting machines for its workflows' steps. A workflow opts in by
 * declaring a compute worker resource (`{ provider: "compute", type: "worker" }`) for some of its steps; the organization
 * binds it to its compute connection with the pool its machines run in as the instance, and gives it `ComputeMachines`.
 * Each turn of `launch` (the organization's cron runs it) reads every such resource's queue, starts a machine per task
 * queued in front of its steps up to the workflow's budget and the organization's cap, notes machines that ended, and
 * removes every machine of a resource with nothing queued or running. Each machine runs the platform's compute worker
 * with a token this server signs for that machine and workflow only (`organization-tokens.ts`), good until the machine's
 * deadline or until it ends here, whichever comes first.
 *
 * `check` starts one machine that only prints, to prove the connection boots machines and takes their reports back.
 */
export const computeLauncherFunctions = (input: {
  readonly organization: string
  /** The app module exporting these functions, so they can call each other. */
  readonly module: string
  /** The name the compute connector is mounted under (`computeDigitalOcean`). */
  readonly mount: string
  /** The app module exporting the worker functions (`workerFunctions`) machines call. */
  readonly workerModule: string
  readonly workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any>>
  /** Per workflow, per compute resource it declares: its machines. A resource with none gets no machine. */
  readonly machines: Readonly<Record<string, Readonly<Record<string, ComputeMachines>>>>
  readonly connectors: { readonly organization: string; readonly installed: ReadonlyArray<InstalledConnector> }
  readonly components: Readonly<Record<string, object>>
}) => {
  const { organization } = input
  const compute = input.components[input.mount] as ComputeComponent | undefined
  if (compute === undefined) throw new Error(`the compute connector ${input.mount} has no component; convex.config.ts installs it with installConnectors`)
  const byName = new Map(input.workflows.map((definition) => [definition.name, { definition, component: input.components[definition.name] as any }]))
  for (const [workflow, component] of byName) {
    if (component.component === undefined) throw new Error(`${workflow} has no component; convex.config.ts installs it with installWorkflows`)
  }
  for (const [workflow, resources] of Object.entries(input.machines)) {
    const declared = byName.get(workflow)
    if (declared === undefined) throw new Error(`machines are set for ${workflow}, which the organization doesn't install`)
    for (const resource of Object.keys(resources)) {
      if (!computeResourcesOf(declared.definition.graph).some((one) => one.resource === resource)) throw new Error(`${workflow} declares no compute worker resource ${resource}`)
    }
  }
  const resources = new OrganizationResources(byName, new ConnectorInventory({ ...input.connectors, components: input.components }))
  const own = (name: string) => makeFunctionReference<any>(`${input.module}:${name}`) as any
  /** The connector's own id of a connection the inventory names `<mount>:<id>`, or null for another connector's. */
  const connectionIdOf = (connection: string): string | null => (connection.startsWith(`${input.mount}:`) ? connection.slice(input.mount.length + 1) : null)
  const caller = (holder: string) => ({ holder, organization })

  /**
   * Makes the holder's grants exactly: `run` in `pool`, to start machines there, and `run` on each of its machines whose
   * deadline is not long past, so it can read and remove them, never `run` on every machine; and `bound`, what the
   * workflow's other resources bound to this connection grant it, since one holder's grants on a connection are one list.
   */
  const grant = async (ctx: any, args: { readonly connection: string; readonly holder: string; readonly pool: string; readonly workers: ReadonlyArray<string>; readonly bound: ReadonlyArray<ConnectorGrant> }) =>
    ctx.runMutation(compute.connection.allow, {
      connection: args.connection,
      organization,
      holder: args.holder,
      grants: [...machineGrants({ pool: args.pool, workers: args.workers, bound: args.bound })],
    })

  /** Starts one machine: records it first, so its token is good from its first call, then grants and creates it. */
  const start = async (ctx: any, args: {
    readonly connection: string
    readonly holder: string
    readonly pool: string
    readonly workflow: string | null
    readonly resource: string | null
    readonly name: string
    readonly spec: (worker: string, deadline: number) => Promise<Record<string, unknown>>
    readonly timeoutSeconds: number
    readonly bound: ReadonlyArray<ConnectorGrant>
  }): Promise<{ readonly worker: string; readonly status: string; readonly reason?: string }> => {
    const worker = `${args.pool}/${args.name}`
    const now = Date.now()
    const deadline = now + args.timeoutSeconds * 1000
    const spec = await args.spec(worker, deadline)
    await ctx.runMutation(own("recordStart"), { worker, connection: args.connection, holder: args.holder, workflow: args.workflow, resource: args.resource, startedAt: now, deadline })
    const held: ReadonlyArray<string> = await ctx.runQuery(own("grantedWorkers"), { holder: args.holder, since: now - GRANT_AFTER_DEADLINE_MS })
    await grant(ctx, { connection: args.connection, holder: args.holder, pool: args.pool, workers: held, bound: args.bound })
    const created = await ctx.runAction(compute.workers.create, { connection: args.connection, caller: caller(args.holder), spec }) as { readonly status: string; readonly reason?: string }
    if (created.status === "refused" || created.status === "personNeeded") {
      await ctx.runMutation(own("recordEnd"), { worker, result: `not started: ${created.reason ?? created.status}`, exitCode: null })
      return { worker, status: created.status, ...(created.reason !== undefined ? { reason: created.reason } : {}) }
    }
    return { worker, status: created.status }
  }

  /** Asks the connector how a machine is and records it once it has ended. */
  const refresh = async (ctx: any, row: { readonly worker: string; readonly connection: string; readonly holder: string; readonly deadline: number }) => {
    const answer = await ctx.runAction(compute.workers.get, { connection: row.connection, caller: caller(row.holder), id: row.worker }) as
      | { readonly status: "found"; readonly resource: { readonly state: string; readonly exitCode: number | null; readonly output: string | null } }
      | { readonly status: string; readonly reason?: string }
    if (answer.status === "found" && "resource" in answer) {
      const { state, exitCode } = answer.resource
      if (state === "succeeded" || state === "failed" || state === "timedOut") await ctx.runMutation(own("recordEnd"), { worker: row.worker, result: state, exitCode })
      else if (state === "running") await ctx.runMutation(own("recordRunning"), { worker: row.worker })
    } else if (answer.status === "missing" || row.deadline + GRANT_AFTER_DEADLINE_MS < Date.now()) {
      await ctx.runMutation(own("recordEnd"), { worker: row.worker, result: answer.status === "missing" ? "missing at the connector" : "past its deadline", exitCode: null })
    }
    return answer
  }

  const unique = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 4).toString(36)}`

  return {
    /** One turn of the launcher; the organization's cron runs it. Answers what it did, per compute resource. */
    launch: internalActionGeneric({
      args: {},
      handler: async (ctx: any) => {
        const plans: ReadonlyArray<any> = await ctx.runQuery(own("plans"), {})
        const done: Array<Record<string, unknown>> = []
        for (const plan of plans) {
          for (const row of plan.live) await refresh(ctx, row)
          if (plan.status !== "ready") {
            done.push({ workflow: plan.workflow, resource: plan.resource, status: plan.status, reason: plan.reason })
            continue
          }
          const live: ReadonlyArray<any> = await ctx.runQuery(own("liveFor"), { workflow: plan.workflow, resource: plan.resource })
          const decided = planResource({ graph: byName.get(plan.workflow)!.definition.graph, steps: plan.steps, counts: plan.counts, most: plan.machines.most, live: live.length })
          const started: Array<unknown> = []
          const removed: Array<string> = []
          if (decided.removeAll) {
            for (const row of live) {
              await ctx.runAction(compute.workers.remove, { connection: row.connection, caller: caller(row.holder), id: row.worker })
              await ctx.runMutation(own("recordEnd"), { worker: row.worker, result: "removed", exitCode: null })
              removed.push(row.worker)
            }
          }
          for (let index = 0; index < decided.start; index += 1) {
            const machines: { readonly install: ReadonlyArray<string>; readonly module: string } & Record<string, any> = plan.machines
            started.push(await start(ctx, {
              connection: plan.connection,
              holder: workflowHolder(plan.workflow),
              pool: plan.pool,
              workflow: plan.workflow,
              resource: plan.resource,
              name: workerNameOf({ workflow: plan.workflow, unique: unique() }),
              timeoutSeconds: machines.timeoutSeconds,
              bound: plan.bound,
              spec: async (worker, deadline) => {
                const issuer = organizationIssuer()
                const url = process.env["CONVEX_CLOUD_URL"]
                if (issuer === undefined || url === undefined) throw new Error("the server knows no address of its own (CONVEX_SITE_URL, CONVEX_CLOUD_URL)")
                const token = await signWorkerToken({ issuer, signingKey: process.env[WORKER_SIGNING_KEY_VARIABLE], organization, worker, workflow: plan.workflow, expiresAt: deadline, now: Date.now() })
                return {
                  pool: plan.pool,
                  name: worker.slice(plan.pool.length + 1),
                  image: machines.image ?? DEFAULT_MACHINE_IMAGE,
                  command: [...machineCommand(machines.install)],
                  environment: {
                    JIVE_ORGANIZATION_URL: url,
                    JIVE_ORGANIZATION_SITE_URL: issuer,
                    JIVE_WORKER_MODULE: input.workerModule,
                    JIVE_WORKER_TOKEN: token,
                    JIVE_WORKER_ID: worker,
                    JIVE_WORKFLOW: plan.workflow,
                    JIVE_WORKFLOW_MODULE: machines.module,
                    JIVE_COMPUTE_RESOURCE: plan.resource,
                  },
                  cpus: machines.cpus,
                  memoryGib: machines.memoryGib,
                  volumes: [],
                  network: machines.network,
                  timeoutSeconds: machines.timeoutSeconds,
                }
              },
            }))
          }
          done.push({ workflow: plan.workflow, resource: plan.resource, status: "ready", queued: decided.queued, inSteps: decided.inSteps, limit: decided.limit, live: live.length, started, removed })
        }
        return done
      },
    }),

    /**
     * Starts one machine in `pool` that prints and exits, as the launcher's own check holder, to prove the compute
     * connection boots machines and takes their reports back. `worker` then reads how it went.
     */
    check: internalActionGeneric({
      args: { pool: v.string(), connection: v.optional(v.string()) },
      handler: async (ctx: any, args) => {
        const connections: ReadonlyArray<{ readonly connection: string }> = await ctx.runQuery(own("computeConnections"), {})
        const chosen = args.connection === undefined ? (connections.length === 1 ? connections[0] : undefined) : connections.find((one) => one.connection === args.connection)
        if (chosen === undefined) return { status: "refused", reason: connections.length === 0 ? "the organization has no compute connection" : "name one of the organization's compute connections" }
        return start(ctx, {
          connection: chosen.connection,
          holder: CHECK_HOLDER,
          pool: args.pool,
          workflow: null,
          resource: null,
          name: workerNameOf({ workflow: "check", unique: unique() }),
          timeoutSeconds: 600,
          bound: [],
          spec: async (worker) => ({
            pool: args.pool,
            name: worker.slice(args.pool.length + 1),
            image: "alpine:3.20",
            command: ["sh", "-c", "echo jive compute check on $(uname -m), $(nproc) CPUs; date -u"],
            environment: {},
            cpus: 1,
            memoryGib: 1,
            volumes: [],
            network: { kind: "none" },
            timeoutSeconds: 600,
          }),
        })
      },
    }),

    /** A machine the launcher started: the connector's answer for it (state, exit code, output), recorded here once it ended. */
    worker: internalActionGeneric({
      args: { worker: v.string() },
      handler: async (ctx: any, args) => {
        const row = await ctx.runQuery(own("launched"), { worker: args.worker })
        if (row === null) return { status: "missing" }
        return refresh(ctx, row)
      },
    }),

    /** For each compute resource with machines set: its binding, steps and counts, and its machines not yet ended. */
    plans: internalQueryGeneric({
      args: {},
      handler: async (ctx: any) => {
        const plans: Array<Record<string, unknown>> = []
        const notEnded: ReadonlyArray<any> = [
          ...(await ctx.db.query("computeLaunches").withIndex("by_state", (q: any) => q.eq("state", "starting")).collect()),
          ...(await ctx.db.query("computeLaunches").withIndex("by_state", (q: any) => q.eq("state", "running")).collect()),
        ]
        for (const [workflow, perResource] of Object.entries(input.machines)) {
          const installed = byName.get(workflow)!
          for (const [resource, machines] of Object.entries(perResource)) {
            const steps = computeResourcesOf(installed.definition.graph).find((one) => one.resource === resource)!.steps
            const base = { workflow, resource, steps, machines, live: notEnded.filter((row) => row.workflow === workflow && row.resource === resource) }
            const requirement = (await resources.requirementsFor(ctx, workflow)).find((one) => one.name === resource)
            if (requirement === undefined || requirement.status === "unbound") {
              plans.push({ ...base, status: "unbound", reason: requirement?.status === "unbound" ? requirement.reason : "not declared" })
              continue
            }
            const connection = connectionIdOf(requirement.binding.connection)
            if (connection === null) {
              plans.push({ ...base, status: "unbound", reason: `bound to ${requirement.binding.connection}, which isn't a connection of ${input.mount}` })
              continue
            }
            const registered = await ctx.runQuery(installed.component.workflows.get, { workflow })
            if (registered === null) {
              plans.push({ ...base, status: "unregistered", reason: `${workflow} is not registered yet` })
              continue
            }
            const counts: WorkflowCounts = await ctx.runQuery(installed.component.workflows.counts, { workflow })
            const bound = await resources.grantsOn(ctx, { workflow, connection: requirement.binding.connection })
            plans.push({ ...base, status: "ready", connection, pool: requirement.binding.instance, counts, bound })
          }
        }
        // A check's machines are refreshed with the rest, so they end here too.
        const checks = notEnded.filter((row) => row.workflow === null)
        if (checks.length > 0) plans.push({ workflow: null, resource: null, status: "checks", reason: "machines of checks", live: checks })
        return plans
      },
    }),
    /** The organization's connections of this compute connector, by the connector's own id. */
    computeConnections: internalQueryGeneric({
      args: {},
      handler: async (ctx: any) => {
        const inventory = new ConnectorInventory({ ...input.connectors, components: input.components })
        const all: ReadonlyArray<{ readonly connection: string }> = await inventory.connections(ctx)
        return all.flatMap((one) => {
          const id = connectionIdOf(one.connection)
          return id === null ? [] : [{ connection: id }]
        })
      },
    }),
    liveFor: internalQueryGeneric({
      args: { workflow: v.string(), resource: v.string() },
      handler: async (ctx: any, args) => {
        const rows = await ctx.db.query("computeLaunches").withIndex("by_holder", (q: any) => q.eq("holder", workflowHolder(args.workflow))).collect()
        return rows.filter((row: any) => row.state !== "ended" && row.resource === args.resource)
      },
    }),
    launched: internalQueryGeneric({
      args: { worker: v.string() },
      handler: (ctx: any, args) => ctx.db.query("computeLaunches").withIndex("by_worker", (q: any) => q.eq("worker", args.worker)).unique(),
    }),
    /** The machines of `holder` whose grants still count: those not ended, and those whose deadline passed after `since`. */
    grantedWorkers: internalQueryGeneric({
      args: { holder: v.string(), since: v.number() },
      handler: async (ctx: any, args) => {
        const rows = await ctx.db.query("computeLaunches").withIndex("by_holder", (q: any) => q.eq("holder", args.holder)).collect()
        return rows.filter((row: any) => row.state !== "ended" || row.deadline > args.since).map((row: any) => row.worker)
      },
    }),
    recordStart: internalMutationGeneric({
      args: { worker: v.string(), connection: v.string(), holder: v.string(), workflow: v.union(v.string(), v.null()), resource: v.union(v.string(), v.null()), startedAt: v.number(), deadline: v.number() },
      handler: async (ctx: any, args) => {
        await ctx.db.insert("computeLaunches", { ...args, state: "starting" })
        return null
      },
    }),
    recordRunning: internalMutationGeneric({
      args: { worker: v.string() },
      handler: async (ctx: any, args) => {
        const row = await ctx.db.query("computeLaunches").withIndex("by_worker", (q: any) => q.eq("worker", args.worker)).unique()
        if (row !== null && row.state === "starting") await ctx.db.patch(row._id, { state: "running" })
        return null
      },
    }),
    /** Ends a machine's row, which also ends its token; a row already ended keeps how it first ended. */
    recordEnd: internalMutationGeneric({
      args: { worker: v.string(), result: v.string(), exitCode: v.union(v.number(), v.null()) },
      handler: async (ctx: any, args) => {
        const row = await ctx.db.query("computeLaunches").withIndex("by_worker", (q: any) => q.eq("worker", args.worker)).unique()
        if (row !== null && row.state !== "ended") await ctx.db.patch(row._id, { state: "ended", endedAt: Date.now(), result: args.result, exitCode: args.exitCode })
        return null
      },
    }),
  }
}

