import { expect, test } from "bun:test";
import { AgentRunner, TaskSchema, Workflow, resourceTables, spendingLimitTables, workflowAdmissionTables } from "@jive-sh/workflow-platform";
import { componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array, Option, Schema } from "effect";
import { workflowFunctions } from "../app/workflows/functions";
import { NULL } from "./callers";
import { PLAIN } from "./github-pipeline";
import { platformModules, platformSchema } from "./platform-component";

const model = { provider: "agentic", type: "generative-inference", permissions: ["generate"] };
const authored = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "thinking",
  task: TaskSchema.make({ fields: Schema.Struct({}) }),
  budgets: { agents: 3, cpu: 0 },
  endStates: ["done"],
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  resources: { primary: model, backup: model },
  steps: (step) => ({
    think: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, services: [AgentRunner.AgentRunner], resources: ["primary", "backup"] },
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "think" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "think", endState: "done" }, to: { end: "done" } },
  ],
});
/** An agent's step without a group of models, as a graph registered before there were groups. Platform 4 asks a newly made one for its group. */
const thinking = { ...authored, graph: { ...authored.graph, steps: authored.graph.steps.map((step) => ({ ...step, kind: "agent" as const })) } };

const Run = Schema.Struct({ run: Schema.String, modelResource: Schema.String });
const Counts = Schema.Struct({ steps: Schema.Unknown });

test("three workers that ask at once for three waiting tasks use the two models installed, and the third task goes on once one is free", async () => {
  const instances = ["account-one", "account-two"];
  const app = convexTest(defineSchema({ ...resourceTables, ...workflowAdmissionTables, ...spendingLimitTables }), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/workflows.ts": () =>
      Promise.resolve(
        workflowFunctions({
          workflowNames: ["thinking"],
          workflows: [thinking],
          components: componentsGeneric(),
          workerModelResources: {},
          otherUses: [],
          connectors: {
            organization: "acme",
            installed: [
              {
                ...PLAIN,
                mount: "generator",
                identity: { system: "generator", name: "Generator", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } },
              },
            ],
          },
        }),
      ),
  });
  app.registerComponent("thinking", platformSchema, platformModules);
  app.registerComponent("generator", defineSchema({}), {
    "./connector/_generated/api.ts": () => Promise.resolve({}),
    "./connector/connection.ts": () =>
      Promise.resolve({
        types: queryGeneric({ args: {}, handler: () => [model] }),
        forOrganization: queryGeneric({
          args: { organization: v.string() },
          handler: (_ctx, { organization }) => (organization === "acme" ? [{ connection: "installed" }] : []),
        }),
        allow: mutationGeneric({
          args: { connection: v.string(), organization: v.string(), holder: v.string(), grants: v.array(v.any()) },
          handler: () => NULL,
        }),
      }),
    "./connector/inference.ts": () =>
      Promise.resolve({
        capacity: queryGeneric({
          args: { id: v.string(), connection: v.string(), caller: v.object({ holder: v.string(), organization: v.string() }) },
          handler: (_ctx, { id, connection, caller }) => ({
            available: instances.includes(id) && connection === "installed" && caller.holder === "workflow:thinking" && caller.organization === "acme",
          }),
        }),
      }),
  });

  const workflow = thinking.name;
  const change = (name: string, args: object): Promise<unknown> => app.mutation(makeFunctionReference<"mutation">(`workflows:${name}`), { workflow, ...args });
  const read = (name: string, args: object): Promise<unknown> => app.query(makeFunctionReference<"query">(`workflows:${name}`), { workflow, ...args });
  await app.action(makeFunctionReference<"action">("workflows:register"), {});
  for (const [resource, instance] of Array.zip(["primary", "backup"], instances))
    await change("bindResource", { resource, connection: "generator:installed", instance });
  const tasks: Array<unknown> = [];
  for (const _ of [1, 2, 3]) tasks.push(await change("createTask", { fields: {} }));
  const take = (worker: string): Promise<unknown> =>
    app.mutation(makeFunctionReference<"mutation">("workflows:take"), { worker, steps: [{ workflow, step: "think" }], modelPriority: true, leaseMs: 60_000 });
  const finish = (run: string) => change("complete", { run, endState: "done" });
  const stepsOf = async () => Schema.decodeUnknownSync(Counts)(await read("counts", {})).steps;

  const takes = await Promise.all(["worker-a", "worker-b", "worker-c"].map(take));
  const using = (resource: string) =>
    Option.getOrThrow(
      Array.findFirst(takes, (taken) => Option.exists(Schema.decodeUnknownOption(Run)(taken), ({ modelResource }) => modelResource === resource)),
    );
  const [primary, backup] = [using("primary"), using("backup")];
  expect(takes.filter((taken) => Option.isNone(Schema.decodeUnknownOption(Run)(taken)))).toEqual([NULL]);
  expect(primary).toMatchObject({ task: { id: tasks[0] }, resources: { primary: { instance: "account-one" } } });
  expect(backup).toMatchObject({ task: { id: tasks[1] }, resources: { backup: { instance: "account-two" } } });
  expect(await stepsOf()).toEqual([{ step: "think", modelPriority: instances, tasks: 2, blockedReason: "Waiting for model account capacity" }]);
  expect(await read("task", { task: tasks[2] })).toMatchObject({ stepRuns: [] });

  const runOf = (taken: unknown): string => Schema.decodeUnknownSync(Run)(taken).run;
  await finish(runOf(backup));
  const resumed = await take("worker-c");
  expect(resumed).toMatchObject({ modelResource: "backup", task: { id: tasks[2] } });
  expect(await stepsOf()).toEqual([{ step: "think", modelPriority: instances, tasks: 2 }]);
  await finish(runOf(primary));
  await finish(runOf(resumed));
  for (const task of tasks) expect(await read("task", { task })).toMatchObject({ endedAs: "done" });
});
