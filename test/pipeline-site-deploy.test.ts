import { expect, test } from "bun:test"
import { getFunctionName, httpRouter, makeFunctionReference } from "convex/server"
import { GITHUB_OWNER_ID_VARIABLE, SHARED_PIPELINE_WORKFLOW_REF } from "../app/ci-gate/claims"
import { GITHUB_ACTIONS_ISSUER, WITH_GITHUB } from "./github-pipeline"
import { installCiHttp } from "../app/ci-gate/http"
import { connectorFunctions } from "../app/connectors/functions"
import { pipelineSiteFunctions } from "../app/pipeline-sites/functions"

test("signed Pages deploy authorizes only its own site, archive and selected GitHub account", async () => {
  const algorithm = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }
  const keys = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"])
  const jwk = { ...await crypto.subtle.exportKey("jwk", keys.publicKey), kid: "fixture", alg: "RS256" }
  const jwks = `data:application/json,${encodeURIComponent(JSON.stringify({ keys: [jwk] }))}`
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const now = Math.floor(Date.now() / 1000)
  const token = async (changes: Record<string, unknown> = {}) => {
    const unsigned = encode({ alg: "RS256", kid: "fixture" }) + "." + encode({
      sub: "repo:jive-sh/docs:environment:Production", iss: GITHUB_ACTIONS_ISSUER, aud: "jive-organization:jive-sh",
      iat: now, exp: now + 120, repository: "jive-sh/docs", repository_id: "42", repository_owner_id: "1001",
      workflow_ref: "jive-sh/docs/.github/workflows/pipeline.yml@refs/heads/main", job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
      ref: "refs/heads/main", event_name: "push", runner_environment: "github-hosted", environment: "Production", ...changes,
    })
    const signature = await crypto.subtle.sign(algorithm.name, keys.privateKey, new TextEncoder().encode(unsigned))
    return unsigned + "." + Buffer.from(signature).toString("base64url")
  }

  let selected: string | null = "chosen"
  let archived: { repositoryId: string; binding: { ownerId: string; connection: string } } | undefined
  let grant: unknown
  let disposed = 0
  let receipt: object | undefined
  const calls: Array<{ name: string; args: unknown }> = []
  const components = { github: {
    connection: {
      forOrganization: makeFunctionReference<"query">("fixture:attached"),
      allow: makeFunctionReference<"mutation">("fixture:allow"),
    },
    sites: {
      publish: makeFunctionReference<"action">("fixture:publish"),
      publication: makeFunctionReference<"action">("fixture:publication"),
    },
  } }
  const pages = pipelineSiteFunctions({
    installed: WITH_GITHUB,
    organization: "jive-sh", mount: "github", module: "pipelineSites", components, repositoryDeploy: true,
    repositoryAccounts: {
      resolve: async (_ctx, mount) => { expect(mount).toBe("github"); return selected },
      list: async () => [],
      observeJob: async () => null,
      reconcileSignIn: async () => null,
    },
  })
  const connectors = connectorFunctions({ organization: "jive-sh", installed: [], components })
  const router = httpRouter()
  installCiHttp(router, { organization: "jive-sh", installed: WITH_GITHUB, pipelineJwks: jwks, operations: { ...pages.ci, ...connectors.ci } })
  const request = async (input: { route: string; bearer: string; args?: object }) => {
    const handler = router.lookup(input.route, "POST")?.[0] as any
    const response: Response = await handler._handler({
      auth: { getUserIdentity: async () => { throw new Error("Use the verified bearer") } },
      runQuery: async (reference: Parameters<typeof getFunctionName>[0], args: object) => {
        const name = getFunctionName(reference)
        if (name === "fixture:attached") return [{ connection: "first" }, { connection: "chosen" }]
        if (name === "pipelineSites:hasPublication") return JSON.stringify(receipt) === JSON.stringify(args)
        expect(name).toBe("pipelineSites:archiveSize")
        return 100
      },
      runMutation: async (reference: Parameters<typeof getFunctionName>[0], args: any) => {
        switch (getFunctionName(reference)) {
          case "pipelineSites:reserveArchive":
            archived = { repositoryId: args.repositoryId, binding: args.binding }
            break
          case "pipelineSites:claimArchive":
            if (args.storageId === "artifact" && archived?.repositoryId === args.repositoryId &&
                archived?.binding.ownerId === args.binding?.ownerId && archived?.binding.connection === args.binding?.connection) return "ticket"
            return null
          case "pipelineSites:disposeArchive":
            disposed++
            archived = undefined
            break
          case "pipelineSites:recordPublication":
            receipt = args
            break
          case "fixture:allow":
            grant = args
            break
          default: throw new Error("Unexpected mutation")
        }
        return null
      },
      storage: { getUrl: async () => "https://example.test/archive" },
      runAction: async (reference: Parameters<typeof getFunctionName>[0], args: unknown) => {
        const name = getFunctionName(reference)
        calls.push({ name, args })
        if (grant === undefined) return { status: "refused", reason: "The holder has no publish grant." }
        return name === "fixture:publish" ? { status: "published", revision: "published-revision" } : { status: "served" }
      },
    }, new Request("https://example.test" + input.route, {
      method: "POST", headers: { Authorization: `Bearer ${input.bearer}` }, body: JSON.stringify(input.args ?? {}),
    }))
    return { status: response.status, body: await response.json() }
  }

  const originalOwner = process.env[GITHUB_OWNER_ID_VARIABLE]
  const originalSite = process.env.CONVEX_SITE_URL
  process.env[GITHUB_OWNER_ID_VARIABLE] = "1001"
  process.env.CONVEX_SITE_URL = "https://example.test"
  try {
    const bearer = await token()
    const publish = (job = bearer, args: object = { archive: "artifact", message: "Deploy docs" }) =>
      request({ route: "/ci/pages/publish", bearer: job, args })
    for (const { claims, status } of [
      { claims: { aud: "jive-organization:other" }, status: 401 },
      { claims: { repository_owner_id: "2002" }, status: 403 },
      { claims: { ref: "refs/heads/feature" }, status: 403 },
      { claims: { job_workflow_ref: "jive-sh/jive/.github/workflows/other.yml@refs/heads/main" }, status: 403 },
      { claims: { workflow_ref: "jive-sh/other/.github/workflows/pipeline.yml@refs/heads/main" }, status: 200 },
      { claims: { workflow_ref: "jive-sh/docs/.github/workflows/pipeline.yml@refs/heads/preview" }, status: 200 },
    ]) {
      expect(await publish(await token(claims))).toMatchObject({ status, body: { status: "refused" } })
    }
    expect((await publish("invalid")).status).toBe(401)
    expect((await publish(bearer, { archive: "artifact", message: "Deploy", id: "jive-sh/server", connection: "first" })).status).toBe(400)

    expect(await request({ route: "/ci/pages/archive-upload-url", bearer })).toMatchObject({ status: 200, body: { status: "ready" } })
    expect(archived).toEqual({ repositoryId: "42", binding: { ownerId: "1001", connection: "chosen" } })
    expect(await publish(await token({
      repository_id: "43", repository: "jive-sh/other", workflow_ref: "jive-sh/other/.github/workflows/pipeline.yml@refs/heads/main",
    }))).toMatchObject({ body: { status: "refused" } })
    for (const pin of ["first", "detached", null]) {
      selected = pin
      expect(await publish()).toMatchObject({ body: { status: "refused" } })
    }
    expect(disposed).toBe(0)
    expect(grant).toBeUndefined()
    expect(calls).toEqual([])

    selected = "chosen"
    expect(await publish()).toEqual({ status: 200, body: { status: "published", revision: "published-revision" } })
    expect(grant).toEqual({
      connection: "chosen", organization: "jive-sh", holder: "pages-deploy:1001:42",
      grants: [{ resourceType: "site", instance: "jive-sh/docs", permission: "publish", immutableId: "42" }],
    })
    expect(disposed).toBe(1)
    const readback = (revision: string) => request({ route: "/ci/pages/publication", bearer, args: { revision } })
    selected = "first"
    expect(await readback("published-revision")).toMatchObject({ body: { status: "refused" } })
    selected = "chosen"
    expect(await readback("unknown-revision")).toMatchObject({ body: { status: "refused" } })
    expect(receipt).toEqual({ ownerId: "1001", repositoryId: "42", connection: "chosen", revision: "published-revision" })
    expect(await request({ route: "/ci/pages/publication", bearer, args: { revision: "published-revision" } })).toEqual({ status: 200, body: { status: "served" } })
    const own = { connection: "chosen", caller: { organization: "jive-sh", holder: "pages-deploy:1001:42" }, id: "jive-sh/docs" }
    expect(calls).toEqual([
      { name: "fixture:publish", args: { ...own, archiveUrl: "https://example.test/archive", message: "Deploy docs" } },
      { name: "fixture:publication", args: { ...own, revision: "published-revision" } },
    ])

    for (const operation of ["publish", "publication"]) {
      expect(await request({ route: "/ci/connectors/call", bearer, args: {
        connection: "github:chosen", module: "sites", function: operation, args: { caller: own.caller },
      } })).toMatchObject({ body: { status: "refused" } })
    }
    expect(calls.length).toBe(2)
  } finally {
    if (originalOwner === undefined) delete process.env[GITHUB_OWNER_ID_VARIABLE]
    else process.env[GITHUB_OWNER_ID_VARIABLE] = originalOwner
    if (originalSite === undefined) delete process.env.CONVEX_SITE_URL
    else process.env.CONVEX_SITE_URL = originalSite
  }
})
