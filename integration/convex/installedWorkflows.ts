import { Schema } from "effect";
import { TaskSchema, Workflow } from "@jive-sh/workflow-platform";

const task = TaskSchema.make({ fields: Schema.Struct({ name: Schema.String }) });
const oneStep = (name: string) =>
  Workflow.make({
    name,
    task,
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { kind: "task" } },
    steps: (step) => ({
      work: step.code({
        endStates: ["done"],
        run: function* () {
          return { endState: "done" as const };
        },
      }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "work" } },
      { from: { step: "work", endState: "done" }, to: { end: "done" } },
    ],
  });

/** The two workflows' definitions, as an organization's `installedWorkflows.ts` lists them. */
export const workflows = [oneStep("first"), oneStep("second")];
