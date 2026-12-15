import { afterEach, expect, setSystemTime, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { convexTest } from "convex-test"
import { makeFunctionReference } from "convex/server"
import type { OutsideFailure } from "@jive-sh/workflow-platform"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import schema from "./comments/convex/schema"

/**
 * A run an outside service failed, reported through the organization's `workers:fail` and its `workflows:fail`, under
 * convex-test with the workflow platform's real component: the component gets `outside`, so the task waits for the
 * service's `retryAt` and then keeps its place ahead of tasks that entered after it.
 */
const platformComponent = fileURLToPath(new URL("../node_modules/@jive-sh/workflow-platform/component/", import.meta.url))
const componentModules: Record<string, () => Promise<any>> = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(platformComponent)]
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => [`./component/${path}`, () => import(platformComponent + path)]),
)
const platformSchema = (await import(platformComponent + "schema.ts")).default
const appModules: Record<string, () => Promise<any>> = {
  "./convex/_generated/api.ts": async () => ({}),
  "./convex/schema.ts": () => import("./comments/convex/schema"),
  "./convex/workflows.ts": () => import("./comments/convex/workflows"),
  "./convex/workers.ts": () => import("./comments/convex/workers"),
}

const fn = {
  register: makeFunctionReference<"action">("workflows:register"),
  createTask: makeFunctionReference<"mutation">("workflows:createTask"),
  complete: makeFunctionReference<"mutation">("workflows:complete"),
  take: makeFunctionReference<"mutation">("workers:take"),
  fail: makeFunctionReference<"mutation">("workers:fail"),
}

const START = Date.parse("2026-12-14T09:00:00Z")
let now = START
/** Moves the clock `ms` on: the platform's engine reads it as `Date.now()`. */
const wait = (ms: number) => {
  now += ms
  setSystemTime(new Date(now))
}

afterEach(() => {
  now = START
  setSystemTime()
})

const HOUR = 60 * 60_000

test("an outside failure reaches the component: the task waits for the service's retry time, then keeps its place", async () => {
  setSystemTime(new Date(now))
  const t = convexTest(schema, appModules)
  for (const name of ["commentAnswering", "reviewing"]) t.registerComponent(name, platformSchema, componentModules)
  await t.action(fn.register, {})
  await t.finishAllScheduledFunctions(() => {})
  const reviewer = t.withIdentity({
    issuer: WORKER_ISSUER, subject: "device-1", organization: "acme", purpose: "work", device: "device-1", deviceName: "machine device-1", workflows: ["reviewing"],
  })
  const create = async (name: string) => {
    await t.mutation(fn.createTask, { workflow: "reviewing", fields: { name } })
    wait(1)
  }
  /** The name of the task `review` gives the worker now, and its run, or null when none may be taken. */
  const take = async (): Promise<{ readonly run: string; readonly name: string } | null> => {
    const taken = await reviewer.mutation(fn.take, { steps: [{ workflow: "reviewing", step: "review" }], leaseMs: 60_000 })
    return taken === null ? null : { run: taken.run, name: taken.task.fields.name }
  }

  await create("first")
  await create("second")
  await create("third")
  const first = (await take())!
  expect(first.name).toBe("first")
  const retryAt = now + 3 * HOUR
  const outside: OutsideFailure = { service: "claude", reason: "You've hit your weekly limit", retryAt }
  await reviewer.mutation(fn.fail, { workflow: "reviewing", run: first.run, error: "claude: You've hit your weekly limit", outside })

  // A failure of the step's own would wait at most 30 minutes; two hours on, the task still waits for the service.
  wait(2 * HOUR)
  const second = (await take())!
  expect(second.name).toBe("second")
  await t.mutation(fn.complete, { workflow: "reviewing", run: second.run, endState: "done" })

  wait(retryAt - now)
  expect((await take())?.name).toBe("first")
})
