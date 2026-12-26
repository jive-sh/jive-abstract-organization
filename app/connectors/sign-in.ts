import {
  actionGeneric, queryGeneric,
  type ActionBuilder, type Auth, type GenericDataModel, type GenericQueryCtx, type QueryBuilder,
} from "convex/server"
import { v, type Infer } from "convex/values"
import { accountStatus, setupStepState } from "jive-abstract-connector"
import { Array, Option, Record, Result, Schema } from "effect"
import { pipelineIdentitiesOf } from "../ci-gate/claims"
import { callerOfCall } from "./caller"
import { componentFunction, findComponentFunction } from "./component-function"
import type { InstalledConnector } from "./inventory"
import { passkeySetupOf, passkeySetupValidator, SetupStep } from "./passkey"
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

const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric
const query: QueryBuilder<GenericDataModel, "public"> = queryGeneric

const input = v.object({ name: v.string(), input: v.union(v.object({ _tag: v.literal("FreeText") }), v.object({ _tag: v.literal("Choice"), options: v.array(v.string()) })) })
const connectDeclaration = v.object({
  inputs: v.array(input),
  steps: v.array(v.object({ kind: v.union(v.literal("device-code"), v.literal("oauth-pkce"), v.literal("done")) })),
})
const requestedResource = v.object({ provider: v.string(), resourceType: v.string() })
const offer = v.object({
  ...requestedResource.fields, label: v.string(), description: v.string(), permissions: v.array(v.string()),
})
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
type Category = Infer<typeof connectorGroupsValidator>["categories"][number]
type LinkedConnector = Infer<typeof linkedConnector>
const ResourceType = Schema.Struct({ provider: Schema.String, resourceType: Schema.String })
/** What a connector's `connection.types` answers. */
const ProvidedTypes = Schema.Array(Schema.Struct({ provider: Schema.String, type: Schema.String }))
/** What a connector's `connection.offers` answers: each resource type a person can enable. */
const Offers = Schema.mutable(Schema.Array(Schema.Struct({
  ...ResourceType.fields, label: Schema.String, description: Schema.String, permissions: Schema.mutable(Schema.Array(Schema.String)),
})))
/** One account as its connector lists it (`connection.forOrganization`). One older than jive-abstract-connector 0.14.0 says no status and no setup. */
const AttachedAccount = Schema.Struct({
  connection: Schema.String,
  account: Schema.Struct({ name: Schema.String }),
  resources: Schema.OptionFromOptionalKey(Schema.Array(ResourceType)),
  status: Schema.OptionFromOptionalKey(Schema.Union([
    Schema.Struct({ _tag: Schema.Literal("Connected") }),
    Schema.Struct({ _tag: Schema.Literal("SetupIncomplete"), missing: Schema.mutable(Schema.Array(Schema.String)) }),
    Schema.Struct({ _tag: Schema.Literal("SignInExpired") }),
  ])),
  setup: Schema.OptionFromOptionalKey(Schema.Array(SetupStep)),
})
const RequestAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal("ready"), warning: Schema.String }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
])
const encodeSetup = Schema.encodeSync(Schema.mutable(Schema.Array(SetupStep)))
/** The app shows null as unknown. */
const encodeUnknownResources = Schema.encodeSync(Schema.Struct({ resources: Schema.OptionFromNullOr(Schema.Never) }))

const linkedConnectorOf = (mount: string, { connection, account, resources, status, setup }: typeof AttachedAccount.Type): LinkedConnector => {
  const maybeSetup = Option.filter(setup, Array.isReadonlyArrayNonEmpty)
  return {
    connectionId: `${mount}:${connection}`,
    accountName: account.name,
    ...encodeUnknownResources({ resources: Option.none() }),
    enabled: [...Option.getOrElse(resources, () => [])],
    ...Record.getSomes({ status }),
    ...Record.getSomes({ setup: Option.map(maybeSetup, (steps) => encodeSetup([...steps])) }),
    ...Record.getSomes({ passkeySetup: Option.flatMap(maybeSetup, passkeySetupOf) }),
  }
}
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
type SignInRefused = Extract<SignInResult, { readonly status: "refused" }>

const refused = (reason: string): SignInRefused => ({ status: "refused", reason })
const UNAVAILABLE = refused("This connector sign-in is unavailable.")
const EXPIRED = refused("This connector sign-in expired. Start it again.")
const NOT_AN_OWNER = refused("Only an owner of this organization may connect it.")
const AWAITS_REDIRECT = refused("This connector signs in through a redirect back to Jive, which organization servers don't take yet.")

const Refused = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String })
/** What a connector component's device sign-in shows (`defineDeviceSignIn` in jive-abstract-connector). */
const DeviceStarted = Schema.Struct({
  status: Schema.Literal("started"),
  requestId: Schema.String,
  verificationUrl: Schema.String,
  verificationUrlComplete: Schema.OptionFromOptionalKey(Schema.String),
  userCode: Schema.String,
  expiresAt: Schema.Number,
  pollAfterMs: Schema.Number,
})
const DeviceStart = Schema.Union([DeviceStarted, Refused])
const DevicePoll = Schema.Union([
  Schema.Struct({ status: Schema.Literal("connected"), connectionId: Schema.OptionFromOptionalKey(Schema.String) }),
  Schema.Struct({ status: Schema.Literal("pending"), pollAfterMs: Schema.Number }),
  Schema.Struct({ status: Schema.Literal("denied"), reason: Schema.String }),
  Schema.Struct({ status: Schema.Literal("expired") }),
  Refused,
])

const showDevice = (
  { requestId, verificationUrl, verificationUrlComplete, userCode, expiresAt }: typeof DeviceStarted.Type,
  pollAfterMs: number,
): SignInResult => ({
  status: "waiting",
  requestId,
  step: { kind: "device-code", verificationUrl, userCode, expiresAt, pollAfterMs, ...Record.getSomes({ verificationUrlComplete }) },
})

/** The connector's sign-in as the app draws it, with only the fields the wire contract names. */
const declarationOf = (connector: InstalledConnector): Option.Option<ConnectDeclaration> =>
  Option.map(declaredSignInOf(connector), ({ inputs, steps }) => ({
    inputs: inputs.map(({ name, input: field }) => ({ name, input: field._tag === "Choice" ? { _tag: "Choice" as const, options: [...field.options] } : { _tag: "FreeText" as const } })),
    steps: steps.map(({ kind }) => ({ kind })),
  }))

/** Whether the person can sign in to the connector here: a device-code sign-in can; one needing a redirect back can't yet. */
const signsInHere = ({ steps }: ConnectDeclaration): boolean => Option.exists(Array.head(steps), ({ kind }) => kind === "device-code")

const validInputs = (declaration: ConnectDeclaration, values: Readonly<Record<string, string>>): boolean =>
  Object.keys(values).length === declaration.inputs.length && declaration.inputs.every(({ name, input: field }) =>
    Option.exists(Record.get(values, name), (value) => value.length <= 2048 && (field._tag === "FreeText" || field.options.includes(value))))

const kindName = (kind: string) => kind.charAt(0).toUpperCase() + kind.slice(1).replaceAll("-", " ")

interface DeviceConnector {
  readonly connector: InstalledConnector
  readonly declaration: ConnectDeclaration
}

export const signInFunctions = (input: {
  readonly organization: string
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>
  /** Why this organization takes no new connector, for the app to show. */
  readonly maybeInstallBlocked: Option.Option<string>
}) => {
  const { organization, components, maybeRepositoryAccounts } = input
  const pipelineIdentities = pipelineIdentitiesOf(input.installed)
  const connection = (mount: string, name: "types" | "forOrganization" | "offers" | "request") =>
    componentFunction<"query">(components, { mount, module: "connection", name })
  const findInstalled = (mount: string) => Array.findFirst(input.installed, (one) => one.mount === mount)

  /** The account of the owner signing in, as their access token names it; anyone else is refused. */
  const ownerOf = async (ctx: { readonly auth: Auth }): Promise<Result.Result<string, SignInRefused>> => {
    const who = await callerOfCall(ctx, { organization, pipelineIdentities })
    if (who.status !== "allowed") return Result.fail(refused(who.reason))
    if (who.caller.kind !== "person" || who.caller.role !== "owner") return Result.fail(NOT_AN_OWNER)
    return Result.succeed(who.caller.account)
  }
  /** The connector the person named, if it signs in here by a device code. */
  const deviceConnector = (mount: string): Result.Result<DeviceConnector, SignInRefused> => {
    const maybeStart = findComponentFunction<"action">(components, { mount, module: "deviceSignIn", name: "start" })
    const maybeFound = Option.flatMap(findInstalled(mount), (connector) => Option.map(declarationOf(connector), (declaration) => ({ connector, declaration })))
    if (Option.isNone(maybeStart) || Option.isNone(maybeFound)) return Result.fail(UNAVAILABLE)
    return signsInHere(maybeFound.value.declaration) ? Result.succeed(maybeFound.value) : Result.fail(AWAITS_REDIRECT)
  }
  const refuseAnyoneButMembers = async (ctx: { readonly auth: Auth }) => {
    const who = await callerOfCall(ctx, { organization, pipelineIdentities })
    if (who.status !== "allowed" || who.caller.kind !== "person") throw new Error("Only a member of this organization may read its connectors.")
    return who.caller
  }

  /** One installed connector as the app lists it, and the providers it implements. */
  const describeConnector = async (ctx: GenericQueryCtx<GenericDataModel>, connector: InstalledConnector) => {
    const { mount, identity } = connector
    const types = Schema.decodeUnknownSync(ProvidedTypes)(await ctx.runQuery(connection(mount, "types"), {}))
    const accounts = Schema.decodeUnknownSync(Schema.Array(AttachedAccount))(await ctx.runQuery(connection(mount, "forOrganization"), { organization }))
    const offers = connector.requestedResources ? Schema.decodeUnknownSync(Offers)(await ctx.runQuery(connection(mount, "offers"), {})) : []
    const repositories = await Option.match(maybeRepositoryAccounts, {
      onNone: () => Promise.resolve({}),
      onSome: async (known) => ({ repositories: await known.list(ctx, mount) }),
    })
    const maybeConnect = Option.filter(declarationOf(connector), signsInHere)
    const listedUnder = (kind: string): GroupedConnector => ({
      ...repositories,
      mount, system: identity.system, name: identity.name,
      connectHosts: Option.isSome(maybeConnect) ? ["app"] : [],
      connect: Option.getOrNull(maybeConnect),
      resourceTypes: [...new Set(types.filter(({ provider }) => provider === kind).map(({ type }) => type))].sort(),
      offers,
      connections: accounts.map((account) => linkedConnectorOf(mount, account)),
    })
    return [...new Set(types.map(({ provider }) => provider))].map((kind) => ({ kind, connector: listedUnder(kind) }))
  }

  return {
    /** The organization's connectors, grouped by the provider each implements, with their connections; any member reads it. */
    groups: query({
      args: {},
      returns: connectorGroupsValidator,
      handler: async (ctx) => {
        const caller = await refuseAnyoneButMembers(ctx)
        const categories = new Map<string, Category>()
        for (const installed of input.installed) {
          for (const { kind, connector } of await describeConnector(ctx, installed)) {
            const category = Option.getOrElse(Option.fromUndefinedOr(categories.get(kind)), (): Category => ({ kind, name: kindName(kind), connectors: [] }))
            category.connectors.push(connector)
            categories.set(kind, category)
          }
        }
        return { canConnect: caller.role === "owner", ...Record.getSomes({ installBlocked: input.maybeInstallBlocked }), categories: [...categories.values()] }
      },
    }),
    /** The connector's warning for a new credential before its sign-in starts. */
    request: query({
      args: { mount: v.string(), requested: v.array(requestedResource) },
      returns: v.object({ warning: v.string() }),
      handler: async (ctx, { mount, requested }) => {
        await refuseAnyoneButMembers(ctx)
        if (!Option.exists(findInstalled(mount), ({ requestedResources }) => requestedResources)) throw new Error("This connector does not offer resource selection.")
        const answer = Schema.decodeUnknownSync(RequestAnswer)(await ctx.runQuery(connection(mount, "request"), { requested }))
        if (answer.status === "refused") throw new Error(answer.reason)
        return { warning: answer.warning }
      },
    }),
    /** Starts an owner's sign-in to one connector: the device code to approve on the system's own page. */
    startSignIn: action({
      args: { mount: v.string(), inputs: v.record(v.string(), v.string()), requested: v.optional(v.array(requestedResource)) },
      returns: signInResultValidator,
      handler: async (ctx, args): Promise<SignInResult> => {
        const { mount, inputs } = args
        const owner = await ownerOf(ctx)
        if (Result.isFailure(owner)) return owner.failure
        const found = deviceConnector(mount)
        if (Result.isFailure(found)) return found.failure
        const { connector, declaration } = found.success
        if (!validInputs(declaration, inputs)) return refused("Enter the requested connector inputs.")
        const requested = Option.getOrElse(Option.fromUndefinedOr(args.requested), () => [])
        if (connector.requestedResources && requested.length === 0) return refused("Select at least one resource to enable.")
        if (!connector.requestedResources && requested.length > 0) return refused("This connector does not offer resource selection.")
        const reach = signInReachOf(connector)
        if (reach.status === "refused") return refused(reach.reason)
        if (Option.isSome(maybeRepositoryAccounts)) await maybeRepositoryAccounts.value.reconcileSignIn(ctx, mount, true)
        const started = Schema.decodeUnknownSync(DeviceStart)(await ctx.runAction(componentFunction<"action">(components, { mount, module: "deviceSignIn", name: "start" }), {
          owner: owner.success, organization, ...(Object.keys(inputs).length === 0 ? {} : { inputs }), ...(connector.requestedResources ? { requested } : {}),
        }))
        return started.status === "refused" ? refused(started.reason) : showDevice(started, started.pollAfterMs)
      },
    }),
    /** Where an owner's sign-in is: still waiting on the device code, connected, or ended. */
    pollSignIn: action({
      args: { mount: v.string(), requestId: v.string() },
      returns: signInResultValidator,
      handler: async (ctx, { mount, requestId }): Promise<SignInResult> => {
        const owner = await ownerOf(ctx)
        if (Result.isFailure(owner)) return owner.failure
        const found = deviceConnector(mount)
        if (Result.isFailure(found)) return found.failure
        const reach = signInReachOf(found.success.connector)
        if (reach.status === "refused") return refused(reach.reason)
        const result = Schema.decodeUnknownSync(DevicePoll)(await ctx.runAction(componentFunction<"action">(components, { mount, module: "deviceSignIn", name: "poll" }), {
          owner: owner.success, requestId, organization, uses: [{ organization, reach: reach.reach }],
        }))
        switch (result.status) {
          case "pending": {
            const presented = await ctx.runQuery(componentFunction<"query">(components, { mount, module: "deviceSignIn", name: "present" }), { owner: owner.success, organization, requestId })
            const maybeWaiting = Option.filter(Schema.decodeUnknownOption(DeviceStarted)(presented), (instructions) => instructions.requestId === requestId)
            return Option.match(maybeWaiting, { onNone: () => EXPIRED, onSome: (instructions) => showDevice(instructions, result.pollAfterMs) })
          }
          case "connected":
            if (Option.isNone(result.connectionId)) return UNAVAILABLE
            if (Option.isSome(maybeRepositoryAccounts)) await maybeRepositoryAccounts.value.reconcileSignIn(ctx, mount, false)
            return { status: "completed", step: { kind: "done", connectionId: `${mount}:${result.connectionId.value}` } }
          case "expired": return EXPIRED
          case "denied": return refused(result.reason)
          case "refused": return refused(result.reason)
        }
      },
    }),
  }
}
