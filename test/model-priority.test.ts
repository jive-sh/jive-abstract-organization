import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { convexTest } from "convex-test"
import { componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { Schema } from "effect"
import { AgentRunner, TaskSchema, Workflow } from "@jive-sh/workflow-platform"
import { workflowAdmissionTables } from "../app/workflows/admission"
import { workflowFunctions } from "../app/workflows/functions"
import { resourceTables } from "../app/workflows/resources"
import { spendingLimitTables } from "../app/workflows/spending-limit"
import { legacyAgent } from "./legacy-agent"
import { PLAIN } from "./github-pipeline"

const model = { provider: "agentic", type: "generative-inference", permissions: ["generate"] }
const thinking = legacyAgent(Workflow.make({
  name: "thinking", task: TaskSchema.make({ fields: Schema.Struct({}) }),
  budgets: { agents: 3, cpu: 0 }, endStates: ["done"],
  events: { arrive: { kind: "task" } },
  resources: { primary: model, backup: model },
  steps: (step) => ({ think: step.code({
    endStates: ["done"], access: { services: [AgentRunner.AgentRunner], resources: ["primary", "backup"] },
    run: function* () { return { endState: "done" as const } },
  }) }),
  lines: [{ from: { event: "arrive" }, to: { step: "think" } }, { from: { step: "think", endState: "done" }, to: { end: "done" } }],
}))

test("competing takes of three queued tasks use two installed models and resume the waiting task on release", async () => {
  const path = fileURLToPath(new URL("../node_modules/@jive-sh/workflow-platform/component/", import.meta.url))
  const modules = Object.fromEntries([...new Bun.Glob("**/*.ts").scanSync(path)]
    .filter((file) => !file.endsWith(".test.ts")).map((file) => [`./component/${file}`, () => import(path + file)]))
  const t = convexTest(defineSchema({ ...resourceTables, ...workflowAdmissionTables, ...spendingLimitTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/workflows.ts": async () => workflowFunctions({
      workflowNames: ["thinking"], workflows: [thinking], components: componentsGeneric(),
      connectors: { organization: "acme", installed: [{ ...PLAIN, mount: "generator", identity: { system: "generator", name: "Generator", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" as const } } }] },
    }),
  })
  t.registerComponent("thinking", (await import(path + "schema.ts")).default, modules)
  const ids = ["account-one", "account-two"]
  t.registerComponent("generator", defineSchema({}), {
    "./connector/_generated/api.ts": async () => ({}),
    "./connector/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => [model] }),
      forOrganization: queryGeneric({ args: { organization: v.string() }, handler: (_ctx, { organization }) => organization === "acme" ? [{ connection: "installed" }] : [] }),
      allow: mutationGeneric({ args: { connection: v.string(), organization: v.string(), holder: v.string(), grants: v.array(v.any()) }, handler: () => null }),
    }),
    "./connector/inference.ts": async () => ({
      capacity: queryGeneric({
        args: { id: v.string(), connection: v.string(), caller: v.object({ holder: v.string(), organization: v.string() }) },
        handler: (_ctx, { id, connection, caller }) => ({ available: ids.includes(id) && connection === "installed" && caller.holder === "workflow:thinking" && caller.organization === "acme" }),
      }),
    }),
  })

  const workflow = thinking.name
  const mutation = (name: string) => makeFunctionReference<"mutation">(`workflows:${name}`)
  const query = (name: string) => makeFunctionReference<"query">(`workflows:${name}`)
  await t.action(makeFunctionReference<"action">("workflows:register"), {})
  for (const [i, resource] of ["primary", "backup"].entries()) {
    await t.mutation(mutation("bindResource"), { workflow, resource, connection: "generator:installed", instance: ids[i] })
  }
  const tasks = []
  for (let i = 0; i < 3; i++) tasks.push(await t.mutation(mutation("createTask"), { workflow, fields: {} }))
  const take = (worker: string) => t.mutation(mutation("take"), { worker, steps: [{ workflow, step: "think" }], modelPriority: true, leaseMs: 60_000 })
  const finish = (run: string) => t.mutation(mutation("complete"), { workflow, run, endState: "done" })
  const counts = () => t.query(query("counts"), { workflow })

  const takes = await Promise.all(["worker-a", "worker-b", "worker-c"].map(take))
  const primary = takes.find((taken) => taken?.modelResource === "primary")
  const backup = takes.find((taken) => taken?.modelResource === "backup")
  expect(takes.filter((taken) => taken === null)).toHaveLength(1)
  expect(primary).toMatchObject({ task: { id: tasks[0] }, resources: { primary: { instance: ids[0] } } })
  expect(backup).toMatchObject({ task: { id: tasks[1] }, resources: { backup: { instance: ids[1] } } })
  expect((await counts()).steps).toEqual([{ step: "think", modelPriority: ids, tasks: 2, blockedReason: "Waiting for model account capacity" }])
  expect((await t.query(query("task"), { workflow, task: tasks[2] })).stepRuns).toEqual([])

  await finish(backup.run)
  const resumed = await take("worker-c")
  expect(resumed).toMatchObject({ modelResource: "backup", task: { id: tasks[2] } })
  expect((await counts()).steps).toEqual([{ step: "think", modelPriority: ids, tasks: 2 }])
  await finish(primary.run)
  await finish(resumed.run)
  for (const task of tasks) expect((await t.query(query("task"), { workflow, task })).endedAs).toBe("done")
})
