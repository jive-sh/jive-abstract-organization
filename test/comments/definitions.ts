import { Schema } from "effect";
import { TaskSchema, Workflow, WorkflowComments as Comments } from "@jive-sh/workflow-platform";

/** The platform's step service for the comments, whose key the registered graph keeps. */
const WorkflowComments = Comments.WorkflowComments;

const done = function* () {
  return { endState: "done" as const };
};

/**
 * The workflow that answers comments: its task is the one a comment or 👍 makes. Its `answer` step lists the
 * comments; its `tally` step, reached by the `counted` event, doesn't. `counted` is the first task event, which takes a
 * task made without naming one, so a comment's task that didn't name `task` would land at `tally`.
 */
export const commentAnswering = Workflow.make({
  name: "commentAnswering",
  task: TaskSchema.make({
    fields: Schema.Struct({ source: Schema.Literal("workflow-diagram"), comment: Schema.String, event: Schema.Literals(["comment", "reaction"]) }),
  }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 10 },
  events: { counted: { kind: "task" }, task: { kind: "task" } },
  steps: (step) => ({
    answer: step.code({ endStates: ["done"], access: { services: [WorkflowComments] }, run: done }),
    tally: step.code({ endStates: ["done"], run: done }),
  }),
  lines: [
    { from: { event: "task" }, to: { step: "answer" } },
    { from: { step: "answer", endState: "done" }, to: { end: "done" } },
    { from: { event: "counted" }, to: { step: "tally" } },
    { from: { step: "tally", endState: "done" }, to: { end: "done" } },
  ],
});

/** Another workflow whose step lists the comments too: its runs still may not use them. */
export const reviewing = Workflow.make({
  name: "reviewing",
  task: TaskSchema.make({ fields: Schema.Struct({ name: Schema.String }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 10 },
  events: { arrive: { kind: "task" } },
  steps: (step) => ({ review: step.code({ endStates: ["done"], access: { services: [WorkflowComments] }, run: done }) }),
  lines: [
    { from: { event: "arrive" }, to: { step: "review" } },
    { from: { step: "review", endState: "done" }, to: { end: "done" } },
  ],
});
