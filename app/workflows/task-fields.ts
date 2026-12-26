import { Cause, Exit, Result, Schema } from "effect";
import type { Workflow } from "@jive-sh/workflow-platform";

/**
 * Checks fields arriving at the organization's boundary against the workflow's task schema, and returns them in the
 * canonical encoded form Convex stores, or why they are invalid.
 */
export const encodedTaskFields = (input: {
  readonly workflow: Pick<Workflow.WorkflowDefinition, "name" | "task">;
  readonly fields: unknown;
}): Result.Result<Record<string, unknown>, string> => {
  const decoded = Schema.decodeUnknownExit(input.workflow.task.fields)(input.fields);
  if (Exit.isFailure(decoded)) return Result.fail(`fields of a ${input.workflow.name} task are invalid: ${Cause.pretty(decoded.cause)}`);
  const encoded = Schema.encodeUnknownExit(input.workflow.task.fields)(decoded.value);
  if (Exit.isFailure(encoded)) return Result.fail(`fields of a ${input.workflow.name} task cannot be encoded: ${Cause.pretty(encoded.cause)}`);
  return Result.succeed(encoded.value);
};
