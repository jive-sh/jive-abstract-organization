import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { TaskSchema, Workflow } from "@jive-sh/workflow-platform"
import { GITHUB_ACTIONS_ISSUER, WITH_GITHUB } from "./github-pipeline"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { proposalFunctions } from "../app/workflows/proposals"
import { workflowViewFunctions } from "../app/workflows/view"

/** A table in memory with the index reads the proposals make: `eq` on one field after another. */
class Database {
  readonly rows: Array<Record<string, unknown> & { readonly _id: string }> = []
  private ids = 0
  query(table: string) {
    const inTable = () => this.rows.filter((row) => row._table === table)
    return {
      unique: async () => inTable()[0] ?? null,
      withIndex: (_name: string, range: (q: unknown) => unknown) => {
        const equal: Array<{ readonly field: string; readonly value: unknown }> = []
        const q = { eq: (field: string, value: unknown) => (equal.push({ field, value }), q) }
        range(q)
        const matching = () => inTable().filter((row) => equal.every(({ field, value }) => row[field] === value))
        return { collect: async () => matching(), unique: async () => matching()[0] ?? null }
      },
    }
  }
  async insert(table: string, value: Record<string, unknown>) {
    this.rows.push({ ...value, _table: table, _id: `row-${(this.ids += 1)}` })
  }
  async replace(id: string, value: Record<string, unknown>) {
    const index = this.rows.findIndex((row) => row._id === id)
    this.rows[index] = { ...value, _table: this.rows[index]!._table, _id: id }
  }
  async patch(id: string, value: Record<string, unknown>) {
    const index = this.rows.findIndex((row) => row._id === id)
    this.rows[index] = { ...this.rows[index]!, ...value }
  }
  async delete(id: string) {
    this.rows.splice(this.rows.findIndex((row) => row._id === id), 1)
  }
}

const ORGANIZATION = "acme"
const member = { issuer: WORKER_ISSUER, subject: "account", organization: ORGANIZATION, role: "member" }
const callers: ReadonlyArray<{ readonly name: string; readonly identity: Record<string, unknown> | null }> = [
  { name: "no token", identity: null },
  { name: "a worker's token", identity: { issuer: WORKER_ISSUER, subject: "worker", organization: ORGANIZATION, purpose: "steps", device: "machine-1" } },
  { name: "a CI job's token", identity: { issuer: GITHUB_ACTIONS_ISSUER, subject: "repo:acme/site:ref:refs/heads/main", repository_owner_id: "1" } },
  { name: "a member of another organization", identity: { ...member, organization: "other" } },
]

const review = Workflow.make({
  name: "review",
  task: TaskSchema.make({ fields: Schema.Struct({ name: Schema.String }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { kind: "task" } },
  steps: (step) => ({ work: step.code({ endStates: ["done"], run: function* () { return { endState: "done" as const } } }) }),
  lines: [{ from: { event: "arrive" }, to: { step: "work" } }, { from: { step: "work", endState: "done" }, to: { end: "done" } }],
})

/** The platform's component for `review`: each query answers with the call it was given, so a test sees what was asked. */
const calls: Array<{ readonly reference: string; readonly args: unknown }> = []
const runLimit = { inProgress: 2, limit: 3, overridden: true, per: null }
const component = new Proxy({}, { get: (_target, module) => new Proxy({}, { get: (_inner, fn) => `review.${String(module)}.${String(fn)}` }) })
const runMutation = async (reference: string, args: unknown) => {
  calls.push({ reference, args })
  return null
}
const runQuery = async (reference: string, args: unknown) => {
  calls.push({ reference, args })
  return reference === "review.workflows.get" ? { graph: review.graph, version: "v1" }
    : reference === "review.tasks.get" ? { stepRuns: [] }
    : reference === "review.workflows.counts" ? { lines: [], steps: [], ends: [], budgets: [], runLimit }
    : { page: [], isDone: true, continueCursor: "" }
}

const view = workflowViewFunctions({ organization: ORGANIZATION, workflows: [review], components: { review: component } })
const proposals = proposalFunctions({ organization: ORGANIZATION })
const handlerOf = (fn: unknown) => (fn as { _handler: (ctx: unknown, args: unknown) => Promise<any> })._handler
const as = (identity: Record<string, unknown> | null, db: Database = new Database()) => ({ db, runQuery, runMutation, auth: { getUserIdentity: async () => identity } })
const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return (error as { data: { tag: string } }).data.tag
  }
  throw new Error("expected a refusal")
}

describe("the member reads", () => {
  test("answer a member with the dashboard's names and arguments, passed to the workflow's component", async () => {
    const ctx = as(member)
    expect(await handlerOf(view.workflow)(ctx, { workflow: "review" })).toEqual({ graph: review.graph, version: "v1" })
    await handlerOf(view.tasksAt)(ctx, { workflow: "review", place: { inFrontOf: "work" }, paginationOpts: { numItems: 20, cursor: null } })
    expect(calls.at(-1)).toEqual({ reference: "review.places.tasksAt", args: { workflow: "review", place: { inFrontOf: "work" }, paginationOpts: { numItems: 20, cursor: null } } })
    await handlerOf(view.task)(ctx, { workflow: "review", task: "t1" })
    expect(calls.at(-1)).toEqual({ reference: "review.tasks.get", args: { task: "t1" } })
    const listed = await handlerOf(view.list)(ctx, {})
    expect(listed.map((row: { name: string }) => row.name)).toEqual(["review"])
    expect(listed[0].registered.runLimit).toEqual(runLimit)
  })

  test("read activity at the requested instant from the installed component without changing its measurements", async () => {
    const args = { workflow: "review", asOf: 1798000000000 }
    const runtime = { asOf: args.asOf, steps: {}, edges: {} }
    const ctx = { ...as(member), runQuery: async (reference: string, received: unknown) => {
      expect(reference).toBe("review.steps.activityRuntime")
      expect(received).toEqual(args)
      return runtime
    } }
    expect(await handlerOf(view.activityRuntime)(ctx, args)).toBe(runtime)
  })

  test.each(callers)("refuse $name", async ({ identity }) => {
    const before = calls.length
    for (const name of ["list", "workflow", "activityRuntime", "counts", "tasksAt", "stepStats", "stepRuns", "task"] as const)
      expect(await refusal(handlerOf(view[name])(as(identity), { workflow: "review", step: "work", task: "t1", since: 0, place: { step: "work" }, paginationOpts: { numItems: 1, cursor: null } }))).toBe("WorkflowAccessRefused")
    expect(calls.length).toBe(before)
  })

  test("refuse a workflow the organization doesn't install", async () => {
    expect(await refusal(handlerOf(view.counts)(as(member), { workflow: "other" }))).toBe("WorkflowNotRegistered")
    expect(await refusal(handlerOf(view.activityRuntime)(as(member), { workflow: "other", asOf: 1 }))).toBe("WorkflowNotRegistered")
  })
})

describe("setting a workflow's limits", () => {
  const owner = { ...member, role: "owner" }
  test.each([3, null])("passes an owner's run limit %s to the workflow's component", async (limit) => {
    const args = { workflow: "review", limit }
    expect(await handlerOf(view.setRunLimit)(as(owner), args)).toBeNull()
    expect(calls.at(-1)).toEqual({ reference: "review.workflows.setRunLimit", args })
  })
  test("passes an owner's limits to the workflow's component", async () => {
    expect(await handlerOf(view.setBudgets)(as(owner), { workflow: "review", budgets: { agents: 2, cpu: 0 } })).toBeNull()
    expect(calls.at(-1)).toEqual({ reference: "review.workflows.setBudgets", args: { workflow: "review", budgets: { agents: 2, cpu: 0 } } })
  })

  test.each([...callers, { name: "a member who isn't an owner", identity: member }])("refuses $name", async ({ identity }) => {
    const before = calls.length
    expect(await refusal(handlerOf(view.setRunLimit)(as(identity), { workflow: "review", limit: 2 }))).toBe("WorkflowAccessRefused")
    expect(await refusal(handlerOf(view.setBudgets)(as(identity), { workflow: "review", budgets: { agents: 1, cpu: 1 } }))).toBe("WorkflowAccessRefused")
    expect(calls.length).toBe(before)
  })

  test.each([{ agents: -1, cpu: 1 }, { agents: 1, cpu: 1.5 }])("refuses limits that aren't whole numbers from 0: %o", async (budgets) => {
    const before = calls.length
    expect(await refusal(handlerOf(view.setBudgets)(as(owner), { workflow: "review", budgets }))).toBe("InvalidBudgets")
    expect(calls.length).toBe(before)
  })

  test("refuses a workflow the organization doesn't install", async () => {
    expect(await refusal(handlerOf(view.setBudgets)(as(owner), { workflow: "other", budgets: { agents: 1, cpu: 1 } }))).toBe("WorkflowNotRegistered")
  })
})

describe("the organization's workflow admission", () => {
  const owner = { ...member, role: "owner" }
  test("persists an owner's stop and resume and applies them to the installed workflow", async () => {
    const db = new Database()
    expect(await handlerOf(view.workflowPause)(as(member, db), {})).toBe(false)
    for (const paused of [true, false]) {
      expect(await handlerOf(view.setWorkflowPause)(as(owner, db), { paused })).toBeNull()
      expect(await handlerOf(view.workflowPause)(as(member, db), {})).toBe(paused)
      expect(calls.at(-1)).toEqual({ reference: "review.workflows.setPaused", args: { workflow: "review", paused } })
    }
    expect(db.rows.filter((row) => row._table === "workflowAdmission")).toHaveLength(1)
  })

  test.each(callers)("refuses $name a read", async ({ identity }) => {
    expect(await refusal(handlerOf(view.workflowPause)(as(identity), {}))).toBe("WorkflowAccessRefused")
  })

  test.each([...callers, { name: "a member who isn't an owner", identity: member }])("refuses $name a change", async ({ identity }) => {
    const db = new Database()
    const before = calls.length
    expect(await refusal(handlerOf(view.setWorkflowPause)(as(identity, db), { paused: true }))).toBe("WorkflowAccessRefused")
    expect(db.rows).toEqual([])
    expect(calls.length).toBe(before)
  })
})

describe("the organization's spending limit", () => {
  const owner = { ...member, role: "owner" }
  test("an owner sets it and a member reads it, with no reading yet holding nothing", async () => {
    const db = new Database()
    expect(await handlerOf(view.spendingLimit)(as(member, db), {})).toEqual({ limit: null, reading: null, failedSince: null, holds: false })
    expect(await handlerOf(view.setSpendingLimit)(as(owner, db), { limit: 95 })).toBeNull()
    expect(await handlerOf(view.spendingLimit)(as(member, db), {})).toMatchObject({ limit: { limit: 95 }, reading: null, holds: false })
    expect(await handlerOf(view.setSpendingLimit)(as(owner, db), { limit: 80 })).toBeNull()
    expect(db.rows.filter((row) => row._table === "spendingLimit").length).toBe(1)
    expect(await handlerOf(view.spendingLimit)(as(member, db), {})).toMatchObject({ limit: { limit: 80 } })
  })

  test.each(callers)("refuses $name a read", async ({ identity }) => {
    expect(await refusal(handlerOf(view.spendingLimit)(as(identity), {}))).toBe("WorkflowAccessRefused")
  })

  test.each([...callers, { name: "a member who isn't an owner", identity: member }])("refuses $name a change", async ({ identity }) => {
    const db = new Database()
    expect(await refusal(handlerOf(view.setSpendingLimit)(as(identity, db), { limit: 1 }))).toBe("WorkflowAccessRefused")
    expect(db.rows).toEqual([])
  })

  test.each([{ name: "a negative limit", limit: -1 }, { name: "NaN", limit: Number.NaN }, { name: "infinity", limit: Number.POSITIVE_INFINITY }])("refuses $name", async ({ limit }) => {
    const db = new Database()
    expect(await refusal(handlerOf(view.setSpendingLimit)(as(owner, db), { limit }))).toBe("InvalidSpendingLimit")
    expect(db.rows).toEqual([])
  })
})

describe("proposals", () => {
  const proposed = { ...review.graph, endStates: [...review.graph.endStates, "skipped"] }
  test("are put by the deployment, then listed and read by a member; a second put under the same ref replaces it", async () => {
    const db = new Database()
    await handlerOf(proposals.put)({ db }, { workflow: "review", ref: "pull/12", title: "Skip some", source: "https://github.com/acme/review/pull/12", graph: proposed })
    await handlerOf(proposals.put)({ db }, { workflow: "review", ref: "pull/12", title: "Skip some items", source: "https://github.com/acme/review/pull/12", graph: proposed })
    const listed = await handlerOf(proposals.list)(as(member, db), { workflow: "review" })
    expect(listed.map((row: { ref: string; title: string }) => `${row.ref} ${row.title}`)).toEqual(["pull/12 Skip some items"])
    expect((await handlerOf(proposals.get)(as(member, db), { workflow: "review", ref: "pull/12" })).graph).toEqual(proposed)
    expect(await handlerOf(proposals.get)(as(member, db), { workflow: "review", ref: "pull/13" })).toBeNull()
    await handlerOf(proposals.remove)({ db }, { workflow: "review", ref: "pull/12" })
    expect(await handlerOf(proposals.list)(as(member, db), { workflow: "review" })).toEqual([])
  })

  test("refuse a graph the platform wouldn't run, another workflow's graph, and a ref with spaces, storing nothing", async () => {
    const db = new Database()
    const broken = { ...proposed, lines: [...proposed.lines, { id: "event.arrive>step.missing", from: { event: "arrive" }, to: { step: "missing" } }] }
    expect(await refusal(handlerOf(proposals.put)({ db }, { workflow: "review", ref: "pull/1", title: "t", source: "s", graph: broken }))).toBe("ProposalRefused")
    expect(await refusal(handlerOf(proposals.put)({ db }, { workflow: "other", ref: "pull/1", title: "t", source: "s", graph: proposed }))).toBe("ProposalRefused")
    expect(await refusal(handlerOf(proposals.put)({ db }, { workflow: "review", ref: "my branch", title: "t", source: "s", graph: proposed }))).toBe("ProposalRefused")
    expect(db.rows).toEqual([])
  })

  test.each(callers)("are read by no one but a member: $name is refused", async ({ identity }) => {
    expect(await refusal(handlerOf(proposals.list)(as(identity), { workflow: "review" }))).toBe("WorkflowAccessRefused")
    expect(await refusal(handlerOf(proposals.get)(as(identity), { workflow: "review", ref: "pull/1" }))).toBe("WorkflowAccessRefused")
  })
})
