import {
  workflowCommentFunctions as platformWorkflowCommentFunctions,
  type WorkflowCommentsInput as PlatformWorkflowCommentsInput,
} from "@jive-sh/workflow-platform";
import { TEAM_AUTH_DEFAULTS, type TeamAuthSettings } from "../teams/index";
import { authorizeWorkflowCommentAccount } from "../workflows/person";

export {
  COMMENT_TASK_EVENT,
  WORKFLOW_COMMENTS_SERVICE,
  commentTables,
  type CommentAuthor,
  type CommentTaskFields,
  type Reactor,
  type WorkflowVersion,
} from "@jive-sh/workflow-platform";

export type WorkflowCommentsInput = Omit<PlatformWorkflowCommentsInput, "authorizePerson">;

/** Organization wiring around `@jive-sh/workflow-platform`'s `workflowCommentFunctions`. */
export const workflowCommentFunctions = (input: WorkflowCommentsInput, teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS) =>
  platformWorkflowCommentFunctions({
    ...input,
    authorizePerson: authorizeWorkflowCommentAccount(input.organization, teams),
  });
