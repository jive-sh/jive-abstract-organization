import type { GenericDataModel, GenericMutationCtx, GenericQueryCtx } from "convex/server"
import { ConvexError, convexToJson } from "convex/values"
import { Option, Result, Schema } from "effect"
import { workflowsPaused } from "./admission"
import { workflowInstallation, type WorkflowInstallation } from "./functions"
import { requireWorkflowAccount } from "./person"
import type { OrganizationResources } from "./resources"
import { encodedTaskFields } from "./task-fields"

const name = Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u))
const TaskWrite = Schema.Union([
  Schema.TaggedStruct("Create", { workflow: name, fields: Schema.JsonObject, event: Schema.optionalKey(name) }),
  Schema.TaggedStruct("MoveTo", { workflow: name, task: name, step: name }),
])
export const decodeWrite = Schema.decodeUnknownOption(TaskWrite, { onExcessProperty: "error" })
const MoveResult = Schema.NullOr(Schema.Struct({ status: Schema.Literal("active"), step: name }))
const decodeMoveResult = Schema.decodeUnknownOption(MoveResult, { onExcessProperty: "error" })
type Transaction = Pick<GenericMutationCtx<GenericDataModel>, "auth" | "runMutation" | "runQuery">
  & Parameters<typeof workflowsPaused>[0]
  & Parameters<OrganizationResources["refuseUnbound"]>[0]

/**
 * Proposal only. The organization's authority must resolve current membership and the specific operation grant
 * in this transaction. The signed role identifies a person and cannot grant either operation by itself.
 */
export interface TaskWriteAuthority {
  allows(input: {
    readonly runQuery: GenericQueryCtx<GenericDataModel>["runQuery"]
    readonly organization: string
    readonly account: string
    readonly write: typeof TaskWrite.Type
  }): Promise<boolean>
}

/** Only the organization supplies authority. No component or caller identity comes from the command. */
export function workflowTaskWriter(input: WorkflowInstallation & { readonly authority: TaskWriteAuthority }) {
  const { installed, resources } = workflowInstallation(input)
  const organization = input.connectors.organization
  return async ({ ctx, request }: { readonly ctx: Transaction; readonly request: unknown }): Promise<string | typeof MoveResult.Type> => {
    const account = await requireWorkflowAccount(ctx, { organization, ownerOnly: false })
    const maybeWrite = decodeWrite(request)
    if (Option.isNone(maybeWrite)) throw new ConvexError({ tag: "InvalidTaskWrite", message: "Invalid task command." })
    const write = maybeWrite.value
    if (await input.authority?.allows({ runQuery: ctx.runQuery, organization, account, write }) !== true) {
      throw new ConvexError({ tag: "WorkflowAccessRefused", message: "This task operation is not authorized." })
    }
    const { workflow } = write
    const { definition, component } = installed(workflow)
    if (await workflowsPaused(ctx)) throw new ConvexError({ tag: "WorkflowPaused", message: "The organization paused workflows." })
    await resources.refuseUnbound(ctx, workflow)
    // Registration and a deploy can straddle a call. Never check fields or bindings against a different graph.
    const current = await ctx.runQuery(component.workflows.get, { workflow })
    if (current === null || JSON.stringify(convexToJson(current.graph)) !== JSON.stringify(convexToJson(definition.graph))) {
      throw new ConvexError({ tag: "WorkflowNotRegistered", message: "The installed workflow is not registered at this version." })
    }
    if (write._tag === "MoveTo") {
      const result = await ctx.runMutation(component.tasks.moveTo, { workflow, task: write.task, step: write.step })
      const maybeMove = decodeMoveResult(result)
      if (Option.isNone(maybeMove)) throw new Error("Invalid task move result.")
      return maybeMove.value
    }
    // The component also serves scheduled work. Manual creation cannot impersonate a timer, list or change.
    const choices = current.graph.events.filter((event) => write.event === undefined
      ? event.kind === "task"
      : event.id === write.event && (event.kind === "task" || event.kind === "request"))
    const event = choices[0]
    if (choices.length !== 1 || event === undefined) {
      throw new ConvexError({ tag: "UnknownEvent", message: "Specify one task or request event of this workflow." })
    }
    const fields = encodedTaskFields({ workflow: definition, fields: write.fields })
    if (Result.isFailure(fields)) throw new ConvexError({ tag: "InvalidTaskFields", message: "The fields do not match the workflow task schema." })
    return ctx.runMutation(component.tasks.create, { workflow, event: event.id, fields: fields.success })
  }
}
