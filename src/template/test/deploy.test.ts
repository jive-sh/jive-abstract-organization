import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { BunServices } from "@effect/platform-bun"
import { Effect, pipe, Redacted } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { makeFunctionReference } from "convex/server"
import { ConvexCliDeployer } from "jive-abstract-organization"
import { newClient, url } from "./harness"

// A real deploy runs the Convex CLI twice on a machine that queues commands behind a CPU limit.
setDefaultTimeout(180_000)

describe("organization deploy to a self-hosted server (the local backend)", () => {
  /**
   * The push `jive-organization cicd deploy` makes once Jive has handed over a self-hosted server's address and admin
   * key, with only the variables a deploy job has: no stray `CONVEX_*` one, and `.env.local` left as it was.
   */
  test("the deploy pushes the app and registers its workflows, and no one without the deployment's key or a token the server trusts can call any of it", async () => {
    const config = (await Bun.file(new URL("../.convex/local/default/config.json", import.meta.url)).json()) as { adminKey: string }
    const envBefore = await Bun.file(new URL("../.env.local", import.meta.url)).text()
    await Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          const deployer = new ConvexCliDeployer({
            spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            convex: fileURLToPath(new URL("../node_modules/.bin/convex", import.meta.url)),
            cwd: fileURLToPath(new URL("..", import.meta.url)),
            base: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
          })
          yield* Effect.gen(() => deployer.deploy({ hosting: "selfHosted", url, adminKey: Redacted.make(config.adminKey) }, { organization: "example-jive-organization", githubOwner: { id: "1", login: "example-gh" }, bindings: [] }))
        }),
        Effect.provide(BunServices.layer),
      ),
    )
    // Every function over the organization's workflows: nobody without the deployment's key reaches any.
    const names = [
      "register", "registerOne", "remove", "setBudgets", "bindResource", "unbindResource", "unboundResources", "resourceRequirements", "createTask", "timerTurnDue", "moveToFront",
      "requeueTask", "setTaskFields", "task", "counts", "installedWorkflows", "tasksAt", "stepStats", "workflow", "budgets", "spendingLimit", "recordSpendingReading", "take", "complete",
      "findTasks", "prune", "stepRuns", "fail", "heartbeat", "startSubWorkflowTasks", "subWorkflowTaskEnded", "sweepSubWorkflowTasks",
    ]
    for (const name of names) {
      const path = `workflows:${name}`
      for (const call of [
        () => newClient().query(makeFunctionReference<"query">(path), {}),
        () => newClient().mutation(makeFunctionReference<"mutation">(path), {}),
        () => newClient().action(makeFunctionReference<"action">(path), {}),
      ]) await expect(call()).rejects.toThrow("Could not find public function")
    }
    // These public reads must authenticate the member before looking up even an unknown workflow.
    const workflow = "missing"
    for (const { name, args } of [
      { name: "workflow", args: { workflow } },
      { name: "counts", args: { workflow } },
      { name: "taskIds", args: { workflow, paginationOpts: { numItems: 1, cursor: null } } },
      { name: "task", args: { workflow, task: "t1" } },
    ]) {
      await expect(newClient().query(makeFunctionReference<"query">(`workflowView:${name}`), args))
        .rejects.toMatchObject({ data: { tag: "WorkflowAccessRefused" } })
    }
    for (const name of ["connections", "serverEnvironment"]) {
      await expect(newClient().query(makeFunctionReference<"query">(`connectors:${name}`), {})).rejects.toThrow("Could not find public function")
    }
    // The CI gate's functions are public, and answer a caller with no token only that it may not.
    expect(await newClient().query(makeFunctionReference<"query">("connectors:caller"), {})).toMatchObject({ status: "refused" })
    expect(await newClient().action(makeFunctionReference<"action">("connectors:call"), { connection: "x:1", module: "repositories", function: "get" })).toMatchObject({ status: "refused" })
    expect(await Bun.file(new URL("../.env.local", import.meta.url)).text()).toBe(envBefore)
  })
})
