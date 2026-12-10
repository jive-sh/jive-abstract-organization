import { expect, test } from "bun:test"
import { Effect } from "effect"
import { type DeploymentAccess, moveConnections } from "../src/deploy/connection-moves"

test("a recorded import repairs bindings without reading or importing credentials again", async () => {
  const move = { from: "gitHostGithub:old", to: "github:new" }
  const calls: Array<{ component: string; name: string; args: Record<string, unknown> }> = []
  const access: DeploymentAccess = {
    *readTable({ table }) {
      if (table === "connections") return [{
        _id: "old", organization: "example", system: "github", account: { id: "1", name: "example" },
        reach: ["*"], expiresAt: null, refreshable: false,
      }]
      return []
    },
    *call(input) {
      calls.push(input)
      if (input.name === "connectors:connectionMovePlan") return [{
        from: { mount: "gitHostGithub", system: "github", offered: [] },
        to: { mount: "github", system: "github" },
        covers: [],
        done: [move],
      }]
      if (input.name === "workflows:moveBindings") return 1
      return yield* Effect.fail(new Error(`Unexpected call ${input.name}`))
    },
  }
  expect(await Effect.runPromise(Effect.gen(() => moveConnections({ organization: "example", access })))).toEqual([])
  expect(calls).toEqual([
    { component: "", name: "connectors:connectionMovePlan", args: {} },
    { component: "", name: "workflows:moveBindings", args: move },
  ])
})

test("a fresh import goes through the app's internal functions and never calls the replacing connector itself", async () => {
  const calls: Array<{ component: string; name: string; args: Record<string, unknown> }> = []
  const access: DeploymentAccess = {
    *readTable({ table }) {
      if (table === "connections") return [{
        _id: "old", organization: "example", system: "github", account: { id: "1", name: "example" },
        reach: ["*"], expiresAt: null, refreshable: false,
      }]
      if (table === "grants") return [{
        connection: "old", organization: "example", holder: "repository:42", resourceType: "repository", instance: "example/site", permission: "read",
      }]
      return []
    },
    *call(input) {
      calls.push(input)
      if (input.name === "connectors:connectionMovePlan") return [{
        from: { mount: "gitHostGithub", system: "github", offered: [{ provider: "git-host", resourceType: "repository" }] },
        to: { mount: "github", system: "github" },
        covers: [{ provider: "git-host", resourceType: "repository" }],
        done: [],
      }]
      if (input.name === "connection:sealedOf") return { sealed: "sealed-value", keyVersion: 1 }
      if (input.name === "connectors:importMovedConnection") return { status: "connected", connection: "new" }
      if (input.name === "connectors:allowMovedConnection" || input.name === "connectors:recordConnectionMove") return null
      if (input.name === "workflows:moveBindings") return 1
      return yield* Effect.fail(new Error(`Unexpected call ${input.name}`))
    },
  }
  const results = await Effect.runPromise(Effect.gen(() => moveConnections({ organization: "example", access })))
  expect(results).toEqual([{ from: "gitHostGithub:old", to: "github:new", status: "moved", lacks: [] }])
  expect(calls.map(({ component, name }) => ({ component, name }))).toEqual([
    { component: "", name: "connectors:connectionMovePlan" },
    { component: "gitHostGithub", name: "connection:sealedOf" },
    { component: "", name: "connectors:importMovedConnection" },
    { component: "", name: "connectors:allowMovedConnection" },
    { component: "", name: "connectors:recordConnectionMove" },
    { component: "", name: "workflows:moveBindings" },
  ])
  expect(calls.find(({ name }) => name === "connectors:importMovedConnection")?.args).toMatchObject({ mount: "github", connection: { fromSystem: "github", sealed: "sealed-value" } })
})
