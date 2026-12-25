import { type Infer, v } from "convex/values"
import type { ModelChoice, ModelGroupKind, WorkflowGraph } from "@jive-sh/workflow-platform"

export type WorkerModelResources = Readonly<Record<string, readonly string[]>>
export type Group = { readonly kind: ModelGroupKind; readonly choices: readonly ModelChoice[] }

export const modelOffer = v.object({
  workflow: v.string(), resource: v.string(), model: v.string(), connector: v.string(), available: v.boolean(),
  windows: v.optional(v.union(v.null(), v.array(v.object({
    window: v.string(), remainingPercent: v.union(v.number(), v.null()), resetsAt: v.optional(v.number()),
  })))),
  plan: v.optional(v.string()),
})
export const modelReport = v.object({
  workflow: v.string(), version: v.string(), account: v.string(), device: v.string(), offers: v.array(modelOffer),
})
export type ModelReport = Infer<typeof modelReport>

export const deviceResources = (grants: WorkerModelResources | undefined, workflow: string) =>
  grants && Object.hasOwn(grants, workflow) ? grants[workflow] ?? [] : []

/** Match exact pairs. Worker input can narrow the installed declaration, never add an account or a model. */
export function permittedOffers(graph: WorkflowGraph, grants: readonly string[], offers: ModelReport["offers"]) {
  const choices = Object.values(graph.modelGroups ?? {}).flatMap(group => group.choices)
  const safeLabel = (label: string) => label.trim().length > 0 && !/[\\/@\u0000-\u001f]/.test(label)
  return offers.filter(offer => {
    const { workflow, resource, model, connector, windows, plan } = offer
    if (workflow !== graph.name || !grants.includes(resource) || !safeLabel(connector) || (plan !== undefined && !safeLabel(plan)) ||
        !choices.some(one => one.resource === resource && one.model === model)) return false
    if (offers.filter(one => one.workflow === workflow && one.resource === resource && one.model === model).length !== 1) return false
    return !windows || windows.every(({ window, remainingPercent }) => safeLabel(window) &&
      (remainingPercent === null || (remainingPercent >= 0 && remainingPercent <= 100)))
  })
}
