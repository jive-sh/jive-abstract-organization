import { BunServices } from "@effect/platform-bun"
import { expect, test } from "bun:test"
import { Effect, pipe } from "effect"
import { resolve } from "node:path"
import { writeBootstrapTemplate } from "../src/deploy/bootstrap-template"

test("the worker renders its packed default organization before installation", async () => {
  const pair = process.env.PAIR
  if (!pair || process.cwd() !== resolve(pair, "organization")) throw new Error("Expected the isolated organization build")
  const destination = resolve(pair, "bootstrap")
  const abstractDirectory = resolve(destination, ".abstract")
  await Effect.runPromise(pipe(
    writeBootstrapTemplate({ abstractDirectory, destination, organization: "paired-studio" }),
    Effect.provide(BunServices.layer),
  ))
  expect(await Bun.file(resolve(destination, "package.json")).json()).toMatchObject({
    name: "paired-studio",
    private: true,
    dependencies: { "jive-abstract-organization": "file:" + abstractDirectory },
    jive: { organization: { name: "paired-studio", repositories: [] } },
  })
}, 20_000)
