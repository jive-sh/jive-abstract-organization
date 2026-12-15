import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { convexTest } from "convex-test"
import { componentsGeneric, defineSchema, defineTable, internalQueryGeneric, makeFunctionReference, mutationGeneric } from "convex/server"
import { v, type Value } from "convex/values"
import { Schema } from "effect"
import { manualEntryQueue, TaskSchema, Workflow } from "@jive-sh/workflow-platform"
import { issuerMembership } from "../app/ssh/membership"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { workflowAdmissionTables } from "../app/workflows/admission"
import { workflowFunctions, workflowInstallation } from "../app/workflows/functions"
import { resourceTables } from "../app/workflows/resources"
import { taskOperatorFunctions, taskOperatorTables, type TaskWritePolicy } from "../app/workflows/task-operator"

const organization = "acme"
const organizationId = "org-42"
const deployment = "https://acme-123.convex.cloud"
const membershipCheck = "M".repeat(43)
const release = Workflow.make({
  name: "release",
  task: TaskSchema.make({ fields: Schema.Struct({ version: Schema.String }) }),
  budgets: { agents: 0, cpu: 1 },
  endStates: ["done"],
  events: { arrive: { kind: "task" }, submitted: { kind: "request" } },
  steps: (step) => ({
    build: step.code({ endStates: ["ready"], run: function* () { return { endState: "ready" as const } } }),
    review: step.code({ endStates: ["done"], run: function* () { return { endState: "done" as const } } }),
  }),
  lines: [
    { from: { event: "arrive" }, to: { step: "build" } },
    { from: { event: "submitted" }, to: { step: "build" } },
    { from: { step: "build", endState: "ready" }, to: { step: "review" } },
    { from: { step: "review", endState: "done" }, to: { end: "done" } },
  ],
})
const workflow = release.name
const create = { _tag: "Create", workflow, fields: { version: "1.2.3" } }
const move = (task: string) => ({ _tag: "MoveTo", workflow, task, step: "review" })
const support = (operation: string) => ({ _tag: "Support", operation })
const writeTask = makeFunctionReference<"action">("workflows:writeTask")
const applyTaskWrite = makeFunctionReference<"mutation">("workflows:applyTaskWrite")
const allowed = makeFunctionReference<"query", { organizationId: string; account: string; operation: string }, boolean>("fixture:allowed")
const grant = { organizationId: v.string(), account: v.string(), operation: v.string() }
const refused = { status: "refused" }
const unsupported = { status: "unsupported" }

async function fixture(options: {
  noIssuer?: boolean; disabled?: boolean; createOnly?: boolean; policyFailure?: boolean; moveReply?: Value
} = {}) {
  const path = fileURLToPath(new URL("../node_modules/@jive-sh/workflow-platform/component/", import.meta.url))
  const modules = Object.fromEntries([...new Bun.Glob("**/*.ts").scanSync(path)]
    .filter((file) => !file.endsWith(".test.ts")).map((file) => [`./component/${file}`, () => import(path + file)]))
  const { moveReply } = options
  if (moveReply !== undefined) {
    modules["./component/tasks.ts"] = async () => ({
      ...await import(path + "tasks.ts"),
      moveTo: mutationGeneric({
        args: { workflow: v.string(), task: v.id("tasks"), step: v.string() },
        handler: () => moveReply,
      }),
    })
  }
  const installation = {
    workflowNames: [workflow], workflows: [release], components: componentsGeneric(),
    connectors: { organization, installed: [] },
  }
  const identity = {
    issuer: WORKER_ISSUER, subject: "account", organization, organizationId, role: "owner", deployment,
    membershipCheck, membershipExpiresAt: Date.now() + 60_000,
  }
  const environment = { JIVE_ORGANIZATION_ID: organizationId, CONVEX_CLOUD_URL: deployment }
  const state = {
    nonces: [] as string[], decisions: [] as string[], revokeAt: Infinity,
    onCheck: async (_number: number) => {},
  }
  const membership = issuerMembership({
    readDeployment: () => environment.CONVEX_CLOUD_URL,
    request: async (url, init) => {
      const body = JSON.parse(String(init?.body))
      const { membershipCheck: reference, ...claim } = body.args[0]
      if (String(url) !== WORKER_ISSUER + "/api/mutation" || body.path !== "organizations:currentMember" ||
          new Headers(init?.headers).has("authorization") || reference !== membershipCheck) return Response.error()
      state.nonces.push(claim.nonce)
      await state.onCheck(state.nonces.length)
      return Response.json({ status: "success", value: state.nonces.length >= state.revokeAt ? null : claim })
    },
  })
  // Only this fixture chooses owners. Its grants are read in the actual task transaction.
  const ownerOnly: NonNullable<TaskWritePolicy["Create"]> = async (input) => {
    state.decisions.push(input.write._tag)
    if (options.policyFailure) throw new Error("private policy diagnostic")
    return input.role === "owner" && input.organization === organization && input.write.workflow === workflow &&
      input.runQuery(allowed, { organizationId: input.organizationId, account: input.account, operation: input.write._tag })
  }
  const policy = options.disabled ? undefined : { Create: ownerOnly, ...(options.createOnly ? {} : { MoveTo: ownerOnly }) }
  const operator = taskOperatorFunctions({
    ...installation, environment, membership: options.noIssuer ? undefined : membership, policy,
  })
  const app = convexTest(defineSchema({
    ...resourceTables, ...workflowAdmissionTables, ...taskOperatorTables, fixtureGrants: defineTable(grant),
  }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/workflows.ts": async () => ({ ...workflowFunctions(installation), ...operator }),
    "./convex/fixture.ts": async () => ({
      allowed: internalQueryGeneric({
        args: grant, returns: v.boolean(),
        handler: async (ctx, args) => (await ctx.db.query("fixtureGrants").collect()).some((row) =>
          row.account === args.account && row.organizationId === args.organizationId && row.operation === args.operation),
      }),
    }),
  })
  app.registerComponent(workflow, (await import(path + "schema.ts")).default, modules)
  await app.action(makeFunctionReference<"action">("workflows:register"), {})
  const owner = app.withIdentity(identity)
  const { component } = workflowInstallation(installation).installed(workflow)
  const write = (request: unknown) => owner.action(writeTask, { request })
  const grantOperation = (operation: keyof TaskWritePolicy) => app.run((ctx) =>
    ctx.db.insert("fixtureGrants", { organizationId, account: identity.subject, operation }))
  return {
    app, owner, identity, state, operator, write, environment, grant: grantOperation,
    notes: (task: string) => app.query(component.tasks.notes, { task }),
    checks: () => app.run((ctx) => ctx.db.query("workflowTaskChecks").collect()),
    ids: async () => (await app.query(component.tasks.ids, { workflow, paginationOpts: { cursor: null, numItems: 10 } })).page,
    read: (task: string) => app.query(makeFunctionReference<"query">("workflows:task"), { workflow, task }),
    async createTask() {
      await grantOperation("Create")
      const result = await write(create)
      expect(result).toEqual({ status: "ok", value: expect.any(String) })
      if (typeof result.value !== "string") throw new Error("Missing task ID")
      return result.value
    },
  }
}

test("only the action is public, and a probe checks membership without a grant decision or a write", async () => {
  const f = await fixture({ createOnly: true })
  expect(f.operator.writeTask.isPublic).toBe(true)
  expect(f.operator.writeTask.isAction).toBe(true)
  expect(f.operator.recordTaskCheck.isInternal).toBe(true)
  expect(f.operator.applyTaskWrite.isInternal).toBe(true)
  expect(await f.write(support("Create"))).toEqual({ status: "supported", version: 1, operation: "Create" })
  expect(new Set(f.state.nonces).size).toBe(2)
  expect(await f.write(support("MoveTo"))).toEqual(unsupported)
  expect(await f.write(support("Requeue"))).toEqual(unsupported)
  expect(await f.write(move("unknown"))).toEqual(unsupported)
  expect(await f.write({ ...support("Create"), account: "other" })).toEqual(refused)
  expect(f.state.decisions).toEqual([])
  expect(await f.checks()).toEqual([])
  expect(await f.ids()).toEqual([])
  f.state.revokeAt = f.state.nonces.length + 2
  expect(await f.write(support("Create"))).toEqual(refused)
})

test("missing issuer, tenant binding or operation policy leaves even owners unsupported", async () => {
  for (const options of [{ disabled: true }, { noIssuer: true }, {}]) {
    const f = await fixture(options)
    if (!options.disabled && !options.noIssuer) f.environment.JIVE_ORGANIZATION_ID = ""
    for (const request of [support("Create"), support("MoveTo"), create, move("unknown")]) {
      expect(await f.write(request)).toEqual(unsupported)
    }
    expect(await f.checks()).toEqual([])
    expect(f.state.decisions).toEqual([])
    expect(await f.ids()).toEqual([])
  }
})

test("no job, worker, foreign or unbound session, or forged command can supply authority", async () => {
  const f = await fixture()
  await f.grant("Create")
  expect(await f.app.action(writeTask, { request: create })).toEqual(refused)
  for (const change of [
    { issuer: "https://token.actions.githubusercontent.com" }, { purpose: "work" }, { device: "worker" },
    { organization: "elsewhere" }, { organizationId: "elsewhere" }, { deployment: "https://other-123.convex.cloud" },
    { membershipCheck: "unbound" }, { membershipExpiresAt: Date.now() }, { role: "former" },
  ]) {
    const caller = f.app.withIdentity({ ...f.identity, ...change })
    for (const request of [support("Create"), create]) expect(await caller.action(writeTask, { request })).toEqual(refused)
  }
  for (const request of [
    { ...create, account: "other" }, { ...create, role: "owner" }, { ...create, membershipCheck },
    { ...create, requestId: "forged" }, { ...create, operation: "MoveTo" }, { ...create, fields: [] },
    { ...move("unknown"), queue: "chosen" }, { _tag: "Requeue", workflow },
  ]) expect(await f.write(request)).toEqual(refused)
  expect(await f.checks()).toEqual([])
  expect(f.state.decisions).toEqual([])
  expect(await f.ids()).toEqual([])
})

test("only the current policy for this person and operation can authorize even an unchanged move", async () => {
  const f = await fixture()
  expect(await f.write(support("MoveTo"))).toEqual({ status: "supported", version: 1, operation: "MoveTo" })
  expect(await f.write(create)).toEqual(refused)
  const task = await f.createTask()
  const before = await f.read(task)
  expect(await f.write(move(task))).toEqual(refused)
  expect(await f.read(task)).toEqual(before)
  const id = await f.grant("MoveTo")
  for (const change of [{ role: "member" }, { subject: "another" }]) {
    const other = f.app.withIdentity({ ...f.identity, ...change })
    expect(await other.action(writeTask, { request: create })).toEqual(refused)
    expect(await other.action(writeTask, { request: move(task) })).toEqual(refused)
  }
  expect(await f.write(move(task))).toEqual({ status: "ok", value: null })
  const moved = await f.read(task)
  expect(moved).toMatchObject({
    fields: create.fields, places: [{ startedBy: "arrive", place: "line:step.build.ready>step.review" }], stepRuns: [],
  })
  await f.app.run((ctx) => ctx.db.delete(id))
  expect(await f.write(move(task))).toEqual(refused)
  expect(await f.read(task)).toEqual(moved)
  expect(await f.ids()).toEqual([task])
})

test("a check belongs to one request and one signed session, and cannot be consumed twice", async () => {
  const f = await fixture()
  await f.grant("Create")
  expect(await f.owner.mutation(applyTaskWrite, { request: create })).toEqual(refused)
  const result = await f.owner.action(async (ctx) => {
    const first = await ctx.runAction(writeTask, { request: create })
    const again = await ctx.runMutation(applyTaskWrite, { request: create })
    return { first, again }
  })
  expect(result.first).toEqual({ status: "ok", value: expect.any(String) })
  expect(result.again).toEqual(refused)
  expect(await f.owner.mutation(applyTaskWrite, { request: create })).toEqual(refused)
  const checks = await f.checks()
  expect(checks).toHaveLength(1)
  expect(checks[0]).toMatchObject({
    consumed: true, operation: "Create", requestId: expect.any(String), requestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    session: { account: f.identity.subject, organization, organizationId, deployment, role: "owner",
      expiresAt: f.identity.membershipExpiresAt, sessionHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
  })
  expect(JSON.stringify(checks)).not.toContain(membershipCheck)
  expect(JSON.stringify(checks)).not.toContain(create.fields.version)
  expect(f.state.decisions).toEqual(["Create"])
  expect(await f.ids()).toEqual([result.first.value])
})

test("a change to the recorded session, expiry, deployment or command fails inside the task transaction", async () => {
  const f = await fixture()
  await f.grant("Create")
  const changes = [
    { session: { account: "another" } }, { session: { role: "member" as const } },
    { session: { organization: "other" } }, { session: { organizationId: "other" } },
    { session: { deployment: "https://other-123.convex.cloud" } }, { session: { sessionHash: "0".repeat(64) } },
    { session: { expiresAt: Date.now() - 1 } }, { session: { expiresAt: f.identity.membershipExpiresAt + 1 } },
    { operation: "MoveTo" as const }, { requestHash: "0".repeat(64) }, { requestId: "another" }, { consumed: true },
  ]
  for (const change of changes) {
    let changed = false
    const during = f.state.nonces.length + 2
    f.state.onCheck = async (number) => {
      if (number !== during) return
      await f.app.run(async (ctx) => {
        const row = await ctx.db.query("workflowTaskChecks").order("desc").first()
        if (!row || row.consumed) throw new Error("Missing unspent task check")
        const { session, ...other } = change
        await ctx.db.patch(row._id, session ? { session: { ...row.session, ...session } } : other)
      })
      changed = true
    }
    expect(await f.write(create)).toEqual(refused)
    expect(changed).toBe(true)
    expect(f.state.nonces).toHaveLength(during + 1)
  }
  expect(f.state.decisions).toEqual([])
  expect(await f.ids()).toEqual([])
})

test("revocation before dispatch prevents the write, and a lost final check never repeats a committed creation", async () => {
  for (const revokeAt of [1, 2, 3]) {
    const f = await fixture()
    await f.grant("Create")
    f.state.revokeAt = revokeAt
    const result = await f.write(create)
    expect(result).toEqual(revokeAt === 3 ? { status: "unavailable" } : refused)
    expect(await f.ids()).toHaveLength(revokeAt === 3 ? 1 : 0)
    expect(f.state.decisions).toEqual(revokeAt === 3 ? ["Create"] : [])
    expect(new Set(f.state.nonces).size).toBe(revokeAt)
    expect(await f.write(create)).toEqual(refused)
    expect(await f.ids()).toHaveLength(revokeAt === 3 ? 1 : 0)
  }
})

test("a failed pre-dispatch confirmation closes the check even for another call in the same request", async () => {
  const f = await fixture()
  await f.grant("Create")
  f.state.revokeAt = 2
  const result = await f.owner.action(async (ctx) => {
    const denied = await ctx.runAction(writeTask, { request: create })
    const replay = await ctx.runMutation(applyTaskWrite, { request: create })
    return { denied, replay }
  })
  expect(result).toEqual({ denied: refused, replay: refused })
  expect((await f.checks()).map((row) => row.consumed)).toEqual([true])
  expect(f.state.nonces).toHaveLength(2)
  expect(f.state.decisions).toEqual([])
  expect(await f.ids()).toEqual([])
})

test("withdrawal of a grant after the issuer check takes effect before the task mutation", async () => {
  const f = await fixture()
  const id = await f.grant("Create")
  f.state.onCheck = async (number) => {
    if (number === 2) await f.app.run((ctx) => ctx.db.delete(id))
  }
  expect(await f.write(create)).toEqual(refused)
  expect(f.state.decisions).toEqual(["Create"])
  expect(await f.ids()).toEqual([])
})

test("an unavailable operation policy cannot leak diagnostics or trigger another attempt", async () => {
  const f = await fixture({ policyFailure: true })
  await f.grant("Create")
  expect(await f.write(create)).toEqual({ status: "unavailable" })
  expect(f.state.decisions).toEqual(["Create"])
  expect((await f.checks()).map((row) => row.consumed)).toEqual([true])
  expect(await f.ids()).toEqual([])
})

test("paused and invalid writes leave the task unchanged, including moves to a step with two inputs", async () => {
  const f = await fixture()
  const task = await f.createTask()
  await f.grant("MoveTo")
  const before = await f.read(task)
  expect(await f.write({ ...create, fields: { version: 3 } })).toEqual(refused)
  expect(await f.write({ ...create, event: "timer" })).toEqual(refused)
  expect(await f.write({ ...move(task), step: "missing" })).toEqual(refused)
  await f.app.run((ctx) => ctx.db.insert("workflowAdmission", { paused: true }))
  expect(await f.write(create)).toEqual(refused)
  expect(await f.write(move(task))).toEqual(refused)
  expect(await f.write({ ...move(task), step: "build" })).toEqual(refused)
  expect(await f.read(task)).toEqual(before)
})

test("an owner can move to a step with two inputs without replaying either event", async () => {
  const f = await fixture()
  const task = await f.createTask()
  await f.grant("MoveTo")
  expect(await f.write(move(task))).toEqual({ status: "ok", value: null })
  const destination = { ...move(task), step: "build" }
  expect(await f.write(destination)).toEqual({ status: "ok", value: null })
  const moved = await f.read(task)
  expect(moved.places).toEqual([{ startedBy: "arrive", place: manualEntryQueue("build").place }])
  expect(moved.fields).toEqual(create.fields)
  expect(moved.stepRuns).toEqual([])
  const notes = await f.notes(task)
  expect(await f.write(destination)).toEqual({ status: "ok", value: null })
  expect(await f.read(task)).toEqual(moved)
  expect(await f.notes(task)).toEqual(notes)
  expect(await f.ids()).toEqual([task])
})

test("the operator preserves a safe step name exactly and rejects malformed component replies", async () => {
  const active = { status: "active", step: "Réviser le paquet" }
  const valid = await fixture({ moveReply: active })
  const task = await valid.createTask()
  await valid.grant("MoveTo")
  expect(await valid.write(move(task))).toEqual(active)
  for (const moveReply of [
    { status: "active" }, { status: "active", step: "" }, { status: "active", step: " build" },
    { status: "active", step: "build\nreview" }, { status: "active", step: "build\u202ereview" },
    { status: "active", step: "build", diagnostic: "private" },
  ]) {
    const f = await fixture({ moveReply })
    const task = await f.createTask()
    await f.grant("MoveTo")
    expect(await f.write(move(task))).toEqual({ status: "unavailable" })
    expect(f.state.decisions).toEqual(["Create", "MoveTo"])
  }
})

test("only a currently authorized move reports the running step, even for a destination with two inputs", async () => {
  const f = await fixture()
  const task = await f.createTask()
  const grant = await f.grant("MoveTo")
  expect(await f.write(move(task))).toEqual({ status: "ok", value: null })
  const taken = await f.app.mutation(makeFunctionReference<"mutation">("workflows:take"), {
    worker: "worker", steps: [{ workflow, step: "review" }], leaseMs: 60_000,
  })
  expect(taken.task.id).toBe(task)
  const active = await f.read(task)
  const notes = await f.notes(task)
  const request = { ...move(task), step: "build" }
  expect(await f.write(request)).toEqual({ status: "active", step: "review" })
  const member = f.app.withIdentity({ ...f.identity, role: "member" })
  expect(await member.action(writeTask, { request })).toEqual(refused)
  await f.app.run((ctx) => ctx.db.delete(grant))
  expect(await f.write(request)).toEqual(refused)
  await f.grant("MoveTo")
  f.state.revokeAt = f.state.nonces.length + 3
  expect(await f.write(request)).toEqual({ status: "unavailable" })
  expect(await f.write(request)).toEqual(refused)
  expect(await f.read(task)).toEqual(active)
  expect(await f.notes(task)).toEqual(notes)
  expect(await f.ids()).toEqual([task])
})
