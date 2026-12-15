import { expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Effect, FileSystem, Path, Redacted } from "effect"
import { bootstrapOrganization, bootstrapTarget } from "../src/deploy/bootstrap"

const key = "prod:fixture|fixture-deploy-key"
const url = "https://fixture.convex.cloud"
const organization = "worker-fixture"

test("bootstrap accepts only a scoped managed key or a self-hosted admin key", async () => {
  const request = { organization, url, hosting: "managed", deployKey: key, adminKey: undefined }
  const managed = await Effect.runPromise(bootstrapTarget(request))
  expect(managed.target).toEqual({ hosting: "managed", url, deployKey: Redacted.make(key) })
  for (const deployKey of ["project:fixture|secret", "preview:fixture|secret", "unscoped", undefined]) {
    await expect(Effect.runPromise(bootstrapTarget({ ...request, deployKey }))).rejects.toThrow("deployment-scoped")
  }
  await expect(Effect.runPromise(bootstrapTarget({ ...request, adminKey: "ambiguous" }))).rejects.toThrow("deployment-scoped")
  await expect(Effect.runPromise(bootstrapTarget({ ...request, url: "https://user:secret@fixture.convex.cloud" }))).rejects.toThrow("HTTPS origin")
  const selfHosted = await Effect.runPromise(bootstrapTarget({
    ...request, hosting: "self-hosted", url: "http://127.0.0.1:3210", deployKey: undefined, adminKey: "fixture-admin-key",
  }))
  expect(selfHosted.target).toEqual({ hosting: "selfHosted", url: "http://127.0.0.1:3210", adminKey: Redacted.make("fixture-admin-key") })
})

test("worker bootstrap guards the target, preserves keys, and recognizes a completed push", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "jive-bootstrap-test-" })
    const template = path.join(fixture, "template")
    const state = path.join(fixture, "state.json")
    const cli = path.join(fixture, "convex")
    const adminKey = "fixture-admin-key"
    const backend = yield* Effect.acquireRelease(
      Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
        const query = await request.json() as { path: string }
        if (![`Convex ${adminKey}`, `Convex ${key}`].includes(request.headers.get("Authorization") ?? "") || query.path !== "_system/frontend/components:list") {
          return new Response(null, { status: 403 })
        }
        const { component } = await Bun.file(state).json()
        return Response.json({ status: "success", value: component ? [{ path: component }] : [] })
      } })),
      (server) => Effect.promise(() => server.stop(true)),
    )
    yield* fs.makeDirectory(path.join(template, "src", "convex"), { recursive: true })
    yield* fs.writeFileString(path.join(template, "package.json.ejs"), JSON.stringify({
      name: "<%= name %>", dependencies: { "jive-abstract-organization": "link:../.." },
      jive: { organization: { name: "<%= organization %>" } },
    }))
    yield* fs.writeFileString(path.join(template, "src", "convex", "organization.ts.ejs"), 'export const organization = "<%= organization %>"')
    // The installer stands in for Bun fetching dependencies. The Convex fixture records only mutations.
    yield* fs.writeFileString(path.join(fixture, "bun"), [
      "#!/bin/sh",
      'test -z "$CONVEX_DEPLOY_KEY$CONVEX_SELF_HOSTED_ADMIN_KEY" || exit 1',
      "mkdir -p node_modules/.bin",
      `ln -s '${cli}' node_modules/.bin/convex`,
    ].join("\n"), { mode: 0o700 })
    yield* fs.writeFileString(cli, `#!/usr/bin/env node
const fs = require("node:fs")
const filename = ${JSON.stringify(state)}
const state = JSON.parse(fs.readFileSync(filename, "utf8"))
const [command, subcommand, name] = process.argv.slice(2)
const key = process.env.CONVEX_DEPLOY_KEY ?? process.env.CONVEX_SELF_HOSTED_ADMIN_KEY
if (!${JSON.stringify([key, adminKey])}.includes(key) || process.argv.includes(key)) process.exit(2)
if (command === "function-spec") console.log(JSON.stringify({ url: state.url, functions:
  state.app ? [{ identifier: state.app === "existing" ? "existing.js:query" : "jiveBootstrap.js:organization" }] : [] }))
else if (command === "data") { if (state.table) console.log(state.table) }
else if (command === "run" && subcommand === "jiveBootstrap:organization") console.log(JSON.stringify(state.app))
else if (command === "env" && subcommand === "get" && name === "JIVE_ORGANIZATION_ID") console.log(state.organizationId)
else if (command === "run" && subcommand === "ssh:ensure") {
  if (!state.app || !state.organizationId || name !== "{}") process.exit(6)
  state.ensures++
  fs.writeFileSync(filename, JSON.stringify(state))
  console.log(JSON.stringify({ organizationId: state.organizationId, publicKey: "fixture" }))
}
else if (command === "env" && subcommand === "list") console.log(state.variables.join("\\n"))
else if (command === "env" && subcommand === "set") {
  const value = fs.readFileSync(0, "utf8")
  if (!name) {
    const id = /^JIVE_ORGANIZATION_ID=([A-Za-z0-9_-]+)$/.exec(value)?.[1]
    if (!id || state.organizationId && state.organizationId !== id) process.exit(3)
    state.organizationId = id
    state.variables.push("JIVE_ORGANIZATION_ID")
  } else {
    if (!value || process.argv.length !== 5 || name === "JIVE_ORGANIZATION_ID") process.exit(3)
    state.variables.push(name)
  }
  fs.writeFileSync(filename, JSON.stringify(state))
}
else if (command === "deploy") {
  if (state.failPush) { console.error(key); process.exit(4) }
  state.app = JSON.parse(fs.readFileSync("package.json", "utf8")).jive.organization.name
  state.pushes++
  fs.writeFileSync(filename, JSON.stringify(state))
}
else process.exit(5)
`, { mode: 0o700 })

    const initial = { url: backend.url.origin, organizationId: "", ensures: 0, app: "", table: "", component: "", variables: ["CONNECTION_KEY"], pushes: 0, failPush: false }
    const writeState = (changes: Partial<typeof initial> = {}) => fs.writeFileString(state, JSON.stringify({ ...initial, ...changes }))
    const readState = () => Effect.map(fs.readFileString(state), (contents): typeof initial => JSON.parse(contents))
    const bootstrap = (name = organization, hosting: "managed" | "selfHosted" = "selfHosted", organizationId?: string) => bootstrapOrganization({
      organizationId,
      abstractDirectory: fixture, organization: name, target: hosting === "managed"
        ? { hosting, url: backend.url.origin, deployKey: Redacted.make(key) }
        : { hosting, url: backend.url.origin, adminKey: Redacted.make(adminKey) },
      base: { PATH: `${fixture}:${process.env.PATH ?? ""}`, HOME: fixture },
    })
    yield* writeState({ url: "https://other.convex.cloud" })
    expect(String(yield* Effect.flip(bootstrap(organization, "managed")))).toMatch(/different Convex deployment/)

    for (const changes of [{ component: "existingComponent" }, { app: "existing" }, { table: "existingTable" }, { variables: ["ORGANIZATION_GITHUB_OWNER_LOGIN"] }]) {
      yield* writeState(changes)
      const before = yield* readState()
      expect(String(yield* Effect.flip(bootstrap()))).toMatch(/different Convex deployment|already contains/)
      expect(yield* readState()).toEqual(before)
    }

    yield* writeState({ failPush: true })
    const failed = yield* Effect.flip(bootstrap())
    expect(String(failed)).toContain("Could not push the default organization template to Convex.")
    expect(String(failed)).not.toContain(adminKey)
    const afterFailure = yield* readState()
    expect(afterFailure.variables).toEqual(["CONNECTION_KEY", "WORKER_SIGNING_KEY"])
    expect(afterFailure.pushes).toBe(0)

    yield* writeState({ variables: afterFailure.variables })
    expect(yield* bootstrap()).toBe("bootstrapped")
    expect(yield* bootstrap()).toBe("already-bootstrapped")
    expect(String(yield* Effect.flip(bootstrap("different-org")))).toMatch(/already contains/)
    expect(yield* readState()).toMatchObject({ app: organization, variables: afterFailure.variables, pushes: 1, ensures: 0 })

    yield* writeState()
    expect(yield* bootstrap(organization, "managed", "tenant-1")).toBe("bootstrapped")
    expect(yield* bootstrap(organization, "managed", "tenant-1")).toBe("already-bootstrapped")
    expect(String(yield* Effect.flip(bootstrap(organization, "managed", "tenant-2")))).toContain("different organization")
    expect(yield* readState()).toMatchObject({ organizationId: "tenant-1", pushes: 1, ensures: 2 })
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)))
}, 20_000)
