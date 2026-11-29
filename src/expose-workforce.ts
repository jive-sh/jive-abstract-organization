import { actionGeneric, type FunctionReference, mutationGeneric, queryGeneric } from "convex/server"

/**
 * A component's functions are reachable only from the app that installs it, so the organization exposes each workforce
 * function its clients and workers call as a public one forwarding to it. The workforce function checks the arguments.
 */
export const exposeQuery = (reference: FunctionReference<"query", "internal", any, any>) =>
  queryGeneric({ handler: (ctx, args: Record<string, unknown>) => ctx.runQuery(reference, args) })

export const exposeMutation = (reference: FunctionReference<"mutation", "internal", any, any>) =>
  mutationGeneric({ handler: (ctx, args: Record<string, unknown>) => ctx.runMutation(reference, args) })

export const exposeAction = (reference: FunctionReference<"action", "internal", any, any>) =>
  actionGeneric({ handler: (ctx, args: Record<string, unknown>) => ctx.runAction(reference, args) })
