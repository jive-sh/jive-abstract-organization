import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Effect, pipe, Redacted } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { makeFunctionReference } from "convex/server"
import { ConvexCliDeployer } from "jive-abstract-organization/src/deploy/convex-deployer"
import { newClient, url } from "./harness"

// A real deploy runs the Convex CLI twice on a machine that queues commands behind a CPU limit.
setDefaultTimeout(180_000)

describe("organization deploy to a self-hosted server (the local backend)", () => {
  /**
   * The push `jive-organization cicd deploy` makes once Jive has handed over a self-hosted server's address and admin
   * key, with only the variables a deploy job has: no stray `CONVEX_*` one, and `.env.local` left as it was.
   */
  test("the deploy pushes the app and registers its workforce, which runs no workflow yet", async () => {
    const config = (await Bun.file(new URL("../.convex/local/default/config.json", import.meta.url)).json()) as { adminKey: string }
    const envBefore = await Bun.file(new URL("../.env.local", import.meta.url)).text()
    await Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          const deployer = new ConvexCliDeployer({
            spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            convex: new URL("../node_modules/.bin/convex", import.meta.url).pathname,
            cwd: new URL("..", import.meta.url).pathname,
            base: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
          })
          yield* Effect.gen(() => deployer.deploy({ hosting: "selfHosted", url, adminKey: Redacted.make(config.adminKey) }))
        }),
        Effect.provide(BunServices.layer),
      ),
    )
    const counts = makeFunctionReference<"query", { workflow: string }>("workforce:counts")
    await expect(newClient().query(counts, { workflow: "none" })).rejects.toThrow("workflow none is not installed in this workforce")
    expect(await Bun.file(new URL("../.env.local", import.meta.url)).text()).toBe(envBefore)
  })
})
