import type { Workflow } from "@jive-sh/workflow-platform"

/** Simulate a serialized pre-group agent graph. Platform 4 requires groups on newly authored agent steps. */
export function legacyAgent(definition: Workflow.WorkflowDefinition<any, any>) {
  return { ...definition, graph: {
    ...definition.graph,
    steps: definition.graph.steps.map(step => ({ ...step, kind: "agent" as const })),
  } }
}
