import { actionGeneric, type GenericActionCtx, type GenericDataModel } from "convex/server"
import { v } from "convex/values"
import { Effect, Equal, Option, Result, Schema } from "effect"
import { connectorWriter, currentOwner, hasSourceProvider, providerAuthority, type Deployment } from "./connector-authority"
import type { ConnectorManagementOptions } from "./connector-management"
import { changeOf, queryOf, type IConnectorManagement } from "./connector-management-contract"
import { ConnectorReleases } from "./connector-releases"
import { sourceRepositoryOf } from "./source-repository"

type Context = GenericActionCtx<GenericDataModel>
type Route = "index" | "change"
type Service = (ctx: Context, management: ConnectorManagementOptions, releases: ConnectorReleases) => IConnectorManagement
const supportOf = Schema.decodeUnknownOption(Schema.TaggedStruct("Support", {
  operation: Schema.NonEmptyString,
}), { onExcessProperty: "error" })
const unsupported = { status: "unsupported" } as const
const refused = { status: "refused" } as const
const unavailable = { status: "unavailable" } as const

/** The CLI can ask about the installed implementation without looking up a writer, consulting
 * the registry or testing any grant. A successful probe never authorizes a later request. */
export function connectorOperator(input: Deployment | undefined, service: Service) {
  const execute = async (ctx: Context, route: Route, request: unknown) => {
    try {
      const organizationId = process.env["JIVE_ORGANIZATION_ID"]
      if (!input || !organizationId || !input.operator.membership?.currentMember || !input.operator.accounts?.list) return unsupported
      const { organization, operator } = input
      const check = async () => currentOwner({
        identity: await ctx.auth.getUserIdentity(), organization, organizationId, membership: operator.membership,
      })
      const owner = await check()
      if (!owner) return refused
      const probe = supportOf(request)
      const query = route === "index" ? queryOf(request) : Option.none()
      const change = route === "change" ? changeOf(request) : Option.none()
      const command = Option.isSome(query) ? query.value : Option.getOrUndefined(change)
      if (Option.isNone(probe) && command?.name !== organization) return refused
      const operation = Option.isSome(probe) ? probe.value.operation : command?._tag
      const available = hasSourceProvider(input) && Result.isSuccess(sourceRepositoryOf(process.env)) &&
        (operation === "Install" || (operation === "Uninstall" && (route === "index" || !!operator.removalEvidence)))
      if (!available || Option.isSome(probe)) {
        if (!Equal.equals(owner, await check())) return refused
        return available ? { status: "supported" as const, version: 1 as const, operation } : unsupported
      }

      const releases = new ConnectorReleases()
      const authority = providerAuthority(input, ctx, () => releases.offers(input.dependencies))
      const management = service(ctx, { organizationId, authority }, releases)
      const result = await Effect.runPromise(Effect.result(Effect.gen(function* () {
        if (Option.isSome(query)) return yield* management.index(query.value)
        if (Option.isSome(change)) return yield* management.change(change.value)
        return yield* Effect.fail("refused" as const)
      })))
      if (!Equal.equals(owner, await check())) return refused
      return Result.isSuccess(result) ? { status: "ok" as const, value: result.success } : { status: result.failure }
    } catch {
      return unavailable
    }
  }
  const action = (route: Route) => actionGeneric({
    args: { request: v.any() },
    handler: (ctx, { request }) => execute(ctx, route, request),
  })
  return {
    connectorWriter: connectorWriter(input),
    connectorIndex: action("index"),
    changeConnector: action("change"),
    available: async (ctx: Context) =>
      (await execute(ctx, "index", { _tag: "Install", name: input?.organization })).status === "ok",
  }
}
