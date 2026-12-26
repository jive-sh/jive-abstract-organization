import type { RepositoryAccounts } from "./repository-accounts"
import type { GenericActionCtx, GenericDataModel } from "convex/server"
import { actionGeneric, internalActionGeneric, internalQueryGeneric, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { ciArguments, ciOperation, ciPipelineOperation, objectOf } from "../ci-gate/http"
import { Option } from "effect"
import { sealCredential } from "jive-abstract-connector"
import { COMPUTE_PROVIDER, workerReportPath } from "../compute/worker-report"
import { callerArgument, callerOfCall } from "./caller"
import { cliFunctions, type InstallConnectorOutcome } from "./cli"
import { connectionMoveFunctions } from "./connection-moves"
import { connectionValidator, ConnectorInventory, type ConnectionAddress, type InstalledConnector } from "./inventory"
import { pipelineIdentitiesOf } from "../ci-gate/claims"
import { CI_NPM_PROVISION_PATH, npmProvision } from "./npm-provision"
import { passkeyConnectorFunctions } from "./passkey"
import { resourceFunctionOf } from "./resource-function"
import { DEFAULT_CONNECTORS_MODULE } from "./cli-tables"
import { DEFAULT_KEYS_MODULE } from "../keys/index"
import { deploySetupFunctions } from "./setup"
import { signInFunctions } from "./sign-in"

const refused = (reason: string) => ({ status: "refused" as const, reason })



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
  readonly keysModule?: string
  /** The Convex module exporting these functions (`"connectors"` by default), used for references to its internal functions. */
  readonly module?: string
  /** The Convex module exporting `dependencyFunctions` (`"dependencies"` by default), used when `connect` auto-installs a missing connector. */
  readonly dependenciesModule?: string
  /** Optional override for auto-installing a missing connector package during `connect`. */
  readonly installConnector?: (
    ctx: GenericActionCtx<GenericDataModel>,
    args: { readonly package: string },
  ) => Promise<InstallConnectorOutcome>
}) => {
  const { organization } = input
  const pipelineIdentities = pipelineIdentitiesOf(input.installed)
  const inventory = new ConnectorInventory(input)
  const cli = cliFunctions({
    organization,
    installed: input.installed,
    components: input.components,
    ...(input.module === undefined ? {} : { module: input.module }),
    ...(input.dependenciesModule === undefined ? {} : { dependenciesModule: input.dependenciesModule }),
    ...(input.repositoryAccounts === undefined ? {} : { repositoryAccounts: input.repositoryAccounts }),
    ...(input.installConnector === undefined ? {} : { installConnector: input.installConnector }),
  })
  const connectorNamed = (mount: string): InstalledConnector => {
    const connector = input.installed.find((one) => one.mount === mount)
    if (connector === undefined) throw new Error(`${mount} is no connector this organization installs`)
    return connector
  }
  const connectionModule = (mount: string) => (input.components[connectorNamed(mount).mount] as { connection: { connect: any; allow: any; disconnect: any } }).connection

  /** The connection a caller named, if it is one of this organization's. */
  const findOwnConnection = async (ctx: any, connection: string): Promise<Option.Option<ConnectionAddress>> =>
    Option.flatMap(await inventory.findConnection(ctx, connection), () => inventory.findAddress(connection))

  const call = async (ctx: GenericActionCtx<GenericDataModel>, args: { connection: string; module: string; function: string; args?: unknown }): Promise<unknown> => {
    const who = await callerOfCall(ctx, { organization, pipelineIdentities })
    if (who.status !== "allowed") return refused(who.reason)
    const target = await resourceFunctionOf({ findAddress: () => findOwnConnection(ctx, args.connection), components: input.components, module: args.module, function: args.function, args: args.args })
    if (target.status === "refused") return target
    return await ctx.runAction(target.reference, { ...target.args, connection: target.address.componentConnection, caller: callerArgument(who.caller, organization) })
  }

  const issue = async (ctx: GenericActionCtx<GenericDataModel>, args: { connection: string; grant: { resourceType: string; instance: string; permission: string }; idToken?: string }): Promise<unknown> => {
    const who = await callerOfCall(ctx, { organization, pipelineIdentities })
    if (who.status !== "allowed") return refused(who.reason)
    if (who.caller.kind !== "job") return refused("a credential is made for a job of the CI gate, never a person")
    const maybeAddress = await findOwnConnection(ctx, args.connection)
    if (Option.isNone(maybeAddress)) return refused("that is no connection of this organization's")
    const address = maybeAddress.value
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
    ...signInFunctions({
      organization,
      installed: input.installed,
      components: input.components,
      maybeRepositoryAccounts: Option.fromUndefinedOr(input.repositoryAccounts),
      maybeInstallBlocked: Option.fromUndefinedOr(input.installBlocked),
    }),
    ...connectionMoveFunctions({
      installed: input.installed,
      components: input.components,
      maybeRepositoryAccounts: Option.fromUndefinedOr(input.repositoryAccounts),
    }),
    ...passkeyConnectorFunctions({
      organization,
      installed: input.installed,
      components: input.components,
      keysModule: input.keysModule ?? DEFAULT_KEYS_MODULE,
      module: input.module ?? DEFAULT_CONNECTORS_MODULE,
    }),
    ...deploySetupFunctions({
      organization,
      installed: input.installed,
      components: input.components,
      module: input.module ?? DEFAULT_CONNECTORS_MODULE,
    }),
    ...cli.functions,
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
      args: {
        connectionId: v.optional(v.string()),
        connection: v.optional(v.string()),
        forgetUnreadable: v.optional(v.boolean()),
      },
      handler: async (ctx, args) => {
        const who = await callerOfCall(ctx, { organization, pipelineIdentities })
        if (who.status !== "allowed") return refused(who.reason)
        if (who.caller.kind !== "person" || who.caller.role !== "owner") return refused("Only an owner can disconnect an account.")
        const targetSpecifier = args.connection ?? args.connectionId
        if (targetSpecifier === undefined || targetSpecifier.trim() === "") return refused("That account is not connected.")
        const resolved = await cli.resolveDisconnectTarget(ctx, targetSpecifier)
        const maybeAddress = resolved ? Option.some(resolved.address) : await findOwnConnection(ctx, targetSpecifier)
        if (Option.isNone(maybeAddress)) return refused("That account is not connected.")
        const address = maybeAddress.value
        const canonicalId = resolved?.connectionId ?? `${address.connector.mount}:${address.componentConnection}`
        const result = await ctx.runAction(connectionModule(address.connector.mount).disconnect, {
          connection: address.componentConnection,
          organization,
          ...(args.forgetUnreadable === true ? { forgetUnreadable: true } : {}),
        }) as { status: string }
        if (result.status !== "disconnected") return refused("Could not disconnect that account.")
        await cli.forgetConnectionMetadata(ctx, canonicalId)
        return {
          status: "disconnected" as const,
          connectionId: canonicalId,
          ...(resolved === null ? {} : { ref: resolved.ref }),
        }
      },
    }),
    /**
     * The variables the organization's connectors need from this server's own address, which its deploy sets after each
     * push: a compute connector's `WORKER_REPORT_URL`, this server's worker report route. A migration leaves that
     * route on the source mount until its existing workers have finished and the mount is retired. It is an action so
     * each connector's `types` query runs under its own one-second limit: on a server that has just started, every
     * connector's component is loaded from source on its first call, and inside one query those loads share one second.
     */
    serverEnvironment: internalActionGeneric({
      args: {},
      returns: v.array(v.object({ name: v.string(), value: v.string() })),
      handler: async (ctx) => {
        const installedCompute = await inventory.providing(ctx, COMPUTE_PROVIDER)
        const compute = installedCompute.filter((connector) => !connector.movesFrom.some(
          ({ mount }) => installedCompute.some((source) => source.mount === mount),
        ))
        if (compute.length > 1) throw new Error(`the organization installs ${compute.length} compute connectors; WORKER_REPORT_URL names one route`)
        const site = process.env["CONVEX_SITE_URL"]
        if (compute.length === 0 || site === undefined || site === "") return []
        return [{ name: "WORKER_REPORT_URL", value: `${site.replace(/\/+$/, "")}${workerReportPath(compute[0]!.identity.system)}` }]
      },
    }),
    /**
     * An owner's grants on one of the organization's connections: makes `grants` the only ones `holder` has on it. A
     * deploy job's repository is named by its GitHub repository id (`{ repository: "42" }` becomes `repository:42`), a
     * non-deploy shared-pipeline CI job by `{ ciRepository: "42" }` (`ci-job:42`), and the owner may grant their own
     * account (`{ account: "self" }`). The connector checks each grant's type, permission and id.
     */
    allow: actionGeneric({
      args: {
        connection: v.string(),
        holder: v.union(v.object({ repository: v.string() }), v.object({ ciRepository: v.string() }), v.object({ account: v.literal("self") })),
        grants: v.array(v.object({ resourceType: v.string(), instance: v.string(), permission: v.string(), immutableId: v.optional(v.string()) })),
      },
      handler: async (ctx, args): Promise<unknown> => {
        const who = await callerOfCall(ctx, { organization, pipelineIdentities })
        if (who.status !== "allowed") return refused(who.reason)
        if (who.caller.kind !== "person" || who.caller.role !== "owner") return refused("Only an owner of this organization may grant.")
        if ("repository" in args.holder && !/^[0-9]{1,20}$/.test(args.holder.repository)) return refused("A repository is named by its GitHub repository id.")
        if ("ciRepository" in args.holder && !/^[0-9]{1,20}$/.test(args.holder.ciRepository)) return refused("A repository is named by its GitHub repository id.")
        const maybeDirect = await findOwnConnection(ctx, args.connection)
        const maybeAddress = Option.isSome(maybeDirect) ? maybeDirect : Option.fromNullishOr((await cli.resolveDisconnectTarget(ctx, args.connection))?.address)
        if (Option.isNone(maybeAddress)) return refused("that is no connection of this organization's")
        const address = maybeAddress.value
        const holder = "repository" in args.holder
          ? `repository:${args.holder.repository}`
          : "ciRepository" in args.holder
            ? `ci-job:${args.holder.ciRepository}`
            : who.caller.holder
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
        const sealed = await sealCredential(Option.fromUndefinedOr(process.env["CONNECTION_KEY"]), args.credential, JSON.stringify([organization, connector.identity.system]))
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
        const who = await callerOfCall(ctx, { organization, pipelineIdentities })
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
            [grant["resourceType"], grant["instance"], grant["permission"]].every(ciArguments.string)
        },
      }),
      [cli.ciPaths.discover]: ciPipelineOperation((ctx) => cli.discoverAction(ctx), {}),
      [cli.ciPaths.on]: ciPipelineOperation(
        (ctx, args: { provider: string; resource: string; action: string; connector?: string | undefined; args?: unknown }) =>
          cli.dispatchOn(ctx, {
            provider: args.provider,
            resource: args.resource,
            action: args.action,
            ...(args.connector === undefined ? {} : { connector: args.connector }),
            ...(args.args === undefined ? {} : { args: args.args }),
          }),
        {
          provider: ciArguments.string,
          resource: ciArguments.string,
          action: ciArguments.string,
          connector: ciArguments.optionalString,
          args: ciArguments.optional,
        },
      ),
    },
  }
}
