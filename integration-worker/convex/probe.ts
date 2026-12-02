import { internal } from "./_generated/api"
import { internalQueryGeneric } from "convex/server"
export const calls = internalQueryGeneric({ handler: async (ctx: any) => ctx.runQuery((internal.workflows as any).calls, {}) })
