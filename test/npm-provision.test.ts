import { expect, test } from "bun:test"
import { getFunctionName, httpRouter, makeFunctionReference } from "convex/server"
import { Option } from "effect"
import { GITHUB_OWNER_ID_VARIABLE, SHARED_PIPELINE_WORKFLOW_REF } from "../app/ci-gate/claims"
import { GITHUB_ACTIONS_ISSUER, PLAIN, WITH_GITHUB } from "./github-pipeline"
import { installCiHttp } from "../app/ci-gate/http"
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions"
import type { RepositoryAccounts } from "../app/connectors/repository-accounts"
import { CI_NPM_PROVISION_PATH } from "../app/connectors/npm-provision"

test("the npm CI route uses only the signed repository, its pinned account and the exact requested package", async () => {
  const keys = await crypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256",
  }, true, ["sign", "verify"])
  const jwk = { ...await crypto.subtle.exportKey("jwk", keys.publicKey), kid: "fixture", alg: "RS256" }
  const jwks = `data:application/json,${encodeURIComponent(JSON.stringify({ keys: [jwk] }))}`
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const now = Math.floor(Date.now() / 1000)
  const token = async (changes: Record<string, unknown> = {}) => {
    const unsigned = encode({ alg: "RS256", kid: "fixture" }) + "." + encode({
      sub: "repo:acme/repo:environment:latest", iss: GITHUB_ACTIONS_ISSUER, aud: "jive-organization:acme", iat: now, exp: now + 60,
      repository: "acme/repo", repository_id: "101", repository_owner_id: "201", workflow_ref: "acme/repo/.github/workflows/pipeline.yml@refs/heads/main",
      job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF, ref: "refs/heads/main", ref_protected: "true", event_name: "push",
      runner_environment: "github-hosted", environment: "latest", ...changes,
    })
    return unsigned + "." + Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(unsigned))).toString("base64url")
  }
  let pinned: string | null = "npm-connection"
  let provisioned: object = { status: "ready", resource: { name: "@acme/demo" } }
  const pins: unknown[] = []
  const calls: unknown[] = []
  let reads = 0
  const mounted = "packageRegistryNpm"
  const config = {
    ...CONNECTOR_DEFAULTS,
    organization: "acme",
    installed: [{ ...PLAIN, mount: mounted, identity: { system: "npm", name: "npm", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" as const } } as never }],
    components: {
      [mounted]: {
        packages: { create: makeFunctionReference<"action">("fixture:createPackage") },
        resource: { instanceId: makeFunctionReference<"query">("fixture:packageInstance") },
      },
    },
    maybeRepositoryAccounts: Option.some<RepositoryAccounts>({
      resolve: async (_ctx, mount, repo) => { pins.push({ mount, repo }); return pinned },
      list: async () => [],
      observeJob: async () => null,
      reconcileSignIn: async () => null,
    }),
  } satisfies Parameters<typeof connectorFunctions>[0]
  const connectors = connectorFunctions(config)
  const http = httpRouter()
  installCiHttp(http, { organization: "acme", installed: WITH_GITHUB, pipelineJwks: jwks, operations: connectors.ci })
  const optedIn = httpRouter()
  installCiHttp(optedIn, { organization: "acme", installed: WITH_GITHUB, pipelineJwks: jwks,
    operations: connectorFunctions({ ...config, npmProvisionOnUnprotectedRef: true }).ci })
  const request = async (bearer: string, body: unknown = { packageName: "@acme/demo" }, router = http): Promise<Response> => {
    const handler = router.lookup(CI_NPM_PROVISION_PATH, "POST")?.[0] as any
    return handler._handler({
      auth: { getUserIdentity: async () => { throw new Error("Use the verified bearer") } },
      runAction: async (ref: Parameters<typeof getFunctionName>[0], args: unknown) => {
        expect(getFunctionName(ref)).toBe("fixture:createPackage")
        calls.push(args)
        return provisioned
      },
      runQuery: async (ref: Parameters<typeof getFunctionName>[0], args: unknown) => {
        expect(getFunctionName(ref)).toBe("fixture:packageInstance")
        expect(args).toEqual({ packageName: "@acme/demo" })
        reads++
        return "npm-package"
      },
    }, new Request("https://example.test" + CI_NPM_PROVISION_PATH, {
      method: "POST", headers: { Authorization: `Bearer ${bearer}` }, body: JSON.stringify(body),
    }))
  }
  const previousOwner = process.env[GITHUB_OWNER_ID_VARIABLE]
  process.env[GITHUB_OWNER_ID_VARIABLE] = "201"
  try {
    const signed = await token()
    expect((await request("forged")).status).toBe(401)
    expect((await request(await token({ aud: "jive-organization:other" }))).status).toBe(401)
    for (const changes of [{ repository_owner_id: "202" }, { environment: undefined }, { ref: "refs/heads/other" }]) {
      expect((await request(await token(changes))).status).toBe(403)
    }
    expect((await request(signed, { packageName: "@acme/demo", environment: "stolen", repository: "acme/other" })).status).toBe(400)
    expect(await (await request(await token({ ref_protected: false }))).json()).toMatchObject({ status: "refused" })
    expect(pins.length).toBe(0)
    expect(calls.length).toBe(0)

    const expectedArgs = {
      connection: "npm-connection",
      caller: { organization: "acme", holder: "repository:101" },
      spec: { name: "@acme/demo", access: "public", publishers: [{ repository: { owner: "acme", name: "repo" }, workflowFile: "pipeline.yml", environment: "latest" }] },
    }
    expect(await (await request(signed)).json()).toEqual({ status: "ready", instanceId: "npm-package", instance: { packageName: "@acme/demo" } })
    expect(calls).toEqual([expectedArgs])
    expect(pins).toEqual([{ mount: mounted, repo: { id: "101", name: "acme/repo" } }])

    pinned = null
    expect(await (await request(signed)).json()).toMatchObject({ status: "refused", reason: expect.stringContaining("no pinned") })
    expect(calls.length).toBe(1)
    pinned = "npm-connection"
    provisioned = { status: "refused", reason: "The repository has no grant." }
    expect(await (await request(signed)).json()).toEqual(provisioned)
    provisioned = { status: "personNeeded", reason: "Confirm", url: "https://example.test/approval" }
    expect(await (await request(signed)).json()).toEqual({ status: "refused", reason: "npm requires interactive confirmation before provisioning can continue." })
    provisioned = {
      status: "passkeyApproval",
      reason: "npm asks for its security key",
      url: "https://www.npmjs.com/login/cli/secret-session",
      rpId: "www.npmjs.com",
      passkeyId: "cred-123",
    }
    expect(await (await request(signed)).json()).toEqual({ status: "refused", reason: "npm requires passkey approval before provisioning can continue." })
    expect(reads).toBe(1)

    const unprotected = await token({ ref_protected: false })
    provisioned = { status: "refused", reason: "The repository has no grant." }
    expect(await (await request(unprotected, undefined, optedIn)).json()).toEqual(provisioned)
    expect(calls.at(-1)).toEqual(expectedArgs)
    expect((await request(await token({ ref: "refs/heads/other", ref_protected: false }), undefined, optedIn)).status).toBe(403)
    expect((await request(await token({ environment: undefined, ref_protected: false }), undefined, optedIn)).status).toBe(403)
  } finally {
    if (previousOwner === undefined) delete process.env[GITHUB_OWNER_ID_VARIABLE]
    else process.env[GITHUB_OWNER_ID_VARIABLE] = previousOwner
  }
})

test("generic connector calls cannot bypass signed npm publisher selection", async () => {
  const type = makeFunctionReference<"query">("fixture:npmTypes")
  const attached = makeFunctionReference<"query">("fixture:npmAttached")
  const connector = connectorFunctions({
    ...CONNECTOR_DEFAULTS, organization: "acme",
    installed: [{ ...PLAIN, mount: "npm", identity: { system: "npm", name: "npm", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" as const } } as never }, ...WITH_GITHUB],
    components: { npm: { connection: { types: type, forOrganization: attached } } },
  })
  const now = Math.floor(Date.now() / 1000)
  const ctx = {
    auth: { getUserIdentity: async () => ({
      issuer: GITHUB_ACTIONS_ISSUER, repository: "acme/repo", repository_id: "101", repository_owner_id: "201",
      workflow_ref: "acme/repo/.github/workflows/pipeline.yml@refs/heads/main", job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
      ref: "refs/heads/main", event_name: "push", runner_environment: "github-hosted", iat: now, environment: "latest",
    }) },
    runQuery: async (reference: Parameters<typeof getFunctionName>[0]) =>
      getFunctionName(reference) === "fixture:npmTypes" ? [{ provider: "package-registry", type: "package" }] : [{ connection: "selected" }],
  } as unknown as Parameters<typeof connector.ci["/ci/connectors/call"]>[0]
  const previousOwner = process.env[GITHUB_OWNER_ID_VARIABLE]
  process.env[GITHUB_OWNER_ID_VARIABLE] = "201"
  try {
    for (const operation of [
      { function: "create", args: { spec: { publishers: [] } } },
      { function: "update", args: { changes: { publishers: [] } } },
    ]) {
      const result = await connector.ci["/ci/connectors/call"](ctx, { connection: "npm:selected", module: "packages", ...operation }, {} as never)
      expect(result).toEqual({ status: "refused", reason: `Use ${CI_NPM_PROVISION_PATH} for repository-bound npm publishers.` })
    }
  } finally {
    if (previousOwner === undefined) delete process.env[GITHUB_OWNER_ID_VARIABLE]
    else process.env[GITHUB_OWNER_ID_VARIABLE] = previousOwner
  }
})
