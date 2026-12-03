import { makeFunctionReference, type GenericActionCtx, type GenericDataModel } from "convex/server"
import { isLockResult, type LockResult } from "./lock-preparation"

/** Register only behind installCiHttp, which verifies GitHub's signature, issuer and organization audience. */
export const lockCallback = (module: string) => async (ctx: GenericActionCtx<GenericDataModel>, args: Record<string, unknown>) => {
  const identity = await ctx.auth.getUserIdentity()
  if (identity === null || identity.issuer !== "https://token.actions.githubusercontent.com" || !isLockResult(args)) return undefined
  const claims = Object.fromEntries(Object.entries(identity).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
  const accept = makeFunctionReference<"mutation", { claims: Record<string, string>; result: LockResult }, { status: string }>(`${module}:acceptLockResult`)
  return ctx.runMutation(accept, { claims, result: args })
}
