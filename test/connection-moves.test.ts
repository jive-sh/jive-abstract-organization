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
