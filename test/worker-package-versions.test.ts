import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import { convexTest } from "convex-test"
import { componentsGeneric, internalQueryGeneric, makeFunctionReference, type GenericSchema, type SchemaDefinition } from "convex/server"
import { v } from "convex/values"
import { Option, Schema } from "effect"
import { WORKER_ACCESS_DEFAULTS, workerFunctions, WORKER_ISSUER, type WorkerAccessInput } from "../app/worker-access"
import { workflowFunctions } from "../app/workflows/functions"
import schema from "./comments/convex/schema"
import { commentAnswering, reviewing } from "./comments/definitions"
import { workflowReferences } from "./workflow-references"

const path = fileURLToPath(new URL("../node_modules/@jive-sh/workflow-platform/component/", import.meta.url))
const modules = Object.fromEntries([...new Bun.Glob("**/*.ts").scanSync(path)]
  .filter((file) => !file.endsWith(".test.ts")).map((file) => [`./component/${file}`, () => import(path + file)]))
const { default: platformSchema }: { readonly default: SchemaDefinition<GenericSchema, boolean> } = await import(path + "schema.ts")
const source = { name: "review-package", version: "1.0.0" }
const review = { workflow: reviewing.name, step: "review" }
const tally = { workflow: commentAnswering.name, step: "tally" }
const offer = { steps: [review], leaseMs: 60_000 }
const exact = { reviewing: source.version }
const take = makeFunctionReference<"mutation">("workers:take")
const create = makeFunctionReference<"mutation">("workflows:createTask")
const identity = {
  issuer: WORKER_ISSUER, subject: "device", organization: "acme", purpose: "work", device: "device", deviceName: "machine",
  workflows: [review.workflow, tally.workflow],
}

async function fixture(requirePackageVersionFor = [review.workflow]) {
  const reads: string[] = []
  const access: WorkerAccessInput = {
    ...WORKER_ACCESS_DEFAULTS, organization: identity.organization, module: "workers", requirePackageVersionFor, maybeWorkerScopedPool: Option.none(), workflows: workflowReferences,
  }
  const workflows = workflowFunctions({
    workflowNames: identity.workflows, workflows: [{ ...reviewing, package: Option.some(source) }, commentAnswering],
    components: componentsGeneric(), connectors: { organization: identity.organization, installed: [] },
  })
  const app = convexTest(schema, {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/workers.ts": async () => workerFunctions(access),
    "./convex/workflows.ts": async () => ({
      ...workflows,
      registered: workflows.workflow,
      workflow: internalQueryGeneric({
        args: { workflow: v.string() },
        handler: (ctx, args) => {
          reads.push(args.workflow)
          return ctx.runQuery(makeFunctionReference<"query">("workflows:registered"), args)
        },
      }),
    }),
  })
  const component = app.registerComponent<ComponentApi>(review.workflow, platformSchema, modules)
  const comments = app.registerComponent<ComponentApi>(tally.workflow, platformSchema, modules)
  await app.action(makeFunctionReference<"action">("workflows:register"), {})
  await app.finishAllScheduledFunctions(() => {})
  const task = await app.mutation(create, { workflow: review.workflow, fields: { name: "queued" } })
  const worker = app.withIdentity(identity)
  const runs = () => app.run((ctx) => ctx.db.query("workerRuns").collect())
  return { app, component, comments, worker, task, reads, runs }
}

test("only the exact registered package version can start a run, and a refusal leaves the task queued", async () => {
  const { app, worker, task, runs } = await fixture()
  const registered = Schema.decodeUnknownSync(Schema.Struct({ version: Schema.String, package: Schema.Unknown }))(await app.query(makeFunctionReference<"query">("workflows:workflow"), { workflow: review.workflow }))
  expect(registered.package).toEqual(source)
  expect(await worker.mutation(take, offer)).toBeNull()
  for (const packageVersions of [{}, { [source.name]: source.version }, { reviewing: registered.version }, { reviewing: "0.9.0" }, { reviewing: "1.0.1" }]) {
    expect(await worker.mutation(take, { ...offer, packageVersions })).toBeNull()
  }
  expect(await runs()).toEqual([])
  expect(await app.query(makeFunctionReference<"query">("workflows:task"), { workflow: review.workflow, task })).toMatchObject({ stepRuns: [] })
  const taken: unknown = await worker.mutation(take, { ...offer, packageVersions: exact, worker: "someone-else" })
  const { run } = Schema.decodeUnknownSync(Schema.Struct({ run: Schema.String }))(taken)
  expect(taken).toMatchObject({ ...review, task: { id: task } })
  expect(await runs()).toMatchObject([{ device: identity.device, run, task }])
})

test("a take sees a changed registration in the same transaction, including removal of provenance", async () => {
  const { worker, component, task } = await fixture()
  const next = { ...source, version: "2.0.0" }
  const taken = await worker.run(async (ctx) => {
    await ctx.runMutation(component.workflows.register, { graph: reviewing.graph })
    expect(await ctx.runMutation(take, { ...offer, packageVersions: exact })).toBeNull()
    await ctx.runMutation(component.workflows.register, { graph: reviewing.graph, package: next })
    expect(await ctx.runMutation(take, { ...offer, packageVersions: exact })).toBeNull()
    return ctx.runMutation(take, { ...offer, packageVersions: { reviewing: next.version } })
  })
  expect(taken).toMatchObject({ ...review, task: { id: task } })
})

test("mixed offers keep unrestricted work for old and new workers and read each requested gated workflow once", async () => {
  const { app, worker, task, reads } = await fixture([review.workflow, "unrequested"])
  const mixed = { ...offer, steps: [review, review, tally] }
  for (const request of [mixed, { ...mixed, packageVersions: { reviewing: "old", commentAnswering: "unrelated", unrequested: "extra" } }]) {
    const id = await app.mutation(create, { workflow: tally.workflow, fields: { source: "workflow-diagram", comment: "one", event: "comment" } })
    expect(await worker.mutation(take, request)).toMatchObject({ ...tally, task: { id } })
  }
  expect(reads).toEqual([review.workflow])
  expect(await worker.mutation(take, { ...offer, packageVersions: exact })).toMatchObject({ task: { id: task } })
})

test("two version checks in one request admit only the workflow with a matching package", async () => {
  const { app, comments, worker, task, reads } = await fixture(identity.workflows)
  await app.mutation(comments.workflows.register, { graph: commentAnswering.graph, package: { name: "comment-package", version: "2.0.0" } })
  const request = { ...offer, steps: [review, tally], packageVersions: { reviewing: "2.0.0", commentAnswering: "2.0.0" } }
  const id = await app.mutation(create, { workflow: tally.workflow, fields: { source: "workflow-diagram", comment: "two", event: "comment" } })
  expect(await worker.mutation(take, request)).toMatchObject({ ...tally, task: { id } })
  expect(reads).toEqual([review.workflow, tally.workflow])
  expect(await worker.mutation(take, { ...request, packageVersions: exact })).toMatchObject({ ...review, task: { id: task } })
})

test("a request checks every authorization and lease before looking up even an allowed workflow", async () => {
  const { app, reads, runs } = await fixture([review.workflow, tally.workflow])
  const request = { ...offer, steps: [review, tally], packageVersions: exact }
  for (const change of [{ workflows: [review.workflow] }, { purpose: "intake" }, { organization: "other" }]) {
    await expect(app.withIdentity({ ...identity, ...change }).mutation(take, request)).rejects.toThrow("This worker's token doesn't allow this.")
  }
  await expect(app.withIdentity(identity).mutation(take, { ...request, leaseMs: 1 })).rejects.toThrow("a lease")
  expect(await app.withIdentity({ ...identity, device: "compute:forged" }).mutation(take, request)).toBeNull()
  expect(reads).toEqual([])
  expect(await runs()).toEqual([])
})

test("an empty opt-in list leaves legacy claims unchanged without reading registration", async () => {
  const { worker, task, reads } = await fixture([])
  expect(await worker.mutation(take, offer)).toMatchObject({ task: { id: task } })
  expect(reads).toEqual([])
})
