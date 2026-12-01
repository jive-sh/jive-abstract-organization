import { defineSchema, defineTable } from "convex/server"
import { v } from "convex/values"

export default defineSchema({
  runs: defineTable({ workflow: v.string(), step: v.string(), task: v.string(), worker: v.string() }),
  tasks: defineTable({ workflow: v.string(), event: v.string(), fields: v.any(), files: v.any() }),
  calls: defineTable({ name: v.string(), args: v.any() }),
})
