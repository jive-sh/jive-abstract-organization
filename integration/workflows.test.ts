import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { ConvexHttpClient } from "convex/browser"
import { makeFunctionReference } from "convex/server"

/**
 * An organization's workflows on a real Convex backend, local and anonymous, on ports of its own: `installWorkflows`
 * installs each listed workflow's component in `convex.config.ts`, and `workflowFunctions` makes the internal functions
 * over them. Run by hand with `bun run test:integration`: this package's pipeline only publishes it, and runs no backend.
 */
setDefaultTimeout(180_000)
const directory = import.meta.dir
const home = resolve(directory, "../.home")
const url = "http://127.0.0.1:3260"
const environment = {
  PATH: process.env.PATH ?? "", HOME: home, TMPDIR: resolve(home, "tmp"), CONVEX_TMPDIR: resolve(home, "tmp"), CONVEX_AGENT_MODE: "anonymous",
}
const convex = resolve(directory, "../node_modules/.bin/convex")
let backend: ReturnType<typeof Bun.spawn> | undefined
let adminKey = ""

beforeAll(async () => {
  // A backend keeps its data between runs, so each run starts from none.
  rmSync(resolve(directory, ".convex"), { recursive: true, force: true })
  mkdirSync(resolve(home, "tmp"), { recursive: true })
  // A log of this run's own: an earlier one's "ready" would start the tests before the backend.
  const logPath = resolve(home, `workflows-${Date.now()}.log`)
  writeFileSync(logPath, "")
  const log = Bun.file(logPath)
  backend = Bun.spawn([convex, "dev", "--local-cloud-port", "3260", "--local-site-port", "3261", "--typecheck", "disable", "--tail-logs", "disable"], {
    cwd: directory, env: environment, stdout: log, stderr: log,
  })
  const config = resolve(directory, ".convex/local/default/config.json")
  for (let tries = 0; tries < 80; tries += 1) {
    if ((await Bun.file(logPath).text().catch(() => "")).includes("Convex functions ready")) break
    await Bun.sleep(2_000)
  }
  expect(await Bun.file(logPath).text()).toContain("Convex functions ready")
  expect(existsSync(config)).toBe(true)
  adminKey = ((await Bun.file(config).json()) as { adminKey: string }).adminKey
})

afterAll(async () => {
  backend?.kill("SIGINT")
  await backend?.exited
})

const withKey = () => {
  const client = new ConvexHttpClient(url)
  // Not in the client's public types; convex 1.51's browser/http_client.ts has it.
  ;(client as unknown as { setAdminAuth(key: string): void }).setAdminAuth(adminKey)
  return client
}
const action = (name: string) => makeFunctionReference<"action">(`workflows:${name}`)
const mutation = (name: string) => makeFunctionReference<"mutation">(`workflows:${name}`)
const query = (name: string) => makeFunctionReference<"query">(`workflows:${name}`)

test("nobody without the deployment's key calls any function over the organization's workflows", async () => {
  for (const name of ["register", "createTask", "take", "complete", "installedWorkflows", "budgets", "task", "spendingLimit", "recordSpendingReading"]) {
    for (const call of [
      () => new ConvexHttpClient(url).query(query(name), {}),
      () => new ConvexHttpClient(url).mutation(mutation(name), {}),
      () => new ConvexHttpClient(url).action(action(name), {}),
    ]) await expect(call()).rejects.toThrow("Could not find public function")
  }
})

test("each listed workflow is installed once, registered, and given out oldest first across them", async () => {
  await withKey().action(action("register"), {})
  const installed = (await withKey().query(query("installedWorkflows"), {})) as ReadonlyArray<{ name: string; registered: { version: number } | null }>
  expect(installed.map((row) => ({ name: row.name, registered: row.registered !== null }))).toEqual([
    { name: "first", registered: true },
    { name: "second", registered: true },
  ])
  const older = await withKey().mutation(mutation("createTask"), { workflow: "second", fields: { name: "older" } })
  await withKey().mutation(mutation("createTask"), { workflow: "first", fields: { name: "newer" } })
  const steps = [{ workflow: "first", step: "work" }, { workflow: "second", step: "work" }]
  const taken = (await withKey().mutation(mutation("take"), { worker: "w", steps, leaseMs: 60_000 })) as { workflow: string; run: string; task: { id: string } }
  expect({ workflow: taken.workflow, task: taken.task.id }).toEqual({ workflow: "second", task: older })
  await withKey().mutation(mutation("complete"), { workflow: "second", run: taken.run, endState: "done" })
  const next = (await withKey().mutation(mutation("take"), { worker: "w", steps, leaseMs: 60_000 })) as { workflow: string }
  expect(next.workflow).toBe("first")
})

test("a task's fields are checked against its workflow's task schema", async () => {
  await expect(withKey().mutation(mutation("createTask"), { workflow: "first", fields: { name: 7 } })).rejects.toThrow("fields of a first task are invalid")
})

test("the spending limit's readings are kept on the backend, a failed read beside the last good one", async () => {
  expect(await withKey().query(query("spendingLimit"), {})).toEqual({ limit: null, reading: null, failedSince: null, holds: false })
  await withKey().mutation(mutation("recordSpendingReading"), { read: { kind: "read", reading: { used: 42, readAt: 10, resetsAt: 99 } } })
  await withKey().mutation(mutation("recordSpendingReading"), { read: { kind: "failed", failure: { error: "the usage endpoint answered 500", at: 20 } } })
  expect(await withKey().query(query("spendingLimit"), {})).toEqual({
    limit: null,
    reading: { used: 42, readAt: 10, resetsAt: 99 },
    failedSince: { error: "the usage endpoint answered 500", at: 20 },
    holds: false,
  })
})
