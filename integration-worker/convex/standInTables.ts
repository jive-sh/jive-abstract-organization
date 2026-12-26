import { defineTable } from "convex/server";
import { v } from "convex/values";

/** The tables of the stand-in for the organization's workflow functions (`workflows.ts`): what it was asked, and what it made. */
export const standInTables = {
  runs: defineTable({ workflow: v.string(), step: v.string(), task: v.string(), worker: v.string() }),
  tasks: defineTable({ workflow: v.string(), event: v.string(), fields: v.any(), files: v.any() }),
  calls: defineTable({ name: v.string(), args: v.any() }),
};
