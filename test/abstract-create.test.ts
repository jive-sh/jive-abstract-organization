import { BunFileSystem, BunPath } from "@effect/platform-bun"
import { describe, expect, test } from "bun:test"
import { Effect, Option, pipe, Result } from "effect"
import { createInputs, JiveAccount, type OrganizationHosting, readAbstractCreate } from "jive-abstract-abstraction"
import * as entrypoint from "../src/index"
import manifest from "../package.json"

/** The create code `jive create organization` imports, against a fake `JiveAccount` in place of jive's. */
const createCode = () => {
  const read = readAbstractCreate(entrypoint)
  if (Result.isFailure(read) || Option.isNone(read.success)) throw new Error(`no create code: ${JSON.stringify(read)}`)
  return read.success.value
}

const runHook = (input: { readonly hosting: string; readonly refusal?: string }) => {
  const asked: Array<{ readonly name: string; readonly hosting: OrganizationHosting }> = []
  const hook = Effect.gen(() => createCode().afterTemplate({ inputs: { name: "@acme/organization", organization: "acme", hosting: input.hosting }, packageDirectory: "/nowhere" }))
  const outcome = Effect.runPromise(pipe(
    hook,
    Effect.provideService(JiveAccount, {
      *createOrganization(organization) {
        asked.push(organization)
        if (input.refusal !== undefined) return yield* Effect.fail(input.refusal)
        return { url: "https://acme.convex.example" }
      },
    }),
    Effect.result,
    Effect.provide([BunFileSystem.layer, BunPath.layer]),
  ))
  return { asked, outcome }
}

test("jive create organization asks for the package's name, the organization and where it is hosted", async () => {
  const inputs = createInputs({ replacements: manifest.jive.abstract.replacements, declared: createCode().inputs })
  if (Result.isFailure(inputs)) throw new Error(inputs.failure)
  expect(inputs.success.map(({ name, input }) => ({ name, kind: input._tag }))).toEqual([
    { name: "name", kind: "FreeText" },
    { name: "organization", kind: "FreeText" },
    { name: "hosting", kind: "Choice" },
  ])
  const hosting = inputs.success[2]?.input
  if (hosting?._tag !== "Choice") throw new Error("hosting is not a choice")
  expect(await Effect.runPromise(Effect.gen(() => hosting.options()))).toEqual(["managed", "self-hosted"])
})

describe("the post-template hook", () => {
  const choices = [
    { picked: "managed", hosting: "managed" },
    { picked: "self-hosted", hosting: "selfHosted" },
  ] as const
  test.each(choices)("creates the organization, hosted as picked ($picked)", async ({ picked, hosting }) => {
    const { asked, outcome } = runHook({ hosting: picked })
    expect(Result.isSuccess(await outcome)).toBe(true)
    expect(asked).toEqual([{ name: "acme", hosting }])
  })

  test("fails with what jive says when it can't", async () => {
    const { outcome } = runHook({ hosting: "managed", refusal: "An organization named acme already exists." })
    expect(await outcome).toEqual(Result.fail("An organization named acme already exists."))
  })

  test("run by a jive with no JiveAccount, fails saying to upgrade it rather than dying", async () => {
    const hook = Effect.gen(() => createCode().afterTemplate({ inputs: { name: "acme", organization: "acme", hosting: "managed" }, packageDirectory: "/nowhere" }))
    // The cast stands for an older jive, which provides only a file system and paths.
    const outcome = await Effect.runPromise(pipe(hook as Effect.Effect<void, string>, Effect.result))
    expect(outcome).toEqual(Result.fail("this jive can't create an organization on Jive; run `jive upgrade`, remove the new package and create it again"))
  })
})
