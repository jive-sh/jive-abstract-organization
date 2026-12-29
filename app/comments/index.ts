import {
  WORKFLOW_COMMENTS_DEFAULTS,
  workflowCommentFunctions as platformWorkflowCommentFunctions,
  type WorkflowCommentsInput as PlatformWorkflowCommentsInput,
} from "@jive-sh/workflow-platform";
import { Option } from "effect";
import { TEAM_AUTH_DEFAULTS, type TeamAuthSettings } from "../teams/index";
import { authorizeWorkerSession, authorizeWorkflowCommentAccount } from "../workflows/person";

export {
  COMMENT_TASK_EVENT,
  WORKFLOW_COMMENTS_DEFAULTS,
  WORKFLOW_COMMENTS_SERVICE,
  commentTables,
  type CommentAuthor,
  type CommentTaskFields,
  type Reactor,
  type WorkflowVersion,
} from "@jive-sh/workflow-platform";

type WorkflowCommentsBaseInput = Omit<PlatformWorkflowCommentsInput, "authorizePerson" | "maybeAuthorizeWorkerSession" | "maybeWorkerWorkflows">;

export type WorkflowCommentsInput = WorkflowCommentsBaseInput | Omit<PlatformWorkflowCommentsInput, "authorizePerson">;

/** Organization wiring around `@jive-sh/workflow-platform`'s `workflowCommentFunctions`. */
export const workflowCommentFunctions = (input: WorkflowCommentsInput, teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS) =>
  platformWorkflowCommentFunctions({
    ...WORKFLOW_COMMENTS_DEFAULTS,
    ...input,
    authorizePerson: authorizeWorkflowCommentAccount(input.organization, teams),
    maybeAuthorizeWorkerSession: "maybeAuthorizeWorkerSession" in input ? input.maybeAuthorizeWorkerSession : Option.some(authorizeWorkerSession(teams)),
    maybeWorkerWorkflows: "maybeWorkerWorkflows" in input ? input.maybeWorkerWorkflows : Option.none(),
  });
