import { type FunctionReference, internalActionGeneric, internalMutationGeneric, internalQueryGeneric } from "convex/server"

/**
 * A component's functions are reachable only from the app that installs it, so the organization exposes each workforce
 * function its workers and tools call through one of these. Each is an internal function: it is called with the
 * deployment's own key (`ConvexHttpClient.setAdminAuth`, or `convex run`) and by nobody else, since a workforce checks
 * no sign-in. Until 0.2.0 they were public and answered anyone. The workforce function checks the arguments.
 */
export const exposeQuery = (reference: FunctionReference<"query", "internal", any, any>) =>
  internalQueryGeneric({ handler: (ctx, args: Record<string, unknown>) => ctx.runQuery(reference, args) })

export const exposeMutation = (reference: FunctionReference<"mutation", "internal", any, any>) =>
  internalMutationGeneric({ handler: (ctx, args: Record<string, unknown>) => ctx.runMutation(reference, args) })

export const exposeAction = (reference: FunctionReference<"action", "internal", any, any>) =>
  internalActionGeneric({ handler: (ctx, args: Record<string, unknown>) => ctx.runAction(reference, args) })
