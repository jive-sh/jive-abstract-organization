import { Option, Record, Schema } from "effect";
import { TaskSchema, Workflow } from "@jive-sh/workflow-platform";

/**
 * The workflows the sub-workflow tests install. `answerQuestion` is the child: a worker answers it ("done"), declines it
 * ("declined"), or asks for an answer, which parks it at "waiting" until its `answer` field changes.
 */
const question = Schema.Struct({ name: Schema.String, answer: Schema.optionalKey(Schema.String), result: Schema.optionalKey(Schema.String) });

const done = function* () {
  return { endState: "done" as const };
};

const timerWorkflow = (name: string, maybeResources: Option.Option<{ readonly source: { readonly provider: string; readonly type: string } }>) =>
  Workflow.make({
    name,
    task: TaskSchema.make({ fields: Schema.Struct({}) }),
    ...Record.getSomes({ resources: maybeResources }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { tick: { kind: "timer", everyMs: 900_000 } },
    steps: (step) => ({ work: step.code({ endStates: ["done"], run: done }) }),
    lines: [
      { from: { event: "tick" }, to: { step: "work" } },
      { from: { step: "work", endState: "done" }, to: { end: "done" } },
    ],
  });

export const timed = timerWorkflow("timed", Option.none());
export const timedWithResource = timerWorkflow("timedWithResource", Option.some({ source: { provider: "git-host", type: "repository" } }));

export const answerQuestion = Workflow.make({
  name: "answerQuestion",
  package: { name: "questions", version: "1.0.0", repository: "https://github.com/example/questions" },
  task: TaskSchema.make({ fields: question }),
  endStates: ["done", "declined", "waiting"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { kind: "task" }, answered: { kind: "change", field: "answer", resumes: "waiting" } },
  steps: (step) => ({ work: step.code({ endStates: ["done", "declined", "needsAnswer"], run: done }) }),
  lines: [
    { from: { event: "arrive" }, to: { step: "work" } },
    { from: { step: "work", endState: "done" }, to: { end: "done" } },
    { from: { step: "work", endState: "declined" }, to: { end: "declined" } },
    { from: { step: "work", endState: "needsAnswer" }, to: { end: "waiting" } },
    { from: { event: "answered" }, to: { end: "done" } },
  ],
});

/** One child per task, its `result` copied back onto the parent as the step ends. */
export const delegate = Workflow.make({
  name: "delegate",
  task: TaskSchema.make({ fields: Schema.Struct({ name: Schema.String, result: Schema.optionalKey(Schema.String) }) }),
  endStates: ["done", "declined"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { kind: "task" } },
  steps: (step) => ({ ask: step.workflow({ workflow: answerQuestion, returns: ["result"] }) }),
  lines: [
    { from: { event: "arrive" }, to: { step: "ask" } },
    { from: { step: "ask", endState: "done" }, to: { end: "done" } },
    { from: { step: "ask", endState: "declined" }, to: { end: "declined" } },
  ],
});

/** One child per entry of `questions`; the fields of each child that ends "done" are appended to `answers`, which starts empty. */
export const askEach = Workflow.make({
  name: "askEach",
  task: TaskSchema.make({ fields: Schema.Struct({ questions: Schema.Array(question), answers: Schema.Array(question) }) }),
  endStates: ["asked"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { kind: "task" } },
  steps: (step) => ({ askAll: step.each({ workflow: answerQuestion, each: "questions", collect: { endState: "done", into: "answers" } }) }),
  lines: [
    { from: { event: "arrive" }, to: { step: "askAll" } },
    { from: { step: "askAll", endState: "ended" }, to: { end: "asked" } },
  ],
});

/** A workflow the organization does not install. */
export const notInstalled = Workflow.make({
  name: "notInstalled",
  task: TaskSchema.make({ fields: question }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { kind: "task" } },
  steps: (step) => ({ work: step.code({ endStates: ["done"], run: done }) }),
  lines: [
    { from: { event: "arrive" }, to: { step: "work" } },
    { from: { step: "work", endState: "done" }, to: { end: "done" } },
  ],
});

/** A parent whose sub-workflow step names `notInstalled`. */
export const delegateToMissing = Workflow.make({
  name: "delegateToMissing",
  task: TaskSchema.make({ fields: Schema.Struct({ name: Schema.String }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { kind: "task" } },
  steps: (step) => ({ hand: step.workflow({ workflow: notInstalled }) }),
  lines: [
    { from: { event: "arrive" }, to: { step: "hand" } },
    { from: { step: "hand", endState: "done" }, to: { end: "done" } },
  ],
});
