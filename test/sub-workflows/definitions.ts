import { Option, Record, Schema } from "effect";
import { TaskSchema, Workflow } from "@jive-sh/workflow-platform";

/**
 * The workflows the sub-workflow tests install. `answerQuestion` is the child: a worker answers it ("done"), declines it
 * ("declined"), or asks for an answer, which parks it at "waiting" until its `answer` field changes.
 */
const question = Schema.Struct({ name: Schema.String, answer: Schema.optionalKey(Schema.String), result: Schema.optionalKey(Schema.String) });

const done = function* () {
  return Workflow.outcome("done");
};

const timerWorkflow = (name: string, maybeResources: Option.Option<{ readonly source: { readonly provider: string; readonly type: string } }>) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name,
    task: TaskSchema.make({ fields: Schema.Struct({}) }),
    ...Record.getSomes({ resources: maybeResources }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { tick: { ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs: 900_000 } },
    steps: (step) => ({ work: step.code({ ...Workflow.STEP_DEFAULTS, endStates: ["done"], run: done }) }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "tick" }, to: { step: "work" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "done" }, to: { end: "done" } },
    ],
  });

export const timed = timerWorkflow("timed", Option.none());
export const timedWithResource = timerWorkflow("timedWithResource", Option.some({ source: { provider: "git-host", type: "repository" } }));

export const answerQuestion = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "answerQuestion",
  maybePackage: Option.some({ name: "questions", version: "1.0.0", repository: "https://github.com/example/questions" }),
  task: TaskSchema.make({ fields: question }),
  endStates: ["done", "declined", "waiting"],
  budgets: { agents: 0, cpu: 1 },
  events: {
    arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
    answered: { ...Workflow.EVENT_DEFAULTS, kind: "change", field: "answer", maybeResumes: Option.some("waiting") },
  },
  steps: (step) => ({ work: step.code({ ...Workflow.STEP_DEFAULTS, endStates: ["done", "declined", "needsAnswer"], run: done }) }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "work" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "done" }, to: { end: "done" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "declined" }, to: { end: "declined" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "needsAnswer" }, to: { end: "waiting" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "answered" }, to: { end: "done" } },
  ],
});

/** One child per task, its `result` copied back onto the parent as the step ends. */
export const delegate = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "delegate",
  task: TaskSchema.make({ fields: Schema.Struct({ name: Schema.String, result: Schema.optionalKey(Schema.String) }) }),
  endStates: ["done", "declined"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({ ask: step.workflow({ ...Workflow.STEP_DEFAULTS, workflow: answerQuestion, returns: ["result"] }) }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "ask" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "ask", endState: "done" }, to: { end: "done" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "ask", endState: "declined" }, to: { end: "declined" } },
  ],
});

/** One child per entry of `questions`; the fields of each child that ends "done" are appended to `answers`, which starts empty. */
export const askEach = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "askEach",
  task: TaskSchema.make({ fields: Schema.Struct({ questions: Schema.Array(question), answers: Schema.Array(question) }) }),
  endStates: ["asked"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    askAll: step.each({
      ...Workflow.STEP_DEFAULTS,
      workflow: answerQuestion,
      each: "questions",
      maybeCollect: Option.some({ endState: "done" as const, into: "answers" }),
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "askAll" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "askAll", endState: "ended" }, to: { end: "asked" } },
  ],
});

/** A workflow the organization does not install. */
export const notInstalled = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "notInstalled",
  task: TaskSchema.make({ fields: question }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({ work: step.code({ ...Workflow.STEP_DEFAULTS, endStates: ["done"], run: done }) }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "work" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "done" }, to: { end: "done" } },
  ],
});

/** A parent whose sub-workflow step names `notInstalled`. */
export const delegateToMissing = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "delegateToMissing",
  task: TaskSchema.make({ fields: Schema.Struct({ name: Schema.String }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({ hand: step.workflow({ ...Workflow.STEP_DEFAULTS, workflow: notInstalled }) }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "hand" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "hand", endState: "done" }, to: { end: "done" } },
  ],
});
