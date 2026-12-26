import { defineComponent } from "convex/server"
import { v } from "convex/values"

/** A connector that declares one passkey site, and whose own code asks for signatures anywhere (`ask.ts`). */
export default defineComponent("signer", { env: { CONNECTION_KEY: v.optional(v.string()) } })
