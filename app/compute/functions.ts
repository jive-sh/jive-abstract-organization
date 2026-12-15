import { actionGeneric, httpActionGeneric } from "convex/server"
import { ciArguments, ciOperation } from "../ci-gate/http"
import { v } from "convex/values"
import { callerArgument, callerOfCall } from "../connectors/caller"
import type { Caller } from "../callers"
import { pipelineIdentitiesOf } from "../ci-gate/claims"
import type { InstalledConnector } from "../connectors/inventory"
import { workerReportPath } from "./worker-report"

/**
 * Running a compute connector's workers and filesystems (DigitalOcean's, `jive-connector-digitalocean`) through
 * one of the organization's compute connections, for a job the CI gate lets in or a person Jive signed a token for.
 * These calls write no grant: each acts as its caller's holder (`repository:<GitHub repository id>` for a job,
 * `account:<account>` for a person), and the connector refuses whatever that holder hasn't been granted. A job therefore
 * runs nothing until an owner grants its repository, through `allow`. The grants the connector checks: creating a
 * worker needs `run` on its pool; reading or removing one needs `run` on it or on every worker (`*`); mounting a filesystem
 * needs `mount` on it; creating or removing a filesystem needs `administer` on it.
 *
 * Moved from Jive's server (`computeWorkers.ts` and the worker report route in `http.ts`): the same functions, the
 * same names and the same grants, over this organization's own connector.
 */

/** The output a worker sends, base64, and the rest of its report, with room to spare. */
const WORKER_REPORT_MAX_BYTES = 128 * 1024

const refused = (reason: string) => ({ status: "refused" as const, reason })

/** The compute connector's component, as the functions here call it. */
interface ComputeComponent {
  readonly connection: { readonly forOrganization: any; readonly allow: any }
  readonly workers: { readonly create: any; readonly get: any; readonly remove: any }
  readonly filesystems: { readonly create: any; readonly remove: any }
  readonly reports: { readonly report: any }
}

export const computeFunctions = (input: {
  readonly organization: string
  /** The connectors the organization installs: a job may call only from one of its git host connectors' pipelines. */
  readonly installed: ReadonlyArray<InstalledConnector>
  /** The name the compute connector is mounted under (`computeDigitalOcean`) and the system it connects to (`digitalocean`). */
  readonly mount: string
  readonly system: string
  readonly components: Readonly<Record<string, object>>
}) => {
  const { organization } = input
  const pipelineIdentities = pipelineIdentitiesOf(input.installed)
  const component = input.components[input.mount] as ComputeComponent | undefined
  if (component === undefined) throw new Error(`the compute connector ${input.mount} has no component; convex.config.ts installs it with installConnectors`)

  /** The caller and the connection to act through: the one named, if it is the organization's, or its only one. */
  const resolved = async (ctx: any, args: { readonly connection?: string | undefined }): Promise<{ readonly status: "allowed"; readonly caller: Caller; readonly connection: string } | ReturnType<typeof refused>> => {
    const who = await callerOfCall(ctx, { organization, pipelineIdentities })
    if (who.status !== "allowed") return refused(who.reason)
    const connections: ReadonlyArray<{ readonly connection: string }> = await ctx.runQuery(component.connection.forOrganization, { organization })
    const named = args.connection
    const chosen = named === undefined
      ? (connections.length === 1 ? connections[0] : undefined)
      : connections.find(({ connection }) => named === connection || named === `${input.mount}:${connection}`)
    if (chosen === undefined) {
      return refused(connections.length === 0 ? `The organization has no ${input.system} connection.`
        : named === undefined ? `The organization has several ${input.system} connections; name one.` : `That isn't one of the organization's ${input.system} connections.`)
    }
    return { status: "allowed", caller: who.caller, connection: chosen.connection }
  }

  const identity = { connection: v.optional(v.string()) }
  /** Runs one of the connector's functions on the resolved connection, as the caller's holder. */
  const asCaller = (reference: (compute: ComputeComponent) => any, own: (args: any) => Record<string, unknown>) =>
    async (ctx: any, args: any): Promise<unknown> => {
      const found = await resolved(ctx, args)
      if (found.status !== "allowed") return found
      return await ctx.runAction(reference(component), { connection: found.connection, caller: callerArgument(found.caller, organization), ...own(args) })
    }

  const run = asCaller((compute) => compute.workers.create, ({ spec }) => ({ spec }))
  const get = asCaller((compute) => compute.workers.get, ({ id }) => ({ id }))
  const remove = asCaller((compute) => compute.workers.remove, ({ id }) => ({ id }))
  const createFilesystem = asCaller((compute) => compute.filesystems.create, ({ spec }) => ({ spec }))
  const removeFilesystem = asCaller((compute) => compute.filesystems.remove, ({ id }) => ({ id }))
  const functions = {
    /**
     * The trusted setup: an owner replaces every compute grant of one holder, a repository of the organization's (by
     * GitHub's repository id) or the owner's own account. Only the grants named here are written, and nothing a worker
     * call sends ever becomes one.
     */
    allow: actionGeneric({
      args: {
        ...identity,
        holder: v.union(v.object({ repository: v.string() }), v.object({ account: v.literal("self") })),
        grants: v.array(v.object({ resourceType: v.string(), instance: v.string(), permission: v.string(), immutableId: v.optional(v.string()) })),
      },
      handler: async (ctx, { holder, grants, ...args }): Promise<unknown> => {
        const found = await resolved(ctx, args)
        if (found.status !== "allowed") return found
        if (found.caller.kind !== "person" || found.caller.role !== "owner") return refused("Only an owner of this organization may grant compute.")
        if (grants.some(({ immutableId }) => immutableId !== undefined)) return refused(`${input.system} compute grants accept resource names only.`)
        if ("repository" in holder && !/^[0-9]{1,20}$/.test(holder.repository)) return refused("A repository is named by its GitHub repository id.")
        const named = "repository" in holder ? `repository:${holder.repository}` : found.caller.holder
        await ctx.runMutation(component.connection.allow, { connection: found.connection, organization, holder: named, grants })
        return { status: "allowed" as const, holder: named }
      },
    }),
    /** Starts a worker from `spec`, the compute provider's worker spec, passed to the connector, which checks it, unchanged. */
    run: actionGeneric({ args: { ...identity, spec: v.any() }, handler: run }),
    /** A worker: its state, exit code and output, before and after its machine is gone. */
    get: actionGeneric({ args: { ...identity, id: v.string() }, handler: get }),
    /** Removes a worker at once. */
    remove: actionGeneric({ args: { ...identity, id: v.string() }, handler: remove }),
    /** Makes a filesystem, which workers granted `mount` on it may mount. */
    createFilesystem: actionGeneric({ args: { ...identity, spec: v.any() }, handler: createFilesystem }),
    /** Removes a filesystem. */
    removeFilesystem: actionGeneric({ args: { ...identity, id: v.string() }, handler: removeFilesystem }),
    /** The path `workerReport` is routed at in the app's `http.ts`. */
    workerReportPath: workerReportPath(input.system),
    /**
     * `POST <workerReportPath>`, which the app's `http.ts` routes here: a worker's machine posts its result once, with the one-time secret made for that worker.
     * The connector takes it or not, and the machine learns only which. It needs no token: the secret, single-use and good
     * only for its own worker until its deadline, is the proof.
     */
    workerReport: httpActionGeneric(async (ctx, request) => {
      const text = await request.text()
      if (new TextEncoder().encode(text).length > WORKER_REPORT_MAX_BYTES) return new Response(null, { status: 413 })
      const body = reportOf(text)
      if (body === null) return new Response(null, { status: 400 })
      const taken = await ctx.runAction(component.reports.report, body) as { readonly status: string }
      return new Response(null, { status: taken.status === "accepted" ? 204 : 403 })
    }),
  }
  const byId = { connection: ciArguments.optionalString, id: ciArguments.string }
  const bySpec = { connection: ciArguments.optionalString, spec: ciArguments.any }
  const createShare = ciOperation(createFilesystem, bySpec)
  const removeShare = ciOperation(removeFilesystem, byId)
  return {
    ...functions,
    // Preserve the public member and CI routes. Both use the filesystem connector and its current grants.
    createVolume: functions.createFilesystem,
    removeVolume: functions.removeFilesystem,
    ci: {
      "/ci/compute/run": ciOperation(run, bySpec),
      "/ci/compute/get": ciOperation(get, byId),
      "/ci/compute/remove": ciOperation(remove, byId),
      "/ci/compute/create-filesystem": createShare,
      "/ci/compute/create-volume": createShare,
      "/ci/compute/remove-filesystem": removeShare,
      "/ci/compute/remove-volume": removeShare,
    },
  }
}

/** A worker's report as its machine sends it, or null for anything else. */
const reportOf = (text: string): { worker: string; secret: string; exitCode: number | null; timedOut: boolean; outputBase64: string } | null => {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return null
  const { worker, secret, exitCode, timedOut, outputBase64 } = json as Record<string, unknown>
  if (typeof worker !== "string" || typeof secret !== "string" || typeof timedOut !== "boolean" || typeof outputBase64 !== "string") return null
  if (exitCode !== null && typeof exitCode !== "number") return null
  return { worker, secret, exitCode, timedOut, outputBase64 }
}
