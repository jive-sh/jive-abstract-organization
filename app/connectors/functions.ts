import type { RepositoryAccounts } from "./repository-accounts"
import type { GenericActionCtx, GenericDataModel } from "convex/server"
import { actionGeneric, internalActionGeneric, internalQueryGeneric, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { ciArguments, ciOperation, objectOf } from "../ci-gate/http"
import { seal } from "jive-abstract-connector"
import { COMPUTE_PROVIDER, workerReportPath } from "../compute/worker-report"
import { callerArgument, callerOfCall } from "./caller"
import { connectionValidator, ConnectorInventory, type ConnectionAddress, type InstalledConnector } from "./inventory"
import { CI_NPM_PROVISION_PATH, npmProvision } from "./npm-provision"
import { signInFunctions } from "./sign-in"

const refused = (reason: string) => ({ status: "refused" as const, reason })

/**
 * The modules of a connector component a caller never reaches through `call`: the connection's own functions
 * (connecting, granting, disconnecting, opening) and the sign-in's. Every other public function of a connector is a
 * resource type's, which takes the `caller` this server names and checks that caller's grant before it opens anything.
 */
const CONNECTION_MODULES = ["connection", "deviceSignIn"]

const NAME = /^[A-Za-z][A-Za-z0-9]{0,60}$/

/** The arguments a connector's function is given by this server, never by the caller. */
const SERVER_ARGUMENTS = ["connection", "caller"]


/**
 * The Convex functions over the organization's connectors, given its list (`installed.ts`, the one `installConnectors`
 * mounts) and the app's `components`. `organization` is the name the connectors keep this organization's connections
 * under: every function names it and no other, so a connection stored for another organization is reached by none.
 */
export const connectorFunctions = (input: {
  readonly organization: string
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  /**
   * For each connector the deploy connects from a pipeline variable (`jive.organization.connect` in `package.json`),
   * how that variable's value becomes the connector's sign-in (`npmBlob` for npm's token). Connector-specific, so the
   * organization's app gives it from the connector's own package.
   */
  readonly repositoryAccounts?: RepositoryAccounts
  readonly npmProvisionOnUnprotectedRef?: boolean
  readonly installBlocked?: string
  readonly signInDiagnosticMounts?: readonly string[]
  readonly signInOf?: Readonly<Record<string, (value: string) => string>>
}) => {
  const { organization } = input
  const inventory = new ConnectorInventory(input)
  const connectorNamed = (mount: string): InstalledConnector => {
    const connector = input.installed.find((one) => one.mount === mount)
    if (connector === undefined) throw new Error(`${mount} is no connector this organization installs`)
    return connector
  }
  const connectionModule = (mount: string) => (input.components[connectorNamed(mount).mount] as { connection: { connect: any; allow: any; disconnect: any } }).connection

  /** The connection a caller named, if it is one of this organization's. */
  const ownConnection = async (ctx: any, connection: string): Promise<ConnectionAddress | null> =>
    (await inventory.connection(ctx, connection)) === null ? null : inventory.addressOf(connection)

  const call = async (ctx: GenericActionCtx<GenericDataModel>, args: { connection: string; module: string; function: string; args?: unknown }): Promise<unknown> => {
    const who = await callerOfCall(ctx, organization)
    if (who.status !== "allowed") return refused(who.reason)
    if (!NAME.test(args.module) || !NAME.test(args.function) || CONNECTION_MODULES.includes(args.module)) {
      return refused(`${args.module}.${args.function} is not a resource function a caller may call`)
    }
    if (args.module === "sites" && (args.function === "publish" || args.function === "publication")) {
      return refused(`Use /ci/pages/${args.function} for repository-bound Pages operations.`)
    }
    const own = args.args ?? {}
    if (typeof own !== "object" || own === null || Array.isArray(own) || SERVER_ARGUMENTS.some((name) => name in own)) {
      return refused("a call's arguments are an object, and never name the connection or the caller: this server does")
    }
    const address = await ownConnection(ctx, args.connection)
    if (address === null) return refused("that is no connection of this organization's")
    if (address.connector.identity.system === "npm" && args.module === "packages" &&
      (args.function === "create" || args.function === "update" && Object.hasOwn(objectOf(objectOf(own)?.["changes"]) ?? {}, "publishers"))) {
      return refused(`Use ${CI_NPM_PROVISION_PATH} for repository-bound npm publishers.`)
    }
    const component = input.components[address.connector.mount] as Record<string, Record<string, any>>
    const reference = component[args.module]?.[args.function]
    if (reference === undefined) return refused(`${args.module}.${args.function} is not a resource function a caller may call`)
    return await ctx.runAction(reference, { ...own, connection: address.componentConnection, caller: callerArgument(who.caller, organization) })
  }

  const issue = async (ctx: GenericActionCtx<GenericDataModel>, args: { connection: string; grant: { resourceType: string; instance: string; permission: string }; idToken?: string }): Promise<unknown> => {
    const who = await callerOfCall(ctx, organization)
    if (who.status !== "allowed") return refused(who.reason)
    if (who.caller.kind !== "job") return refused("a credential is made for a job of the CI gate, never a person")
    const address = await ownConnection(ctx, args.connection)
    if (address === null) return refused("that is no connection of this organization's")
    const { job } = who.caller
    const connection = (input.components[address.connector.mount] as { connection: { issue: any } }).connection
    return await ctx.runAction(connection.issue, {
      connection: address.componentConnection,
      caller: callerArgument(who.caller, organization),
      grant: args.grant,
      job: { repository: job.repository, environment: job.environment, step: "deploy", idToken: args.idToken ?? null },
    })
  }

  const functions = {
    ...signInFunctions({ organization, installed: input.installed, components: input.components, repositoryAccounts: input.repositoryAccounts, installBlocked: input.installBlocked }),
    /**
     * Every connection of the organization's installed connectors, with the provider and type pairs its connector
     * provides: what a workflow's resource may be bound to. Internal: the deploy and the organization's own functions
     * read it; it names accounts, never a credential.
     */
    connections: internalQueryGeneric({
      args: {},
      returns: v.array(connectionValidator),
      handler: async (ctx) => [...(await inventory.connections(ctx))],
    }),
    signInDiagnostics: internalQueryGeneric({
      args: {},
      handler: async (ctx) => await Promise.all((input.signInDiagnosticMounts ?? []).map(async (mount) => {
        const component = input.components[mount] as { deviceSignIn: { diagnostics: any } }
        const rows = await ctx.runQuery(component.deviceSignIn.diagnostics, { organization })
        return { mount, rows }
      })),
    }),
    disconnect: actionGeneric({
      args: { connectionId: v.string() },
      handler: async (ctx, { connectionId }) => {
        const who = await callerOfCall(ctx, organization)
        if (who.status !== "allowed") return refused(who.reason)
        if (who.caller.kind !== "person" || who.caller.role !== "owner") return refused("Only an owner can disconnect an account.")
        const address = await ownConnection(ctx, connectionId)
        if (address === null) return refused("That account is not connected.")
        const result = await ctx.runAction(connectionModule(address.connector.mount).disconnect, {
          connection: address.componentConnection, organization,
        }) as { status: string }
        return result.status === "disconnected" ? { status: "disconnected" as const } : refused("Could not disconnect that account.")
      },
    }),
    /**
     * The variables the organization's connectors need from this server's own address, which its deploy sets after each
     * push: a compute connector's `WORKER_REPORT_URL`, this server's worker report route. One compute connector at most,
     * since the variable is one.
     */
    serverEnvironment: internalQueryGeneric({
      args: {},
      returns: v.array(v.object({ name: v.string(), value: v.string() })),
      handler: async (ctx) => {
        const compute = await inventory.providing(ctx, COMPUTE_PROVIDER)
        if (compute.length > 1) throw new Error(`the organization installs ${compute.length} compute connectors; WORKER_REPORT_URL names one route`)
        const site = process.env["CONVEX_SITE_URL"]
        if (compute.length === 0 || site === undefined || site === "") return []
        return [{ name: "WORKER_REPORT_URL", value: `${site.replace(/\/+$/, "")}${workerReportPath(compute[0]!.identity.system)}` }]
      },
    }),
    /**
     * An owner's grants on one of the organization's connections: makes `grants` the only ones `holder` has on it. A job's
     * repository is named by its GitHub repository id (`{ repository: "42" }` becomes `repository:42`), and the owner
     * may grant their own account (`{ account: "self" }`). The connector checks each grant's type, permission and id.
     */
    allow: actionGeneric({
      args: {
        connection: v.string(),
        holder: v.union(v.object({ repository: v.string() }), v.object({ account: v.literal("self") })),
        grants: v.array(v.object({ resourceType: v.string(), instance: v.string(), permission: v.string(), immutableId: v.optional(v.string()) })),
      },
      handler: async (ctx, args): Promise<unknown> => {
        const who = await callerOfCall(ctx, organization)
        if (who.status !== "allowed") return refused(who.reason)
        if (who.caller.kind !== "person" || who.caller.role !== "owner") return refused("Only an owner of this organization may grant.")
        if ("repository" in args.holder && !/^[0-9]{1,20}$/.test(args.holder.repository)) return refused("A repository is named by its GitHub repository id.")
        const address = await ownConnection(ctx, args.connection)
        if (address === null) return refused("that is no connection of this organization's")
        const holder = "repository" in args.holder ? `repository:${args.holder.repository}` : who.caller.holder
        await ctx.runMutation(connectionModule(address.connector.mount).allow, { connection: address.componentConnection, organization, holder, grants: args.grants })
        return { status: "allowed" as const, holder }
      },
    }),
    /**
     * Connects one of the organization's connectors from a pipeline variable's value, as its `signInOf` makes the
     * sign-in. Internal: the organization's deploy calls it with its admin key over HTTP, so the value is never on a
     * command line or in a log; it answers the connection, never the value.
     */
    connectFromVariable: internalActionGeneric({
      args: { mount: v.string(), reach: v.array(v.string()), value: v.string() },
      handler: async (ctx, args): Promise<unknown> => {
        const signInOf = input.signInOf?.[args.mount]
        if (signInOf === undefined) return refused(`${args.mount} is connected from no pipeline variable`)
        const connected = await ctx.runAction(connectionModule(args.mount).connect, { organization, reach: args.reach, blob: signInOf(args.value) }) as { status: string; connection?: string; reason?: string; previousNotEnded?: string }
        if (connected.status === "connected") await input.repositoryAccounts?.reconcileSignIn(ctx, args.mount, false)
        return connected.status === "connected"
          ? { status: "connected" as const, connection: `${args.mount}:${connected.connection}`, ...(connected.previousNotEnded === undefined ? {} : { previousNotEnded: connected.previousNotEnded }) }
          : refused(connected.reason ?? "the connector refused the sign-in")
      },
    }),
    /**
     * Seals a credential moved from elsewhere (another server's connection, opened there) under this server's
     * `CONNECTION_KEY`, bound to this organization and the connector's system as the connector binds what it seals, so
     * the connector opens it. The plaintext is used here, in-process, and never logged or returned; the sealed value
     * goes to the connector's own `connection:store`, which only the deployment's admin can run
     * (`convex run --component <mount> connection:store`), since a component's internal functions are no app's to call.
     * It binds to the organization, as a connection kept per organization is (npm's, DigitalOcean's, Cloudflare's); a
     * shared GitHub sign-in is kept for its owner's account and is made by signing in, never imported.
     */
    sealForImport: internalActionGeneric({
      args: { mount: v.string(), credential: v.string() },
      returns: v.union(v.object({ status: v.literal("sealed"), sealed: v.string(), keyVersion: v.number(), organization: v.string(), system: v.string() }), v.object({ status: v.literal("refused"), reason: v.string() })),
      handler: async (_ctx, args) => {
        const connector = input.installed.find((one) => one.mount === args.mount)
        if (connector === undefined) return refused(`${args.mount} is no connector this organization installs`)
        // The connector's own binding (`bindingOf` in jive-abstract-connector): its organization and system, as JSON.
        const sealed = await seal(process.env["CONNECTION_KEY"], args.credential, JSON.stringify([organization, connector.identity.system]))
        if (typeof sealed === "string") return refused(`this server's CONNECTION_KEY can't seal (${sealed})`)
        return { status: "sealed" as const, sealed: sealed.sealed, keyVersion: sealed.keyVersion, organization, system: connector.identity.system }
      },
    }),
    /**
     * Who this server takes the caller for: a job the CI gate let in, as the holder its grants name, or why it refused.
     * The organization's deploy calls it with its own job's token after each push, so a gate that refuses the
     * organization's own deploy job fails the deploy. It says nothing a caller doesn't already hold.
     */
    caller: queryGeneric({
      args: {},
      handler: async (ctx) => {
        const who = await callerOfCall(ctx, organization)
        if (who.status !== "allowed") return refused(who.reason)
        return { status: "allowed" as const, kind: who.caller.kind, holder: who.caller.holder }
      },
    }),
    /**
     * Calls one function of one of the organization's connections for a job the CI gate let in or a person Jive signed a
     * token for: a resource type's function (`repositories.get`, `workers.create`), never the connection's own. The
     * connector is given the connection and the caller, as this server read them, and checks the caller's grant on what
     * the call touches before it opens the credential; the credential itself never leaves the connector.
     */
    call: actionGeneric({
      args: { connection: v.string(), module: v.string(), function: v.string(), args: v.optional(v.any()) },
      handler: call,
    }),
    /**
     * A credential for a job the CI gate let in, made by the connection's connector for one grant the job's repository
     * holds (`npm` makes a publish token for one package). `idToken` is the job's own ID token for the audience the
     * system asks for, where it needs one. A person's token is refused: a credential is made for a job.
     */
    issue: actionGeneric({
      args: {
        connection: v.string(),
        grant: v.object({ resourceType: v.string(), instance: v.string(), permission: v.string() }),
        idToken: v.optional(v.string()),
      },
      handler: issue,
    }),
  }

  return {
    ...functions,
    ci: {
      [CI_NPM_PROVISION_PATH]: npmProvision(input),
      "/ci/connectors/call": ciOperation(call, {
        connection: ciArguments.string, module: ciArguments.string, function: ciArguments.string, args: ciArguments.optional,
      }),
      "/ci/connectors/issue": ciOperation(issue, {
        connection: ciArguments.string, idToken: ciArguments.optionalString,
        grant: (value) => {
          const grant = objectOf(value)
          return grant !== null && Object.keys(grant).length === 3 &&
            [grant.resourceType, grant.instance, grant.permission].every(ciArguments.string)
        },
      }),
    },
  }
}
