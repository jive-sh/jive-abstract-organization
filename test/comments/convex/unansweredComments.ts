import { makeFunctionReference } from "convex/server"
import { workflowCommentFunctions } from "../../../app/comments/functions"
import { linkOf } from "./workflowComments"

const internal = (name: string) => makeFunctionReference<any>(`workflows:${name}`) as any

/** The same functions in an organization that names no workflow to answer comments. */
export const { add, react, commentGet } = workflowCommentFunctions({
  organization: "acme",
  workflows: { createTask: internal("createTask"), workflow: internal("workflow") },
  linkOf,
})
