import { defineTable } from "convex/server";
import { v } from "convex/values";

/** The tables the worker functions keep, which an organization's schema spreads: `defineSchema({ ...workerTables })`. */
export const workerTables = {
  /** Which device took each run: a run belongs to it, and a run with no row belongs to nobody. */
  workerRuns: defineTable({
    run: v.string(),
    device: v.string(),
    workflow: v.string(),
    step: v.string(),
    task: v.string(),
    takenAt: v.number(),
  })
    .index("by_run", ["run"])
    .index("by_taken_at", ["takenAt"]),
  /** A stored file, and the run and task it was written for, which decide who may read it. */
  workerFiles: defineTable({
    ref: v.id("_storage"),
    name: v.string(),
    size: v.number(),
    workflow: v.string(),
    task: v.string(),
    device: v.string(),
    writtenAt: v.number(),
  })
    .index("by_ref", ["ref"])
    .index("by_written_at", ["writtenAt"]),
  /** Every feedback item added, by the device and item that added it: an item is added once. */
  feedbackItems: defineTable({
    device: v.string(),
    item: v.string(),
    /** SHA-256 of the item's text, so the same id with other content is refused. */
    contentHash: v.string(),
    task: v.string(),
    addedAt: v.number(),
  })
    .index("by_device_item", ["device", "item"])
    .index("by_device_added", ["device", "addedAt"])
    .index("by_item", ["item"]),
};
