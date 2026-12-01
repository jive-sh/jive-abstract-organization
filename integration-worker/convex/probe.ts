import { components } from "./_generated/api"
import { internalQueryGeneric } from "convex/server"
export const calls = internalQueryGeneric({ handler: async (ctx: any) => ctx.runQuery((components.workforce.workforce as any).calls, {}) })
