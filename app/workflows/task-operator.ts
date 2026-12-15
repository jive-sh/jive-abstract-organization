import { inputPlacesOf, placeAtStartOf } from "@jive-sh/workflow-platform"
import {
  actionGeneric, defineSchema, defineTable, internalMutationGeneric, makeFunctionReference,
  type Auth, type DataModelFromSchemaDefinition, type GenericMutationCtx, type MutationBuilder, type RequestMetadata,
} from "convex/server"
import { ConvexError, convexToJson, v, type Infer, type Value } from "convex/values"
import { Equal, Option, Schema } from "effect"
import { WORKFLOW_FUNCTIONS_MODULE } from "../../src/shared/organization-workflows"
import { callerOf } from "../callers"
import { sha256 } from "../dependencies/lock-preparation"
import type { issuerMembership } from "../ssh/membership"
import { workflowAdmissionTables } from "./admission"
import type { WorkflowInstallation } from "./functions"
import { resourceTables } from "./resources"
import { decodeWrite, workflowTaskWriter, type TaskWriteAuthority } from "./task-writes"

const operation = v.union(v.literal("Create"), v.literal("MoveTo"))
const session = v.object({
  organization: v.string(), organizationId: v.string(), deployment: v.string(), account: v.string(),
  role: v.union(v.literal("member"), v.literal("owner")), expiresAt: v.number(), sessionHash: v.string(),
})
const evidence = v.object({ requestId: v.string(), session, operation, requestHash: v.string() })
export const taskOperatorTables = {
  workflowTaskChecks: defineTable({ ...evidence.fields, consumed: v.boolean() }).index("by_request", ["requestId"]),
}
const schema = defineSchema({ ...taskOperatorTables, ...workflowAdmissionTables, ...resourceTables })
type Model = DataModelFromSchemaDefinition<typeof schema>
const internalMutation: MutationBuilder<Model, "internal"> = internalMutationGeneric
const result = v.union(
  v.object({ status: v.literal("ok"), value: v.union(v.string(), v.null()) }),
  v.object({ status: v.union(v.literal("refused"), v.literal("unavailable"), v.literal("unsupported"),
    v.literal("active"), v.literal("ambiguous")) }),
)
const reply = v.union(result, v.object({ status: v.literal("supported"), version: v.literal(1), operation }))
const refused = { status: "refused" } as const
const unsupported = { status: "unsupported" } as const
const unavailable = { status: "unavailable" } as const
const decodeProbe = Schema.decodeUnknownOption(Schema.TaggedStruct("Support", { operation: Schema.NonEmptyString }), {
  onExcessProperty: "error",
})
const decodeFailure = Schema.decodeUnknownOption(Schema.Struct({ tag: Schema.String }))
type Decision = Parameters<TaskWriteAuthority["allows"]>[0]

/** Proposal. Only configured operations exist. Each decision runs with the task mutation's own query context. */
export type TaskWritePolicy = {
  readonly [Name in Decision["write"]["_tag"]]?: (
    input: Decision & Pick<Infer<typeof session>, "role" | "organizationId">
  ) => Promise<boolean>
}

interface Installation extends WorkflowInstallation {
  readonly membership?: ReturnType<typeof issuerMembership>
  readonly policy?: TaskWritePolicy
  readonly environment?: Readonly<Record<string, string | undefined>>
}

interface Context {
  readonly auth: Auth
  readonly meta: { getRequestMetadata(): Promise<RequestMetadata> }
}

const record = makeFunctionReference<"mutation", Infer<typeof evidence>, boolean>(`${WORKFLOW_FUNCTIONS_MODULE}:recordTaskCheck`)
const apply = makeFunctionReference<"mutation", { request: Value }, Infer<typeof result>>(`${WORKFLOW_FUNCTIONS_MODULE}:applyTaskWrite`)
const requestHash = (request: Value) => sha256(JSON.stringify(convexToJson(request)))
const checkFor = ({ ctx, requestId }: { ctx: GenericMutationCtx<Model>; requestId: string }) =>
  ctx.db.query("workflowTaskChecks").withIndex("by_request", (q) => q.eq("requestId", requestId)).unique()

function failure(input: { error: unknown; write: Decision["write"]; installation: WorkflowInstallation }): Infer<typeof result> {
  const { error, write, installation } = input
  if (!(error instanceof ConvexError)) return unavailable
  const reason = decodeFailure(error.data)
  if (Option.isNone(reason)) return unavailable
  if (write._tag === "MoveTo") {
    if (reason.value.tag === "TaskInProgress") return { status: "active" }
    // TaskMoveRefused also covers pauses, limits and pending children. Only a non-unique input is ambiguous.
    if (reason.value.tag === "TaskMoveRefused") {
      const graph = installation.workflows.find((one) => one.name === write.workflow)?.graph
      if (graph) {
        const inputs = inputPlacesOf(graph, write.step)
        if (inputs.length !== 1 || graph.lines.filter((line) => placeAtStartOf(line) === inputs[0]).length !== 1) {
          return { status: "ambiguous" }
        }
      }
    }
  }
  return refused
}

/** Proposed operator mount. Only writeTask is public. A probe never issues evidence or invokes the policy. */
export function taskOperatorFunctions(input: Installation) {
  const { organization } = input.connectors
  const environment = input.environment ?? process.env
  const configured = () => typeof input.membership?.currentMember === "function" && !!input.policy &&
    !!organization && organization === organization.trim() &&
    /^[A-Za-z0-9_-]+$/.test(environment["JIVE_ORGANIZATION_ID"] ?? "") && !!environment["CONVEX_CLOUD_URL"]
  const supports = (name: string): name is Infer<typeof operation> =>
    (name === "Create" || name === "MoveTo") && !!input.policy &&
    Object.hasOwn(input.policy, name) && typeof input.policy[name] === "function"

  // Convex propagates the request ID and signed identity through calls within this app. Neither comes from the CLI.
  const signed = async (ctx: Context) => {
    const organizationId = environment["JIVE_ORGANIZATION_ID"]
    const deployment = environment["CONVEX_CLOUD_URL"]
    const identity = await ctx.auth.getUserIdentity()
    const who = callerOf(identity, { organization, githubOwnerId: undefined, now: Date.now(), pipelineIdentities: [] })
    if (!identity || who.status !== "allowed" || who.caller.kind !== "person" || !configured() ||
        !organizationId || identity.organizationId !== organizationId || !deployment || identity.deployment !== deployment) return null
    const { membershipCheck, membershipExpiresAt: expiresAt } = identity
    const { requestId, scheduledFunctionId, authToken } = await ctx.meta.getRequestMetadata()
    if (!requestId || scheduledFunctionId !== null || !authToken ||
        typeof membershipCheck !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(membershipCheck) ||
        typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return null
    const { account, role } = who.caller
    return { identity, requestId, session: {
      organization, organizationId, deployment, account, role, expiresAt, sessionHash: await sha256(membershipCheck),
    } }
  }

  const current = async (ctx: Context) => {
    const caller = await signed(ctx)
    if (!caller) return null
    const { identity, requestId, session } = caller
    const { organizationId, account, role, expiresAt, deployment } = session
    const member = await input.membership?.currentMember({ identity, organization, organizationId })
    if (!member || member.organization !== organization || member.organizationId !== organizationId ||
        member.account !== account || member.role !== role || member.expiresAt !== expiresAt || expiresAt <= Date.now() ||
        environment["JIVE_ORGANIZATION_ID"] !== organizationId || environment["CONVEX_CLOUD_URL"] !== deployment) return null
    return { requestId, session }
  }

  return {
    writeTask: actionGeneric({
      args: { request: v.any() },
      returns: reply,
      handler: async (ctx, { request }): Promise<Infer<typeof reply>> => {
        try {
          if (!configured()) return unsupported
          const before = await current(ctx)
          if (!before) return refused
          const probe = decodeProbe(request)
          if (Option.isSome(probe)) {
            const { operation } = probe.value
            if (!Equal.equals(before, await current(ctx))) return refused
            return supports(operation) ? { status: "supported", version: 1, operation } : unsupported
          }
          const command = decodeWrite(request)
          if (Option.isNone(command)) return refused
          const operation = command.value._tag
          if (!supports(operation)) return unsupported
          const recorded = await ctx.runMutation(record, { ...before, operation, requestHash: await requestHash(request) })
          if (!recorded) return refused
          const confirmed = Equal.equals(before, await current(ctx).catch(() => null))
          // Close the check even after revocation. A sibling call in this request must not be able to spend it.
          // Only a matching live confirmation sends a command to the transaction.
          const answer = await ctx.runMutation(apply, { request: confirmed ? request : null }).catch(() => unavailable)
          if (!confirmed) return refused
          // A lost reply or a revocation after dispatch cannot establish whether the task changed. Never resubmit.
          return Equal.equals(before, await current(ctx)) ? answer : unavailable
        } catch {
          return unavailable
        }
      },
    }),

    recordTaskCheck: internalMutation({
      args: evidence.fields,
      returns: v.boolean(),
      handler: async (ctx, check) => {
        const caller = await signed(ctx)
        if (!caller || caller.requestId !== check.requestId || !Equal.equals(caller.session, check.session) ||
            !supports(check.operation) || await checkFor({ ctx, requestId: check.requestId })) return false
        await ctx.db.insert("workflowTaskChecks", { ...check, consumed: false })
        return true
      },
    }),

    applyTaskWrite: internalMutation({
      args: { request: v.any() },
      returns: result,
      handler: async (ctx, { request }): Promise<Infer<typeof result>> => {
        const caller = await signed(ctx)
        if (!caller) return refused
        const check = await checkFor({ ctx, requestId: caller.requestId })
        if (!check || check.consumed || !Equal.equals(check.session, caller.session)) return refused
        // A null command cancels this request's evidence. Denied or mismatched commands also spend it.
        await ctx.db.patch(check._id, { consumed: true })
        if (request === null) return refused
        const command = decodeWrite(request)
        if (Option.isNone(command) || check.operation !== command.value._tag ||
            check.requestHash !== await requestHash(request)) return refused
        const { account, role, organizationId, expiresAt } = caller.session
        const writer = workflowTaskWriter({
          ...input,
          authority: {
            async allows(decision) {
              if (decision.account !== account || decision.organization !== organization || decision.write._tag !== check.operation ||
                  !supports(check.operation) || !Equal.equals(decision.write, command.value) || expiresAt <= Date.now()) return false
              return await input.policy?.[check.operation]?.({ ...decision, write: command.value, role, organizationId }) === true
            },
          },
        })
        try {
          const value = await writer({ ctx, request })
          return { status: "ok", value }
        } catch (error) {
          return failure({ error, write: command.value, installation: input })
        }
      },
    }),
  }
}
