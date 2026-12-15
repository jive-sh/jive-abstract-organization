import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { resolve } from "node:path"
import { convexTest } from "convex-test"
import { actionGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server"
import { v, type Infer } from "convex/values"
import { Effect } from "effect"
import { encodeTemplate, renderTemplate } from "jive-abstract-abstraction"
import { DEFAULT_BRANCH_REF, SHARED_PIPELINE_WORKFLOW_REF } from "../app/ci-gate/claims"
import type { connectorGroupsValidator } from "../app/connectors/sign-in"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import manifest from "../package.json"
import { GITHUB_ACTIONS_ISSUER } from "./github-pipeline"

test("the rendered organization saves a repository account only when its owner chooses one", async () => {
  const root = resolve(import.meta.dir, "..")
  const built = resolve(root, "dist/base")
  const useBuild = existsSync(resolve(built, "package.json"))
  const paths = [
    "package.json", "tsconfig.json", "src/convex/tsconfig.json", "src/convex/organization.ts",
    "src/convex/installed.ts", "src/convex/schema.ts", "src/convex/dependencies.ts",
    "src/convex/connectors.ts", "src/convex/repositoryAccounts.ts",
  ]
  const files = await Promise.all(paths.map(async (path) => {
    if (useBuild) return { path: path + ".ejs", contents: await Bun.file(resolve(built, "template", path + ".ejs")).text() }
    return { path, contents: await Bun.file(resolve(root, "src/template", path)).text() }
  }))
  const organization = "rendered-studio"
  const rendered = await Effect.runPromise(renderTemplate({
    files: useBuild ? files : encodeTemplate({ files, replacements: manifest.jive.abstract.replacements }).files,
    inputs: { name: "studio-infrastructure", organization },
  }))
  const source = { id: "42", name: "team/infra" }
  const env = {
    ORGANIZATION_SOURCE_REPOSITORY: source.name, ORGANIZATION_SOURCE_REPOSITORY_ID: source.id,
    ORGANIZATION_GITHUB_OWNER_ID: "17", ORGANIZATION_GITHUB_OWNER_LOGIN: "team",
  }
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
  const home = resolve(root, ".home")
  mkdirSync(home, { recursive: true })
  const directory = mkdtempSync(resolve(home, "connector-account-template-"))
  try {
    Object.assign(process.env, env)
    mkdirSync(resolve(directory, "node_modules"))
    symlinkSync(useBuild ? built : root, resolve(directory, "node_modules", manifest.name), "dir")
    for (const file of rendered) await Bun.write(resolve(directory, file.path), file.contents)
    const schema = await import(resolve(directory, "src/convex/schema.ts"))
    const connectors = await import(resolve(directory, "src/convex/connectors.ts"))
    const dependencies = await import(resolve(directory, "src/convex/dependencies.ts"))
    const accounts = await import(resolve(directory, "src/convex/repositoryAccounts.ts"))
    expect(Object.keys(accounts)).toEqual(["reassign"])
    expect(accounts.reassign.isPublic && accounts.reassign.isMutation).toBe(true)
    expect(connectors.groups.isPublic && connectors.groups.isQuery).toBe(true)
    expect(Object.keys(connectors).sort()).toEqual([
      "connections", "serverEnvironment", "call", "issue", "allow", "caller", "connectFromVariable", "sealForImport",
      "groups", "request", "startSignIn", "pollSignIn", "organizationSshKey", "repositoryChoices", "verifyRepositoryChoice",
    ].sort())
    expect(Object.keys(dependencies).sort()).toEqual([
      "add", "additions", "recordAddition", "bindLockRun", "readLockRun", "clearLockRun", "acceptLockResult",
      "connectorWriter", "connectorIndex", "changeConnector",
    ].sort())
    expect(dependencies.connectorWriter.isInternal).toBe(true)
    const app = convexTest(schema.default, {
      "./convex/_generated/api.ts": async () => ({}),
      "./convex/connectors.ts": async () => connectors,
      "./convex/dependencies.ts": async () => dependencies,
      "./convex/repositoryAccounts.ts": async () => accounts,
    })
    const mount = "github"
    const resource = { provider: "git-host", resourceType: "repository" }
    const permissions = ["read", "write-source"]
    const device = { owner: v.string(), organization: v.string() }
    const requestId = "device-request"
    const writes: string[] = []
    let connection = "first"
    app.registerComponent(mount, defineSchema({}), {
      "./github/_generated/api.ts": async () => ({}),
      "./github/connection.ts": async () => ({
        types: queryGeneric({ args: {}, handler: () => [{ provider: resource.provider, type: resource.resourceType, permissions }] }),
        offers: queryGeneric({ args: {}, handler: () => [{ ...resource, label: "Repositories", description: "Code", permissions }] }),
        forOrganization: queryGeneric({
          args: { organization: v.string() },
          handler: (_ctx, args) => args.organization !== organization ? [] : [{
            connection, account: { id: "account-" + connection, name: connection }, expiresAt: null, resources: [resource],
          }],
        }),
        allow: mutationGeneric({
          args: { connection: v.string(), organization: v.string(), holder: v.string(), grants: v.array(v.any()) },
          handler: () => { writes.push("allow"); return null },
        }),
        activateAdditionalAccounts: mutationGeneric({
          args: { organization: v.string() }, handler: () => { writes.push("activate"); return null },
        }),
      }),
      "./github/deviceSignIn.ts": async () => ({
        start: actionGeneric({
          args: { ...device, requested: v.array(v.object({ provider: v.string(), resourceType: v.string() })) },
          handler: () => ({
            status: "started", requestId, verificationUrl: "https://example.invalid/device", userCode: "CODE",
            expiresAt: Date.now() + 60_000, pollAfterMs: 5000,
          }),
        }),
        registration: queryGeneric({ args: { ...device, requestId: v.string() }, handler: () => ({ status: "ordinary" }) }),
        poll: actionGeneric({
          args: { ...device, requestId: v.string(), uses: v.array(v.object({ organization: v.string(), reach: v.array(v.string()) })) },
          handler: () => ({ status: "connected", account: connection, connectionId: connection }),
        }),
      }),
    })

    const identity = { issuer: WORKER_ISSUER, subject: "person", role: "owner", organization }
    const owner = app.withIdentity(identity)
    const member = app.withIdentity({ ...identity, role: "member" })
    const job = app.withIdentity({
      issuer: GITHUB_ACTIONS_ISSUER, repository: source.name, repository_id: source.id, repository_owner_id: env.ORGANIZATION_GITHUB_OWNER_ID,
      workflow_ref: source.name + "/.github/workflows/pipeline.yml@" + DEFAULT_BRANCH_REF, job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
      ref: DEFAULT_BRANCH_REF, event_name: "push", runner_environment: "github-hosted", environment: "Production", iat: Math.floor(Date.now() / 1000),
    })
    const groups = makeFunctionReference<"query", Record<string, never>, Infer<typeof connectorGroupsValidator>>("connectors:groups")
    const writer = makeFunctionReference<"query">("dependencies:connectorWriter")
    const pins = () => app.run((ctx) => ctx.db.query("repositoryConnectorAccounts").collect())
    const signIn = async () => {
      expect(await owner.action(makeFunctionReference<"action">("connectors:startSignIn"), {
        mount, inputs: {}, requested: [resource],
      })).toMatchObject({ status: "waiting", requestId })
      expect(await owner.action(makeFunctionReference<"action">("connectors:pollSignIn"), { mount, requestId }))
        .toEqual({ status: "completed", step: { kind: "done", connectionId: mount + ":" + connection } })
    }
    await signIn()
    const before = await owner.query(groups, {})
    expect(before.canConnect).toBe(true)
    const connector = before.categories[0]!.connectors[0]!
    expect(connector.repositories).toEqual([{ ...source, connectionId: null }])
    expect(connector.connections).toMatchObject([{ connectionId: "github:first" }])
    expect(await member.query(groups, {})).toEqual({ ...before, canConnect: false })
    expect(await app.query(writer, {})).toBeNull()
    expect(await pins()).toEqual([])
    expect(await job.query(makeFunctionReference<"query">("connectors:caller"), {})).toMatchObject({ status: "allowed", kind: "job" })
    const choice = {
      mount: connector.mount, repositoryId: connector.repositories![0]!.id, connectionId: connector.connections[0]!.connectionId,
    }
    const reassign = makeFunctionReference<"mutation", typeof choice, boolean>("repositoryAccounts:reassign")
    for (const caller of [app, job, app.withIdentity({ ...identity, organization: "foreign" }), app.withIdentity({ ...identity, device: "worker" })]) {
      await expect(caller.query(groups, {})).rejects.toThrow("Only a member")
      expect(await caller.mutation(reassign, choice)).toBe(false)
    }
    expect(await member.mutation(reassign, choice)).toBe(false)
    expect(await owner.mutation(reassign, { ...choice, repositoryId: "99" })).toBe(false)
    expect(await owner.mutation(reassign, { ...choice, connectionId: "other:first" })).toBe(false)
    expect(await owner.mutation(reassign, { ...choice, connectionId: "github:missing" })).toBe(false)
    expect(await pins()).toEqual([])
    expect(await owner.mutation(reassign, choice)).toBe(true)
    const saved = await pins()
    expect(saved).toEqual([expect.objectContaining({ mount, repositoryId: source.id, connection })])
    const selected = [{ ...source, connectionId: choice.connectionId }]
    expect((await owner.query(groups, {})).categories[0]!.connectors[0]!.repositories).toEqual(selected)
    expect(await app.query(writer, {})).toMatchObject({ writer: { mount, connection, providerAccountId: "account-first" } })

    // A later sign-in with only a different account attached cannot replace the owner's choice.
    connection = "second"
    await signIn()
    expect((await member.query(groups, {})).categories[0]!.connectors[0]!.repositories).toEqual(selected)
    expect(await app.query(writer, {})).toBeNull()
    expect(await pins()).toEqual(saved)
    expect(await app.run((ctx) => ctx.db.query("automationRepositories").collect())).toEqual([])
    expect(writes).toEqual([])
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(directory, { recursive: true, force: true })
  }
})
