import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { resolve } from "node:path"
import { convexTest } from "convex-test"
import { actionGeneric, defineSchema, makeFunctionReference, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { Effect, Result } from "effect"
import { encodeTemplate, renderTemplate } from "jive-abstract-abstraction"
import { caller } from "jive-abstract-connector"
import { appendToArray } from "../app/dependencies/source-edits"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import manifest from "../package.json"

test("the rendered named resource actions check the issuer and use only the declared GitHub account", async () => {
  const root = resolve(import.meta.dir, "..")
  const built = resolve(root, "dist/base")
  const useBuild = existsSync(resolve(built, "package.json"))
  const paths = [
    "package.json", "tsconfig.json", "src/convex/tsconfig.json", "src/convex/organization.ts",
    "src/convex/installed.ts", "src/convex/resources.ts", "src/convex/namedResources.ts",
  ]
  const files = await Promise.all(paths.map(async (path) => {
    if (useBuild) return { path: path + ".ejs", contents: await Bun.file(resolve(built, "template", path + ".ejs")).text() }
    return { path, contents: await Bun.file(resolve(root, "src/template", path)).text() }
  }))
  const organization = "rendered-studio"
  const organizationId = "org-1"
  const deployment = "https://fixture-123.convex.cloud"
  const rendered = await Effect.runPromise(renderTemplate({
    files: useBuild ? files : encodeTemplate({ files, replacements: manifest.jive.abstract.replacements }).files,
    inputs: { name: "studio-infrastructure", organization },
  }))
  const target = { provider: "git-host", name: "source" }
  const binding = { ...target, type: "repository", instance: "team/web", connection: "github:second" }
  const repository = { immutableId: "42", ownerImmutableId: "17" }
  const host = "github.com"
  const home = resolve(root, ".home")
  mkdirSync(home, { recursive: true })
  const directory = mkdtempSync(resolve(home, "resource-template-"))
  const previous = { fetch: globalThis.fetch, id: process.env.JIVE_ORGANIZATION_ID, url: process.env.CONVEX_CLOUD_URL }
  try {
    mkdirSync(resolve(directory, "node_modules"))
    symlinkSync(useBuild ? built : root, resolve(directory, "node_modules", manifest.name), "dir")
    for (const file of rendered) {
      let contents = file.contents
      if (file.path === "package.json") {
        const pkg = JSON.parse(contents)
        expect(pkg.jive.organization.name).toBe(organization)
        pkg.jive.organization.repositories = [{ host, id: binding.instance, ...repository }]
        contents = JSON.stringify(pkg)
      }
      if (file.path === "src/convex/resources.ts") {
        const declared = appendToArray({
          source: contents, file: file.path, anchor: "const registrations:", entry: JSON.stringify({ ...binding, host }),
        })
        if (Result.isFailure(declared)) throw new Error(declared.failure)
        contents = declared.success
      }
      await Bun.write(resolve(directory, file.path), contents)
    }

    process.env.JIVE_ORGANIZATION_ID = organizationId
    process.env.CONVEX_CLOUD_URL = deployment
    const nonces = new Set<string>()
    let revoked = false
    const identity = {
      issuer: WORKER_ISSUER, subject: "person", role: "member", organization, organizationId,
      deployment, membershipCheck: "A".repeat(43), membershipExpiresAt: Date.now() + 60_000,
    }
    globalThis.fetch = Object.assign(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const body = JSON.parse(String(init?.body))
      const { membershipCheck, ...current } = body.args[0]
      if (String(url) !== WORKER_ISSUER + "/api/mutation" || body.path !== "organizations:currentMember" ||
          new Headers(init?.headers).has("authorization") || membershipCheck !== identity.membershipCheck ||
          current.organization !== organization || current.organizationId !== organizationId || current.account !== identity.subject ||
          current.deployment !== deployment || nonces.has(current.nonce)) throw new Error("Unexpected membership check")
      nonces.add(current.nonce)
      return Response.json({ status: "success", value: revoked ? null : current })
    }, { preconnect: previous.fetch.preconnect })

    const mounted = await import(resolve(directory, "src/convex/namedResources.ts"))
    expect(Object.keys(mounted).sort()).toEqual(["call", "index", "snapshot"])
    expect(mounted.index.isPublic && mounted.index.isAction).toBe(true)
    expect(mounted.call.isPublic && mounted.call.isAction).toBe(true)
    expect(mounted.snapshot.isInternal && mounted.snapshot.isQuery).toBe(true)
    const app = convexTest(defineSchema({}), {
      "./convex/_generated/api.ts": async () => ({}),
      "./convex/namedResources.ts": async () => mounted,
    })
    const resource = { ...repository, id: binding.instance, organization: "Team", name: "Web" }
    const requests: object[] = []
    app.registerComponent("github", defineSchema({}), {
      "./github/_generated/api.ts": async () => ({}),
      "./github/connection.ts": async () => ({
        types: queryGeneric({ args: {}, handler: () => [
          { provider: "git-host", type: "repository", permissions: ["read"] },
          { provider: "git-host", type: "organization", permissions: ["read"] },
          { provider: "static-site-host", type: "site", permissions: ["read"] },
        ] }),
        forOrganization: queryGeneric({ args: { organization: v.string() }, handler: (_ctx, args) =>
          args.organization !== organization ? [] : ["first", "second"].map((connection) => ({
            connection, account: { id: connection, name: "private-label" }, expiresAt: null,
            resources: [{ provider: "git-host", resourceType: "repository" }],
          })) }),
      }),
      "./github/repositories.ts": async () => ({
        get: actionGeneric({
          args: { id: v.string(), caller, connection: v.string() },
          handler: (_ctx, args) => {
            requests.push(args)
            revoked = requests.length === 2
            return { status: "found", resource: {
              ...resource, url: "https://github.com/Team/Web", defaultBranch: "main", protected: true, visibility: "private",
            } }
          },
        }),
      }),
    })
    const index = makeFunctionReference<"action">("namedResources:index")
    const call = makeFunctionReference<"action">("namedResources:call")
    const reader = app.withIdentity(identity)
    const probe = { request: { _tag: "Support", operation: "Index" } }
    expect(await app.action(index, probe)).toEqual({ status: "refused" })
    expect(await reader.action(index, probe)).toEqual({ status: "supported", version: 1, operation: "Index" })
    expect(nonces.size).toBe(2)
    expect(await reader.action(index, { request: { _tag: "Index" } })).toEqual({ status: "ok", value: {
      organization, bindings: [{ ...binding, repository }],
      groups: { categories: [{ kind: target.provider, connectors: [{
        mount: "github", resourceTypes: ["repository"],
        connections: [{ connectionId: binding.connection, enabled: [{ provider: target.provider, resourceType: "repository" }] }],
      }] }] },
    } })
    expect(requests).toEqual([])
    const read = { request: { _tag: "GetRepository", ...target } }
    expect(await reader.action(call, read)).toEqual({ status: "ok", value: resource })
    expect(requests).toEqual([{ id: binding.instance, connection: "second", caller: { organization, holder: "account:person" } }])
    expect(await reader.action(call, read)).toEqual({ status: "refused" })
    expect(await reader.action(index, probe)).toEqual({ status: "refused" })
    expect(requests).toHaveLength(2)
  } finally {
    globalThis.fetch = previous.fetch
    if (previous.id === undefined) delete process.env.JIVE_ORGANIZATION_ID
    else process.env.JIVE_ORGANIZATION_ID = previous.id
    if (previous.url === undefined) delete process.env.CONVEX_CLOUD_URL
    else process.env.CONVEX_CLOUD_URL = previous.url
    rmSync(directory, { recursive: true, force: true })
  }
})
