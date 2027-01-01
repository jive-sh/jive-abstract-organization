import type { WorkflowReferences } from "@jive-sh/workflow-platform";
import { makeFunctionReference } from "convex/server";
import { Option } from "effect";

const mutation = (name: string) => makeFunctionReference<"mutation">(`workflows:${name}`);
const query = (name: string) => makeFunctionReference<"query">(`workflows:${name}`);

/** The organization's own workflow functions, exported by a test server's `workflows` module. */
export const workflowReferences: WorkflowReferences = {
  take: mutation("take"),
  complete: mutation("complete"),
  fail: mutation("fail"),
  heartbeat: mutation("heartbeat"),
  createTask: mutation("createTask"),
  findTasks: query("findTasks"),
  budgets: query("budgets"),
  workflow: query("workflow"),
  task: query("task"),
  maybeCallResource: Option.some(makeFunctionReference<"action">("workflows:callResource")),
  maybeWithdrawTask: Option.none(),
  maybeTaskStatus: Option.none(),
  maybeWaiting: Option.none(),
  maybeReportModels: Option.none(),
};
