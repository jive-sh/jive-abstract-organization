import { expectTypeOf } from "bun:test"
import type { FunctionArgs, FunctionReference, FunctionReturnType, paginationOptsValidator } from "convex/server"
import type { Infer } from "convex/values"
import type { Types } from "effect"
import type { EffectGen } from "effective-modules"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import type { writeTask } from "@/modules/jive-server/operator-actions"
import type { ActiveTaskRun, OperatorFailure, OperatorReply, TaskRequest } from "@/modules/jive-server/operator-protocol"
import type { TaskPage, taskIds } from "@/modules/jive-server/workflow-view"
import type { WorkflowAnswer } from "@/modules/organizations/workflow-read"
import type { TaskWrite } from "@/modules/organizations/workflow-task-write"

// Convex's validator adds an optional id to PaginationOptions. The CLI never supplies it.
type ListArgs = FunctionArgs<typeof taskIds>
type ListPage = FunctionReturnType<typeof taskIds>
type ComponentArgs = Types.Simplify<Omit<ListArgs, "paginationOpts"> & {
  paginationOpts: Types.Simplify<ListArgs["paginationOpts"] & Pick<Infer<typeof paginationOptsValidator>, "id">>
}>
type Ids = ComponentApi["tasks"]["ids"]
expectTypeOf<typeof taskIds>().toExtend<FunctionReference<"query", "public">>()
expectTypeOf<ListArgs>().toExtend<FunctionArgs<Ids>>()

// The CLI retries incomplete pages at the original cursor, so it drops only splitCursor.
type Page = FunctionReturnType<Ids>
expectTypeOf<typeof TaskPage.Encoded>().toEqualTypeOf<typeof TaskPage.Type>()
expectTypeOf<Types.DeepMutable<typeof TaskPage.Type>>().toEqualTypeOf<Omit<Page, "splitCursor">>()
expectTypeOf<Extract<WorkflowAnswer, { _tag: "Tasks" }>["value"]>().toEqualTypeOf<Readonly<Page["page"]>>()

type Move = Extract<typeof TaskRequest.Type, { _tag: "MoveTo" }>
type Value = Extract<OperatorReply, { _tag: "WriteTask" }>["value"]
type Failure = Extract<OperatorReply, { _tag: "Failure" }>["reason"]
type Active = Extract<Failure, { status: "active" }>
expectTypeOf<Extract<TaskWrite, { _tag: "MoveTo" }>>().toEqualTypeOf<Move>()
expectTypeOf<Parameters<typeof writeTask.run>[1]>().toEqualTypeOf<typeof TaskRequest.Type>()
expectTypeOf<ReturnType<typeof writeTask.run>>().toEqualTypeOf<EffectGen<Value, OperatorFailure>>()
expectTypeOf<Active>().toEqualTypeOf<typeof ActiveTaskRun.Type>()
expectTypeOf<Active>().toEqualTypeOf<typeof ActiveTaskRun.Encoded>()

// Create shares the action and returns an ID. A move succeeds with null or reports the active step.
type MoveArgs = Types.Mutable<Omit<Move, "_tag">>
type MoveResult = Exclude<Value, string> | Types.Mutable<Active>
type CliTasks = {
  ids: FunctionReference<"query", "internal", ComponentArgs, Types.Simplify<ListPage>>
  moveTo: FunctionReference<"mutation", "internal", MoveArgs, MoveResult>
}
type Exports = Pick<ComponentApi["tasks"], keyof CliTasks>
expectTypeOf<Exports>().toEqualTypeOf<CliTasks>()

// Missing exports, bare arrays and moves without active-step replies must fail the same comparison.
expectTypeOf<Omit<Exports, "ids">>().not.toEqualTypeOf<CliTasks>()
expectTypeOf<Omit<Exports, "moveTo">>().not.toEqualTypeOf<CliTasks>()
type BareIds = FunctionReference<"query", "internal", FunctionArgs<Ids>, Page["page"]>
type SilentMove = FunctionReference<"mutation", "internal", FunctionArgs<ComponentApi["tasks"]["moveTo"]>, null>
expectTypeOf<{ ids: BareIds; moveTo: Exports["moveTo"] }>().not.toEqualTypeOf<CliTasks>()
expectTypeOf<{ ids: Ids; moveTo: SilentMove }>().not.toEqualTypeOf<CliTasks>()
