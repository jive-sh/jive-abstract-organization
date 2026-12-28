import { Schema } from "effect";
import { TaskSchema, Workflow } from "@jive-sh/workflow-platform";

const task = TaskSchema.make({ fields: Schema.Struct({ name: Schema.String }) });
const oneStep = (name: string) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name,
    task,
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      work: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "work" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "done" }, to: { end: "done" } },
    ],
  });

/** The two workflows' definitions, as an organization's `installedWorkflows.ts` lists them. */
export const workflows = [oneStep("first"), oneStep("second")];
