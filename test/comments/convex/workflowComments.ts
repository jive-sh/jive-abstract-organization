import { Option } from "effect";
import { workflowCommentFunctions, type WorkflowCommentsInput } from "../../../app/comments/functions";
import { workflowReferences } from "../../workflow-references";

export const linkOf: WorkflowCommentsInput["linkOf"] = ({ organization, workflow, version, element, comment }) =>
  `https://jive.sh/${organization}/workflows/${workflow}?version=${version.kind === "current" ? "current" : version.ref}&element=${element}&comment=${comment}`;

/** The organization's `workflowComments` module, answered by `commentAnswering`. */
export const { list, add, react, edit, commentGet, commentReact, commentReply, commentEdit } = workflowCommentFunctions({
  organization: "acme",
  workflows: workflowReferences,
  maybeAnsweredBy: Option.some("commentAnswering"),
  linkOf,
});
