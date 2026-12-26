import { actionGeneric, queryGeneric } from "convex/server"
import { v, type Infer } from "convex/values"
import { accountStatus, setupStepState, type AccountStatus, type SetupStepState } from "jive-abstract-connector"
import { Option } from "effect"
import { pipelineIdentitiesOf } from "../ci-gate/claims"
import { callerOfCall } from "./caller"
import type { InstalledConnector } from "./inventory"
import { passkeySetupOf, passkeySetupValidator } from "./passkey"
import { declaredSignInOf, signInReachOf } from "./reach"
import type { RepositoryAccounts } from "./repository-accounts"

/**
 * THE APP'S CONNECTORS FLOW on the organization's own server, for a person whose access token Jive's server signed: the
 * organization's connectors grouped by the provider each implements (`groups`, any member), and a sign-in to one of them
 * (`startSignIn`, then `pollSignIn`, owners only), each the shape Jive's server answered before the move
 * (`organizations:connectorGroups`, `connections:start` and `connections:poll` in jive-sh/server), with each connector's
 * mount added. A device-code sign-in runs here, inside the connector's component, so the credential first exists sealed
 * under this server's key. A sign-in that needs a redirect back (`oauth-pkce`) is refused here until Jive's common
 * redirect route exists.
 */

const input = v.object({ name: v.string(), input: v.union(v.object({ _tag: v.literal("FreeText") }), v.object({ _tag: v.literal("Choice"), options: v.array(v.string()) })) })
const connectDeclaration = v.object({
  inputs: v.array(input),
  steps: v.array(v.object({ kind: v.union(v.literal("device-code"), v.literal("oauth-pkce"), v.literal("done")) })),
})
const requestedResource = v.object({ provider: v.string(), resourceType: v.string() })
const offer = v.object({
  ...requestedResource.fields, label: v.string(), description: v.string(), permissions: v.array(v.string()),
})
type RequestedResource = Infer<typeof requestedResource>
const linkedConnector = v.object({
  connectionId: v.string(),
  accountName: v.union(v.string(), v.null()),
  /** The connection's resources, or null while nothing lists them: no connector's listing runs here yet, so the app shows them as unknown. */
  resources: v.union(v.array(v.object({ type: v.string(), id: v.string(), name: v.string(), url: v.optional(v.string()) })), v.null()),
  enabled: v.array(requestedResource),
  /** Whether the account works, as its connector says. Absent for a connector older than jive-abstract-connector 0.14.0, which says nothing. */
  status: v.optional(accountStatus),
  /** What a person does at the connector's own system after signing in, and whether it is done. */
  setup: v.optional(v.array(setupStepState)),
  passkeySetup: v.optional(passkeySetupValidator),
})
const groupedConnector = v.object({
  mount: v.string(),
  system: v.string(),
  name: v.string(),
  connectHosts: v.array(v.union(v.literal("app"), v.literal("extension"))),
  connect: v.union(connectDeclaration, v.null()),
  resourceTypes: v.array(v.string()),
  offers: v.array(offer),
  connections: v.array(linkedConnector),
  repositories: v.optional(v.array(v.object({ id: v.string(), name: v.string(), connectionId: v.union(v.string(), v.null()) }))),
})
export const connectorGroupsValidator = v.object({
  canConnect: v.boolean(),
  installBlocked: v.optional(v.string()),
  categories: v.array(v.object({ kind: v.string(), name: v.string(), connectors: v.array(groupedConnector) })),
})
type GroupedConnector = Infer<typeof groupedConnector>
type LinkedConnector = Infer<typeof linkedConnector>
/** One account as its connector lists it (`connection.forOrganization`). */
interface AttachedAccount {
  readonly connection: string
  readonly account: { readonly id: string; readonly name: string }
  readonly resources?: ReadonlyArray<RequestedResource>
  readonly status?: AccountStatus
  readonly setup?: ReadonlyArray<SetupStepState>
}
const linkedConnectorOf = (mount: string, { connection, account, resources, status, setup }: AttachedAccount): LinkedConnector => ({
  connectionId: `${mount}:${connection}`,
  accountName: account.name,
  resources: null,
  enabled: [...(resources ?? [])],
  ...(status === undefined ? {} : { status }),
  ...(setup === undefined || setup.length === 0 ? {} : {
    setup: [...setup],
    ...Option.match(passkeySetupOf(setup), { onNone: () => ({}), onSome: (passkeySetup) => ({ passkeySetup }) }),
  }),
})
type ConnectDeclaration = Infer<typeof connectDeclaration>

const deviceStep = v.object({
  kind: v.literal("device-code"), verificationUrl: v.string(), verificationUrlComplete: v.optional(v.string()),
  userCode: v.string(), expiresAt: v.number(), pollAfterMs: v.number(),
})
const oauthStep = v.object({ kind: v.literal("oauth-pkce"), authorizationUrl: v.string(), expiresAt: v.number(), pollAfterMs: v.number() })
export const signInResultValidator = v.union(
  v.object({ status: v.literal("waiting"), requestId: v.string(), step: v.union(deviceStep, oauthStep) }),
  v.object({ status: v.literal("completed"), step: v.object({ kind: v.literal("done"), connectionId: v.string() }) }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
)
type SignInResult = Infer<typeof signInResultValidator>

const refused = (reason: string): SignInResult => ({ status: "refused", reason })
const UNAVAILABLE = refused("This connector sign-in is unavailable.")
const EXPIRED = refused("This connector sign-in expired. Start it again.")
const NOT_AN_OWNER = refused("Only an owner of this organization may connect it.")
const AWAITS_REDIRECT = refused("This connector signs in through a redirect back to Jive, which organization servers don't take yet.")

/** What a connector component's device sign-in answers (`defineDeviceSignIn` in jive-abstract-connector). */
interface DeviceStart { status: "started"; requestId: string; verificationUrl: string; verificationUrlComplete?: string; userCode: string; expiresAt: number; pollAfterMs: number }
type DevicePoll =
  | { status: "connected"; account: string; connectionId?: string; previousNotEnded?: string }
  | { status: "pending"; pollAfterMs: number }
  | { status: "denied"; reason: string }
  | { status: "expired" }
  | { status: "refused"; reason: string }

const showDevice = (instructions: DeviceStart, pollAfterMs = instructions.pollAfterMs): SignInResult => ({
  status: "waiting",
  requestId: instructions.requestId,
  step: {
    kind: "device-code", verificationUrl: instructions.verificationUrl, userCode: instructions.userCode, expiresAt: instructions.expiresAt, pollAfterMs,
    ...(instructions.verificationUrlComplete === undefined ? {} : { verificationUrlComplete: instructions.verificationUrlComplete }),
  },
})

/** The connector's sign-in as the app draws it, with only the fields the wire contract names. */
const declarationOf = (connector: InstalledConnector): ConnectDeclaration | null => {
  const maybeSignIn = declaredSignInOf(connector)
  if (Option.isNone(maybeSignIn)) return null
  const connect = maybeSignIn.value
  return {
    inputs: connect.inputs.map(({ name, input: field }) => ({ name, input: field._tag === "Choice" ? { _tag: "Choice" as const, options: [...field.options] } : { _tag: "FreeText" as const } })),
    steps: connect.steps.map(({ kind }) => ({ kind })),
  }
}

/** Whether the person can sign in to the connector here: a device-code sign-in can; one needing a redirect back can't yet. */
const signsInHere = (declaration: ConnectDeclaration | null): declaration is ConnectDeclaration =>
  declaration !== null && declaration.steps[0]?.kind === "device-code"

const validInputs = (declaration: ConnectDeclaration, values: Readonly<Record<string, string>>): boolean =>
  Object.keys(values).length === declaration.inputs.length && declaration.inputs.every(({ name, input: field }) => {
    if (!Object.hasOwn(values, name)) return false
    const value = values[name]
    return typeof value === "string" && value.length <= 2048 && (field._tag === "FreeText" || field.options.includes(value))
  })

const kindName = (kind: string) => kind.charAt(0).toUpperCase() + kind.slice(1).replaceAll("-", " ")

export const signInFunctions = (input: {
  readonly organization: string
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  readonly repositoryAccounts?: RepositoryAccounts
  readonly installBlocked?: string
}) => {
  const { organization } = input
  const pipelineIdentities = pipelineIdentitiesOf(input.installed)
  const component = (mount: string) => input.components[mount] as {
    connection: { types: any; forOrganization: any; offers: any; request: any }
    deviceSignIn?: { start: any; poll: any; present: any }
  }

  /** The owner signing in, as the account their access token names; anyone else is refused. */
  const ownerOf = async (ctx: any): Promise<{ readonly account: string } | SignInResult> => {
    const who = await callerOfCall(ctx, { organization, pipelineIdentities })
    if (who.status !== "allowed") return refused(who.reason)
    if (who.caller.kind !== "person" || who.caller.role !== "owner") return NOT_AN_OWNER
    return { account: who.caller.account }
  }
  /** The connector the person named, if it signs in here by a device code. */
  const deviceConnector = (mount: string): { readonly connector: InstalledConnector; readonly declaration: ConnectDeclaration } | SignInResult => {
    const connector = input.installed.find((one) => one.mount === mount)
    if (connector === undefined || component(mount).deviceSignIn === undefined) return UNAVAILABLE
    const declaration = declarationOf(connector)
    if (declaration === null) return UNAVAILABLE
    if (!signsInHere(declaration)) return AWAITS_REDIRECT
    return { connector, declaration }
  }

  return {
    /** The organization's connectors, grouped by the provider each implements, with their connections; any member reads it. */
    groups: queryGeneric({
      args: {},
      returns: connectorGroupsValidator,
      handler: async (ctx) => {
        const who = await callerOfCall(ctx, { organization, pipelineIdentities })
        if (who.status !== "allowed" || who.caller.kind !== "person") throw new Error("Only a member of this organization may read its connectors.")
        const categories = new Map<string, { kind: string; name: string; connectors: Array<GroupedConnector> }>()
        for (const connector of input.installed) {
          const types: ReadonlyArray<{ readonly provider: string; readonly type: string }> = await ctx.runQuery(component(connector.mount).connection.types, {})
          const attached: ReadonlyArray<AttachedAccount> =
            await ctx.runQuery(component(connector.mount).connection.forOrganization, { organization })
          const offers = connector.requestedResources === true
            ? await ctx.runQuery(component(connector.mount).connection.offers, {}) as Array<Infer<typeof offer>>
            : []
          const repositories = await input.repositoryAccounts?.list(ctx, connector.mount)
          const declaration = declarationOf(connector)
          const connect = signsInHere(declaration) ? declaration : null
          for (const kind of new Set(types.map(({ provider }) => provider))) {
            const category = categories.get(kind) ?? { kind, name: kindName(kind), connectors: [] }
            categories.set(kind, category)
            category.connectors.push({
              ...(repositories === undefined ? {} : { repositories }),
              mount: connector.mount, system: connector.identity.system, name: connector.identity.name,
              connectHosts: connect === null ? [] : ["app"], connect,
              resourceTypes: [...new Set(types.filter(({ provider }) => provider === kind).map(({ type }) => type))].sort(),
              offers,
              connections: attached.map((account) => linkedConnectorOf(connector.mount, account)),
            })
          }
        }
        return { canConnect: who.caller.role === "owner", ...(input.installBlocked === undefined ? {} : { installBlocked: input.installBlocked }), categories: [...categories.values()] }
      },
    }),
    /** The connector's warning for a new credential before its sign-in starts. */
    request: queryGeneric({
      args: { mount: v.string(), requested: v.array(requestedResource) },
      returns: v.object({ warning: v.string() }),
      handler: async (ctx, { mount, requested }) => {
        const who = await callerOfCall(ctx, { organization, pipelineIdentities })
        if (who.status !== "allowed" || who.caller.kind !== "person") throw new Error("Only a member of this organization may read its connectors.")
        const connector = input.installed.find((one) => one.mount === mount)
        if (connector?.requestedResources !== true) throw new Error("This connector does not offer resource selection.")
        const answer: { status: "ready"; warning: string } | { status: "refused"; reason: string } =
          await ctx.runQuery(component(mount).connection.request, { requested })
        if (answer.status === "refused") throw new Error(answer.reason)
        return { warning: answer.warning }
      },
    }),
    /** Starts an owner's sign-in to one connector: the device code to approve on the system's own page. */
    startSignIn: actionGeneric({
      args: { mount: v.string(), inputs: v.record(v.string(), v.string()), requested: v.optional(v.array(requestedResource)) },
      returns: signInResultValidator,
      handler: async (ctx, args): Promise<SignInResult> => {
        const owner = await ownerOf(ctx)
        if ("status" in owner) return owner
        const found = deviceConnector(args.mount)
        if ("status" in found) return found
        if (!validInputs(found.declaration, args.inputs)) return refused("Enter the requested connector inputs.")
        const requested = args.requested ?? []
        if (found.connector.requestedResources === true && requested.length === 0) return refused("Select at least one resource to enable.")
        if (found.connector.requestedResources !== true && requested.length > 0) return refused("This connector does not offer resource selection.")
        const reach = signInReachOf(found.connector)
        if (reach.status === "refused") return refused(reach.reason)
        await input.repositoryAccounts?.reconcileSignIn(ctx, args.mount, true)
        const started = await ctx.runAction(component(args.mount).deviceSignIn!.start, {
          owner: owner.account, organization, ...(Object.keys(args.inputs).length === 0 ? {} : { inputs: args.inputs }),
          ...(found.connector.requestedResources === true ? { requested } : {}),
        }) as DeviceStart | { status: "refused"; reason: string }
        return started.status === "refused" ? refused(started.reason) : showDevice(started)
      },
    }),
    /** Where an owner's sign-in is: still waiting on the device code, connected, or ended. */
    pollSignIn: actionGeneric({
      args: { mount: v.string(), requestId: v.string() },
      returns: signInResultValidator,
      handler: async (ctx, args): Promise<SignInResult> => {
        const owner = await ownerOf(ctx)
        if ("status" in owner) return owner
        const found = deviceConnector(args.mount)
        if ("status" in found) return found
        const reach = signInReachOf(found.connector)
        if (reach.status === "refused") return refused(reach.reason)
        const signIn = component(args.mount).deviceSignIn!
        const result = await ctx.runAction(signIn.poll, { owner: owner.account, requestId: args.requestId, organization, uses: [{ organization, reach: reach.reach }] }) as DevicePoll
        switch (result.status) {
          case "pending": {
            const instructions = await ctx.runQuery(signIn.present, { owner: owner.account, organization, requestId: args.requestId }) as DeviceStart | null
            return instructions?.status === "started" && instructions.requestId === args.requestId ? showDevice(instructions, result.pollAfterMs) : EXPIRED
          }
          case "connected":
            if (result.connectionId === undefined) return UNAVAILABLE
            await input.repositoryAccounts?.reconcileSignIn(ctx, args.mount, false)
            return { status: "completed", step: { kind: "done", connectionId: `${args.mount}:${result.connectionId}` } }
          case "expired": return EXPIRED
          case "denied": return refused(result.reason)
          case "refused": return refused(result.reason)
        }
      },
    }),
  }
}
