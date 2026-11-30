import { actionGeneric, internalQueryGeneric, mutationGeneric, queryGeneric } from "convex/server"
import { v } from "convex/values"

const args = { said: v.string() }
/** Public inside the component, as every workforce function is: the app calls them, and no client can. */
export const ask = queryGeneric({ args, handler: async (_ctx, { said }) => `asked ${said}` })
export const tell = mutationGeneric({ args, handler: async (_ctx, { said }) => `told ${said}` })
export const register = actionGeneric({ args: {}, handler: async () => "registered" })
/** What making the component's own functions internal would do: the app can't call this one. */
export const hidden = internalQueryGeneric({ args, handler: async (_ctx, { said }) => `hidden ${said}` })
