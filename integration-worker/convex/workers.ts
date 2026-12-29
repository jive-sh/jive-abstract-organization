import { policy } from "./teams";
import { Option } from "effect";
import { authorizeWorkerSession, teamAuth, WORKER_ACCESS_DEFAULTS, workerFunctions, type WorkerAccessInput } from "../../app/index";
import { workflowReferences } from "../../test/workflow-references";

/** The organization the tests' tokens are for. */
export const access: WorkerAccessInput = {
  ...WORKER_ACCESS_DEFAULTS,
  maybeAuthorizeSession: Option.some(authorizeWorkerSession(teamAuth(policy))),
  maybeWorkerWorkflows: Option.some({
    work: ["skillRefinement"],
    intake: ["skillRefinement"],
  }),
  maybeWorkerScopedPool: Option.none(),
  requirePackageVersionFor: [],
  organization: "fixture",
  module: "workers",
  workflows: workflowReferences,
  maybeFeedback: Option.some({
    workflow: "skillRefinement",
    textFile: "item.md",
    earlierTriesFile: "earlier-tries.md",
    fieldsOf: ({ item, machine, earlierTries }) => ({ item, machine, earlierTries }),
    maybeRetraction: Option.none(),
  }),
};

const functions = workerFunctions(access);
export const { references } = functions;
export const { take, complete, fail, heartbeat, findTasks, budgets, resourceCall, runAllowed, fileAllowed, recordFile, recordFeedback, forgetFile } = functions;
