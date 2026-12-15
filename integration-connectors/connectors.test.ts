import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { ConvexHttpClient } from "convex/browser"
import { makeFunctionReference } from "convex/server"
import type { Infer } from "convex/values"
import { Effect, pipe, Redacted } from "effect"
import { ChildProcessSpawner } from "effect/process"
import * as connector from "jive-abstract-connector"
import type { connectorGroupsValidator } from "../app/index"
import { ConvexCliDeployer } from "../src/deploy/convex-deployer"

/**
 * An organization's connectors and its CI gate on a real Convex backend, local and anonymous, on ports of its own
 * (3274 and 3275): two real connector components (GitHub's, which also hosts Pages sites, and DigitalOcean's) installed with `installConnectors`,
 * pushed by the real deployer, with GitHub and Jive replaced by key pairs this run makes, so nothing but this test can
 * sign a token the backend trusts, and GitHub's API replaced by a server on this machine that records every call.
 * Run by hand with `bun run test:integration`: this package's pipeline runs no backend.
 */
setDefaultTimeout(240_000)
const directory = import.meta.dir
const home = resolve(directory, "../.home-connectors")
const url = "http://127.0.0.1:3274"
const site = "http://127.0.0.1:3275"
const environment = {
  PATH: process.env.PATH ?? "", HOME: home, TMPDIR: resolve(home, "tmp"), CONVEX_TMPDIR: resolve(home, "tmp"), CONVEX_AGENT_MODE: "anonymous",
}
const convexCli = resolve(directory, "../node_modules/.bin/convex")
const ORGANIZATION = "fixture"
const OWNER_ID = "1001"
const GITHUB_ACCESS_TOKEN = "gho_fixtureSecretAccessToken0123456789"
const MEMBER_ACCESS_TOKEN = "gho_fixtureMemberAccessToken0123456789"
const IMPORTED_ACCESS_TOKEN = "gho_importedConnectionToken42"
const memberRepository = { id: "84", name: "fixture-gh/member-site" }
let backend: ReturnType<typeof Bun.spawn> | undefined
let adminKey = ""

// ---- the run's own GitHub and Jive -------------------------------------------------------------------------------

const encode = (value: string | Uint8Array) => Buffer.from(value).toString("base64url")
const dataUri = (jwks: unknown) => `data:text/plain;charset=utf-8;base64,${Buffer.from(JSON.stringify(jwks)).toString("base64")}`
const rsa = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }
const github = (await crypto.subtle.generateKey(rsa, true, ["sign", "verify"])) as CryptoKeyPair
const impostor = (await crypto.subtle.generateKey(rsa, true, ["sign", "verify"])) as CryptoKeyPair
const jive = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair
const githubJwks = { keys: [{ ...(await crypto.subtle.exportKey("jwk", github.publicKey)), kid: "github-1", alg: "RS256", use: "sig" }] }
const jiveJwks = { keys: [{ ...(await crypto.subtle.exportKey("jwk", jive.publicKey)), kid: "jive-1", alg: "ES256", use: "sig" }] }
/** The key Jive signs the app's access tokens with, published apart from the workers' in this test so each provider is told apart. */
const access = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair
const accessJwks = { keys: [{ ...(await crypto.subtle.exportKey("jwk", access.publicKey)), kid: "access-1", alg: "ES256", use: "sig" }] }

const signed = async (input: { readonly claims: Record<string, unknown>; readonly key: CryptoKey; readonly alg: "RS256" | "ES256"; readonly kid: string; readonly typ?: string }) => {
  const body = `${encode(JSON.stringify({ alg: input.alg, typ: input.typ ?? "JWT", kid: input.kid }))}.${encode(JSON.stringify(input.claims))}`
  const algorithm = input.alg === "RS256" ? { name: "RSASSA-PKCS1-v1_5" } : { name: "ECDSA", hash: "SHA-256" }
  return `${body}.${encode(new Uint8Array(await crypto.subtle.sign(algorithm, input.key, new TextEncoder().encode(body))))}`
}
const now = () => Math.floor(Date.now() / 1000)
/** A GitHub Actions ID token of a deploy job of the shared pipeline on the fixture organization's repository's main. */
const jobClaims = (change: Record<string, unknown> = {}) => ({
  iss: "https://token.actions.githubusercontent.com", aud: `jive-organization:${ORGANIZATION}`, sub: "repo:fixture-gh/site:environment:Production",
  repository_id: "42", repository_owner_id: OWNER_ID, repository: "fixture-gh/site",
  workflow_ref: "fixture-gh/site/.github/workflows/pipeline.yml@refs/heads/main", job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/heads/main", ref_protected: "true", event_name: "push", runner_environment: "github-hosted", environment: "Production",
  iat: now() - 10, nbf: now() - 10, exp: now() + 300, ...change,
})
const jobToken = (change: Record<string, unknown> = {}, key: CryptoKey = github.privateKey) => signed({ claims: jobClaims(change), key, alg: "RS256", kid: "github-1" })
/** The app's access token as Jive's server signs it for a person of the organization (the Org access tokens thread's shape). */
const personToken = (change: Record<string, unknown> = {}, key: CryptoKey = access.privateKey) => signed({
  claims: { iss: "https://api.jive.sh", aud: `jive-organization-access:${ORGANIZATION}`, sub: "account-7", organization: ORGANIZATION, role: "owner", iat: now(), exp: now() + 600, ...change },
  key, alg: "ES256", kid: key === access.privateKey ? "access-1" : "jive-1", typ: "jive-organization-access+jwt",
})
/** A worker's token as Jive's server signs it: the workers' key and audience, a device and a purpose, and no role. */
const workerToken = (change: Record<string, unknown> = {}) => signed({
  claims: { iss: "https://api.jive.sh", aud: `jive-organization:${ORGANIZATION}`, sub: "account-7", organization: ORGANIZATION, device: "d1", deviceName: "box", purpose: "work", workflows: ["flow"], iat: now(), exp: now() + 600, ...change },
  key: jive.privateKey, alg: "ES256", kid: "jive-1",
})

// ---- GitHub's API, on this machine ---------------------------------------------------------------------------------

const githubCalls: Array<{ readonly path: string; readonly account: string }> = []
const fixtureAccounts = new Map<string, string>()
fixtureAccounts.set(`Bearer ${GITHUB_ACCESS_TOKEN}`, "primary")
fixtureAccounts.set(`Bearer ${MEMBER_ACCESS_TOKEN}`, "member")
fixtureAccounts.set(`Bearer ${IMPORTED_ACCESS_TOKEN}`, "imported")
const githubApi = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname
    if (path === "/fixture-jwks") return Response.json(githubJwks)
    const account = fixtureAccounts.get(request.headers.get("authorization") ?? "") ?? "unknown"
    githubCalls.push({ path, account })
    if (request.method === "GET" && path === `/repos/${memberRepository.name}`) {
      if (account === "primary") return Response.json({ message: GITHUB_ACCESS_TOKEN }, { status: 503 })
      if (account === "member") return Response.json({
        id: Number(memberRepository.id), full_name: memberRepository.name, name: "member-site",
        owner: { id: Number(OWNER_ID), login: "fixture-gh" }, visibility: "private", default_branch: "main",
        html_url: `https://github.com/${memberRepository.name}`,
      })
    }
    return Response.json({ message: "Not Found" }, { status: 404 })
  },
})

// ---- the backend ---------------------------------------------------------------------------------------------------

/** The CLI against the local backend as its admin, the way a deploy reaches a self-hosted server. */
const adminEnvironment = () => ({ ...environment, CONVEX_DEPLOYMENT: "", CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey })
const cli = async (args: ReadonlyArray<string>, stdin?: string): Promise<string> => {
  const child = Bun.spawn([convexCli, ...args], { cwd: directory, env: adminEnvironment(), stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (exitCode !== 0) throw new Error(`convex ${args[0]} ${args[1] ?? ""} failed: ${stderr}`)
  return stdout
}
const runAdmin = async (fn: string, args: unknown, component?: string) =>
  JSON.parse((await cli(["run", ...(component === undefined ? [] : ["--component", component]), fn, JSON.stringify(args)])).trim() || "null")

const deploy = () => Effect.runPromise(pipe(Effect.gen(function* () {
  const deployer = new ConvexCliDeployer({ spawner: yield* ChildProcessSpawner.ChildProcessSpawner, convex: convexCli, cwd: directory, base: { PATH: environment.PATH, HOME: home } })
  yield* Effect.gen(() => deployer.deploy({ hosting: "selfHosted", url, adminKey: Redacted.make(adminKey) }, { organization: ORGANIZATION, githubOwner: { id: OWNER_ID, login: "fixture-gh" }, bindings: [] }))
}), Effect.provide(BunServices.layer)))

beforeAll(async () => {
  rmSync(resolve(directory, ".convex"), { recursive: true, force: true })
  mkdirSync(resolve(home, "tmp"), { recursive: true })
  const logPath = resolve(home, `connectors-${Date.now()}.log`)
  writeFileSync(logPath, "")
  const log = Bun.file(logPath)
  // Let the CLI provision its local backend, then run the binary without a function-push watcher.
  const setup = Bun.spawn([convexCli, "dev", "--once", "--skip-push", "--local-cloud-port", "3274", "--local-site-port", "3275"], {
    cwd: directory, env: environment, stdout: log, stderr: log,
  })
  if (await setup.exited !== 0) throw new Error(`Local Convex setup failed. See ${logPath}`)
  const state = resolve(directory, ".convex/local/default")
  const config = await Bun.file(resolve(state, "config.json")).json() as {
    adminKey: string; backendVersion: string; deploymentName: string; instanceSecret: string
  }
  const binary = resolve(home, ".cache/convex/binaries", config.backendVersion, "convex-local-backend")
  backend = Bun.spawn([
    binary, "--interface", "127.0.0.1", "--port", "3274", "--site-proxy-port", "3275",
    "--instance-name", config.deploymentName, "--instance-secret", config.instanceSecret, "--disable-beacon",
    "--local-storage", resolve(state, "convex_local_storage"), resolve(state, "convex_local_backend.sqlite3"),
  ], { cwd: directory, env: environment, stdout: "ignore", stderr: log })
  writeFileSync(resolve(home, "backend.pid"), String(backend.pid))
  const deadline = Date.now() + 30_000
  while (backend.exitCode === null && Date.now() < deadline) {
    const response = await fetch(url + "/instance_name", { signal: AbortSignal.timeout(1_000) }).catch(() => null)
    if (response?.ok && (await response.text()) === config.deploymentName) {
      adminKey = config.adminKey
      break
    }
    await Bun.sleep(500)
  }
  if (!adminKey) throw new Error(`Local Convex backend did not start at ${url}. See ${logPath}`)
  await cli(["env", "set", "GITHUB_ACTIONS_JWKS"], dataUri(githubJwks))
  await cli(["env", "set", "JIVE_JWKS"], dataUri(jiveJwks))
  await cli(["env", "set", "JIVE_ACCESS_JWKS"], dataUri(accessJwks))
  await cli(["env", "set", "GITHUB_API_URL"], githubApi.url.origin)
  await cli(["env", "set", "CI_FIXTURE_JWKS"], githubApi.url.origin + "/fixture-jwks")
  await deploy()
})

afterAll(async () => {
  backend?.kill("SIGTERM")
  await backend?.exited
  githubApi.stop(true)
})

const client = (token: string | null) => {
  const one = new ConvexHttpClient(url)
  if (token !== null) one.setAuth(token)
  return one
}
/** What the server answers a caller; a token Convex itself refuses (another key, audience, issuer, an expired one) is a refusal too. */
const answer = async (call: () => Promise<unknown>): Promise<any> => {
  try {
    return await call()
  } catch (error) {
    return { status: "refused", reason: `the backend refused the token: ${String(error).slice(0, 120)}` }
  }
}
const ci = async (token: string | null, path: string, args: Record<string, unknown> = {}) => {
  const headers = new Headers({ "Content-Type": "application/json" })
  if (token !== null) headers.set("Authorization", "Bearer " + token)
  const response = await fetch(site + path, { method: "POST", headers, body: JSON.stringify(args) })
  const body = await response.text()
  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new Error(path + " returned HTTP " + response.status + " " + body.slice(0, 250))
  }
  return { status: response.status, body: JSON.parse(body) }
}
const callerAs = async (token: string | null) => (await ci(token, "/ci/caller")).body
const action = async (token: string | null, name: string, args: Record<string, unknown>) => {
  const path: Record<string, string> = {
    "connectors:call": "/ci/connectors/call",
    "connectors:issue": "/ci/connectors/issue",
    "compute:get": "/ci/compute/get",
    "compute:run": "/ci/compute/run",
    "compute:remove": "/ci/compute/remove",
    "pipelineSites:publish": "/ci/pages/publish",
    "pipelineSites:publication": "/ci/pages/publication",
  }
  if (path[name] && (name.startsWith("pipelineSites:") || token !== null && JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).iss === "https://token.actions.githubusercontent.com")) return (await ci(token, path[name]!, args)).body
  return answer(() => client(token).action(makeFunctionReference<"action">(name), args))
}

// ---- the deploy ----------------------------------------------------------------------------------------------------

describe("the deploy", () => {
  test("gives the server its own CONNECTION_KEY, which a second deploy keeps", async () => {
    const first = (await cli(["env", "get", "CONNECTION_KEY"])).trim()
    expect(first).toMatch(/^1:[A-Za-z0-9+/]{43}=$/)
    await deploy()
    expect((await cli(["env", "get", "CONNECTION_KEY"])).trim()).toBe(first)
  })

  test("sets the gate's GitHub owner and the compute connector's report address to this server's own route", async () => {
    expect((await cli(["env", "get", "ORGANIZATION_GITHUB_OWNER_ID"])).trim()).toBe(OWNER_ID)
    expect((await cli(["env", "get", "WORKER_REPORT_URL"])).trim()).toBe(`${site}/connectors/compute/digitalocean/worker-report`)
  })
})

// ---- the CI gate ---------------------------------------------------------------------------------------------------

describe("the CI gate", () => {
  test("lets in a deploy job of the organization's own repository, as that repository", async () => {
    expect(await callerAs(await jobToken())).toEqual({ status: "allowed", kind: "job", holder: "repository:42" })
  })

  test.each([
    { name: "a job of another organization's repository", change: { repository_owner_id: "2002", repository: "other-org/site", repository_id: "77" } },
    { name: "a pull request's run", change: { event_name: "pull_request", ref: "refs/pull/3/merge" } },
    { name: "another workflow", change: { workflow_ref: "fixture-gh/site/.github/workflows/release.yml@refs/heads/main" } },
    { name: "a job whose steps aren't the shared pipeline's", change: { job_workflow_ref: "fixture-gh/site/.github/workflows/pipeline.yml@refs/heads/main" } },
    { name: "another branch", change: { ref: "refs/heads/feature" } },
    { name: "a self-hosted runner", change: { runner_environment: "self-hosted" } },
    { name: "a build job, with no environment", change: { environment: undefined } },
    { name: "a token issued over an hour ago that GitHub still lets live", change: { iat: now() - 3_700, nbf: now() - 3_700 } },
  ])("refuses $name", async ({ change }) => {
    expect((await ci(await jobToken(change), "/ci/caller")).status).toBe(403)
  })

  test.each([
    { name: "a token GitHub didn't sign", token: () => jobToken({}, impostor.privateKey) },
    { name: "a token for another organization's audience", token: () => jobToken({ aud: "jive-organization:other" }) },
    { name: "a token for Jive's own API", token: () => jobToken({ aud: "https://api.jive.sh" }) },
    { name: "an expired token", token: () => jobToken({ iat: now() - 600, nbf: now() - 600, exp: now() - 60 }) },
    { name: "no token", token: async () => null },
  ])("refuses $name before anything reads it", async ({ token }) => {
    expect((await ci(await token(), "/ci/caller")).status).toBe(401)
  })
})

// ---- connections, stored as a sign-in stores them ------------------------------------------------------------------

type Resource = { readonly provider: string; readonly resourceType: string }
/** Every resource type a GitHub sign-in can enable: organizations and repositories, and Pages sites. */
const GITHUB_RESOURCES: ReadonlyArray<Resource> = [
  { provider: "git-host", resourceType: "organization" }, { provider: "git-host", resourceType: "repository" }, { provider: "static-site-host", resourceType: "site" },
]
const DIGITALOCEAN_RESOURCES: ReadonlyArray<Resource> = [{ provider: "compute", resourceType: "worker" }, { provider: "compute", resourceType: "filesystem" }]

/** Stores a connection the way a sign-in does, sealed under this server's key for `organization`, as its admin can. */
const storeConnection = async (input: { readonly mount: string; readonly system: string; readonly organization: string; readonly reach: ReadonlyArray<string>; readonly blob: string; readonly account: string; readonly resources: ReadonlyArray<Resource> }) => {
  const key = (await cli(["env", "get", "CONNECTION_KEY"])).trim()
  const sealed = await connector.seal(key, input.blob, JSON.stringify([input.organization, input.system]))
  if (typeof sealed === "string") throw new Error(`sealing failed: ${sealed}`)
  const stored = await runAdmin("connection:store", {
    organization: input.organization, system: input.system, account: { id: input.account, name: input.account }, reach: input.reach,
    sealed: sealed.sealed, keyVersion: sealed.keyVersion, expiresAt: null, refreshable: false, resources: input.resources,
  }, input.mount)
  return stored.connection as string
}

/** The organization's connections, as its own inventory reads them from its connectors (`connectors:connections`). */
const organizationConnections = async () =>
  (await runAdmin("connectors:connections", {})) as ReadonlyArray<{ readonly connection: string; readonly system: string; readonly types: ReadonlyArray<{ readonly provider: string; readonly type: string }> }>

// ---- a repository's site, published by its own deploy job --------------------------------------------------------
// GitHub's connector also hosts the organization's Pages sites, so these run before the connectors' tests below: the
// first of them needs an organization that hasn't connected GitHub yet.

describe("pipeline sites", () => {
  const upload = async (token: string) => {
    const ready = (await ci(token, "/ci/pages/archive-upload-url")).body
    expect(ready).toMatchObject({ status: "ready" })
    const request = { method: "POST", headers: { "content-type": "application/gzip" }, body: new Uint8Array([31, 139, 8, 0]) }
    const [first, second] = await Promise.all([fetch(ready.uploadUrl, request), fetch(ready.uploadUrl, request)])
    expect([first.status, second.status].sort()).toEqual([200, 403])
    const stored = first.ok ? first : second
    return ((await stored.json()) as { storageId: string }).storageId
  }
  const archiveStored = async (archive: string) => (await runAdmin("pipelineSites:archiveSize", { archive })) !== null
  const publish = (token: string | null, archive: string) => action(token, "pipelineSites:publish", { archive, message: "docs at main" })

  test.each([false, true])("interrupted upload cleanup only deletes an unambiguous marker (duplicate: %s)", async (duplicate) => {
    const { ticket, storageId, unrelated } = await runAdmin("pipelineSites:interruptedUpload", { duplicate })
    expect(await archiveStored(storageId)).toBe(true)
    expect(await archiveStored(unrelated)).toBe(true)
    await runAdmin("pipelineSites:ageInterruptedUpload", { ticket })
    await runAdmin("pipelineSites:expireArchive", { ticket })
    expect(await archiveStored(storageId)).toBe(duplicate)
    expect(await archiveStored(unrelated)).toBe(true)
  })

  test("gives an upload address only to a job the gate lets in", async () => {
    expect((await ci(null, "/ci/pages/archive-upload-url")).status).toBe(401)
    expect((await ci(await jobToken({ event_name: "pull_request" }), "/ci/pages/archive-upload-url")).status).toBe(403)
    expect((await ci(await personToken(), "/ci/pages/archive-upload-url")).status).toBe(401)
    expect((await ci(await jobToken(), "/ci/pages/archive-upload-url", { repositoryId: "1000" })).status).toBe(400)
  })

  test("refuses while the organization has no GitHub Pages connection, and leaves the archive intact", async () => {
    const archive = await upload(await jobToken())
    expect(await publish(await jobToken(), archive)).toEqual({ status: "refused", reason: "the organization has no GitHub Pages connection" })
    expect(await archiveStored(archive)).toBe(true)
  })

  describe("with the organization's GitHub Pages connection", () => {
    let pages = ""
    beforeAll(async () => {
      pages = await storeConnection({ mount: "github", system: "github", organization: ORGANIZATION, reach: ["fixture-gh"], account: "fixture-gh", resources: GITHUB_RESOURCES, blob: JSON.stringify({ accessToken: GITHUB_ACCESS_TOKEN, refreshToken: null }) })
    })

    test("a job whose repository holds no publish grant publishes nothing, GitHub is never asked, and the archive is deleted", async () => {
      const archive = await upload(await jobToken())
      const before = githubCalls.length
      const refused = await publish(await jobToken(), archive)
      expect(refused.status).toBe("refused")
      expect(refused.reason).toContain("repository:42 has no grant")
      expect(githubCalls.length).toBe(before)
      expect(await archiveStored(archive)).toBe(false)
    })

    test("with its grant, the job publishes its own repository's site, named from its token, and the archive is deleted", async () => {
      expect(await action(await personToken(), "connectors:allow", {
        connection: `github:${pages}`, holder: { repository: "42" }, grants: [{ resourceType: "site", instance: "fixture-gh/site", permission: "publish" }],
      })).toEqual({ status: "allowed", holder: "repository:42" })
      const archive = await upload(await jobToken())
      const before = githubCalls.length
      const answered = await publish(await jobToken(), archive)
      // The fake GitHub has no such site, so the connector answers missing, which comes back as a refusal.
      expect(answered).toEqual({ status: "refused", reason: "the repository fixture-gh/site has no GitHub Pages site" })
      expect(githubCalls.slice(before).length).toBeGreaterThan(0)
      expect(githubCalls.slice(before).every(({ path, account }) => path.includes("fixture-gh/site") && account === "primary")).toBe(true)
      expect(JSON.stringify(answered)).not.toContain(GITHUB_ACCESS_TOKEN)
      expect(await archiveStored(archive)).toBe(false)
    })

    test("a valid job of another repository leaves the archive intact", async () => {
      const archive = await upload(await jobToken())
      const other = { repository_id: "43", repository: "fixture-gh/docs", workflow_ref: "fixture-gh/docs/.github/workflows/pipeline.yml@refs/heads/main" }
      expect(await publish(await jobToken(other), archive)).toEqual({ status: "refused", reason: "No available Pages archive is bound to this repository." })
      expect(await archiveStored(archive)).toBe(true)
    })

    test("a job of another repository of the organization can't use that grant", async () => {
      const other = { repository_id: "43", repository: "fixture-gh/docs", workflow_ref: "fixture-gh/docs/.github/workflows/pipeline.yml@refs/heads/main" }
      const archive = await upload(await jobToken(other))
      const before = githubCalls.length
      expect((await publish(await jobToken(other), archive)).reason).toContain("repository:43 has no grant")
      expect(githubCalls.length).toBe(before)
    })

    test("a job of another organization, or a pull request's run, leaves the fixture archive intact", async () => {
      const archive = await upload(await jobToken())
      expect(await archiveStored(archive)).toBe(true)
      for (const change of [{ repository_owner_id: "2002", repository: "other-org/site" }, { event_name: "pull_request" }]) {
        expect((await publish(await jobToken(change), archive)).status).toBe("refused")
        expect(await archiveStored(archive)).toBe(true)
      }
    })

    test("an archive over 20 MiB is refused before the connector is asked", async () => {
      const before = githubCalls.length
      const ready = (await ci(await jobToken(), "/ci/pages/archive-upload-url")).body
      const stored = await fetch(ready.uploadUrl, { method: "POST", headers: { "content-type": "application/gzip" }, body: new Uint8Array(20 * 1024 * 1024 + 1) })
      expect({ status: stored.status, body: (await stored.text()).slice(0, 250) }).toMatchObject({ status: 413 })
      expect(githubCalls.length).toBe(before)
    })

    test("publication asks about the job's own site, through the same gate", async () => {
      expect((await action(await jobToken({ ref: "refs/heads/x" }), "pipelineSites:publication", { revision: "r1" })).status).toBe("refused")
      expect((await action(await jobToken(), "pipelineSites:publication", { revision: "r1" })).status).toBe("refused")
    })

    test("only an owner grants on a connection", async () => {
      const grants = [{ resourceType: "site", instance: "fixture-gh/site", permission: "publish" }]
      for (const token of [await personToken({ role: "member" }), await jobToken()]) {
        expect(await action(token, "connectors:allow", { connection: `github:${pages}`, holder: { repository: "42" }, grants })).toMatchObject({ status: "refused" })
      }
    })
  })
})

// ---- the organization's connectors ---------------------------------------------------------------------------------

describe("the organization's connectors", () => {
  let own = ""
  let others = ""
  let readPermission = ""
  beforeAll(async () => {
    // The same account as the Pages connection above, so the connector keeps its connection.
    own = await storeConnection({ mount: "github", system: "github", organization: ORGANIZATION, reach: ["fixture-gh"], account: "fixture-gh", resources: GITHUB_RESOURCES, blob: JSON.stringify({ accessToken: GITHUB_ACCESS_TOKEN, refreshToken: null }) })
    others = await storeConnection({ mount: "github", system: "github", organization: "other", reach: ["other-gh"], account: "other-gh", resources: GITHUB_RESOURCES, blob: JSON.stringify({ accessToken: "gho_otherOrganizationsToken", refreshToken: null }) })
    const types = (await runAdmin("connection:types", {}, "github")) as ReadonlyArray<{ type: string; permissions: ReadonlyArray<string> }>
    readPermission = types.find(({ type }) => type === "repository")!.permissions.find((permission) => permission === "read")!
  })

  test("the inventory lists this organization's connections with their system and provider/type pairs, and no other organization's", async () => {
    const connections = (await runAdmin("connectors:connections", {})) as ReadonlyArray<{ connection: string; system: string; types: ReadonlyArray<{ provider: string; type: string }> }>
    expect(connections.map(({ connection, system }) => ({ connection, system }))).toEqual([{ connection: `github:${own}`, system: "github" }])
    expect(connections[0]!.types).toContainEqual({ provider: "git-host", type: "repository" })
    expect(JSON.stringify(connections)).not.toContain(GITHUB_ACCESS_TOKEN)
  })

  test("the inventory and the connection-reading functions are no caller's", async () => {
    await expect(client(await jobToken()).query(makeFunctionReference<"query">("connectors:connections"), {})).rejects.toThrow("Could not find public function")
    await expect(client(await personToken()).query(makeFunctionReference<"query">("connectors:serverEnvironment"), {})).rejects.toThrow("Could not find public function")
  })

  const get = (token: string | null, connection = `github:${own}`) =>
    action(token, "connectors:call", { connection, module: "repositories", function: "get", args: { id: "fixture-gh/site" } })

  test("a job of the organization with no grant gets nothing, and GitHub is never asked", async () => {
    const before = githubCalls.length
    const refused = await get(await jobToken())
    expect(refused.status).toBe("refused")
    expect(refused.reason).toContain("repository:42 has no grant")
    expect(githubCalls.length).toBe(before)
  })

  test("once its repository holds a grant, the job's call reaches GitHub with the connection's token, which no answer holds", async () => {
    await runAdmin("connection:allow", { connection: own, organization: ORGANIZATION, holder: "repository:42", grants: [{ resourceType: "repository", instance: "fixture-gh/site", permission: readPermission }] }, "github")
    const before = githubCalls.length
    const answered = await get(await jobToken())
    expect(answered).toEqual({ status: "missing" })
    expect(githubCalls.slice(before).map(({ path }) => path)).toContain("/repos/fixture-gh/site")
    expect(githubCalls.slice(before).every(({ account }) => account === "primary")).toBe(true)
    expect(JSON.stringify(answered)).not.toContain(GITHUB_ACCESS_TOKEN)
  })

  test("the grant is the repository's: another organization's job, another branch or a person without a grant of their own gets nothing", async () => {
    const before = githubCalls.length
    for (const token of [await jobToken({ repository_owner_id: "2002", repository: "other-org/site" }), await jobToken({ ref: "refs/heads/feature" }), await personToken()]) {
      expect((await get(token)).status).toBe("refused")
    }
    expect(githubCalls.length).toBe(before)
  })

  test("the grant covers only what it names", async () => {
    const before = githubCalls.length
    const refused = await action(await jobToken(), "connectors:call", { connection: `github:${own}`, module: "repositories", function: "get", args: { id: "fixture-gh/other" } })
    expect(refused.reason).toContain("has no grant")
    expect(githubCalls.length).toBe(before)
  })

  test("another organization's connection in the same connector is reached by no one here", async () => {
    await runAdmin("connection:allow", { connection: others, organization: "other", holder: "repository:42", grants: [{ resourceType: "repository", instance: "*", permission: readPermission }] }, "github")
    const before = githubCalls.length
    expect(await get(await jobToken(), `github:${others}`)).toEqual({ status: "refused", reason: "that is no connection of this organization's" })
    expect(githubCalls.length).toBe(before)
  })

  test("no caller grants itself, connects, disconnects or opens a connection through the gate", async () => {
    for (const target of [
      { module: "connection", function: "allow", args: { organization: ORGANIZATION, holder: "repository:42", grants: [] } },
      { module: "connection", function: "disconnect", args: { organization: ORGANIZATION } },
      { module: "connection", function: "sealedOf", args: { organization: ORGANIZATION } },
      { module: "deviceSignIn", function: "start", args: {} },
      { module: "repositories", function: "get", args: { id: "fixture-gh/site", caller: { holder: "account:root", organization: ORGANIZATION } } },
    ]) {
      expect((await action(await personToken(), "connectors:call", { connection: `github:${own}`, ...target })).status).toBe("refused")
    }
    expect(await runAdmin("connection:status", { connection: own, organization: ORGANIZATION }, "github")).toMatchObject({ status: "connected" })
  })

  test("a worker's token, which names no role, is no caller", async () => {
    expect((await get(await workerToken())).status).toBe("refused")
    // Even claiming a role, a worker's token is no person's.
    expect((await answer(async () => client(await workerToken({ role: "owner" })).query(makeFunctionReference<"query">("connectors:caller"), {}))).status).toBe("refused")
    expect((await get(await workerToken({ role: "owner" }))).status).toBe("refused")
  })

  // The frozen dependencies still use the legacy contract. When testing the candidate, require the
  // mounted GitHub component to return the code declared by the organization's connector library.
  const coded = Object.hasOwn(connector, "getRefusal")
  test(`a member's grant, refusal and revocation leave the automation account pinned (${coded ? "coded" : "legacy"} refusals)`, async () => {
    await runAdmin("connectors:observe", memberRepository)
    await runAdmin("connectors:reconcile", { mount: "github", activate: true })
    const second = await storeConnection({
      mount: "github", system: "github", organization: ORGANIZATION, reach: ["fixture-gh"], account: "member-gh",
      resources: GITHUB_RESOURCES, blob: JSON.stringify({ accessToken: MEMBER_ACCESS_TOKEN, refreshToken: null }),
    })
    const account = "member-8"
    const member = client(await personToken({ sub: account, role: "member" }))
    const groups = makeFunctionReference<"query", Record<string, never>, Infer<typeof connectorGroupsValidator>>("connectors:groups")
    const catalog = async () => {
      const { canConnect, categories } = await member.query(groups, {})
      expect(canConnect).toBe(false)
      return categories.find(({ kind }) => kind === "git-host")!.connectors.find(({ mount }) => mount === "github")!
    }
    const before = await catalog()
    expect(before.repositories).toContainEqual({ ...memberRepository, connectionId: `github:${own}` })
    for (const id of [own, second]) {
      const connection = before.connections.find(({ connectionId }) => connectionId === `github:${id}`)
      expect(connection?.enabled).toContainEqual({ provider: "git-host", resourceType: "repository" })
    }
    const read = (connection: string) => member.action(makeFunctionReference<"action">("connectors:call"), {
      connection: `github:${connection}`, module: "repositories", function: "get", args: { id: memberRepository.name },
    })
    const grants = [{ resourceType: "repository", instance: memberRepository.name, permission: readPermission }]
    const setGrants = (input: { connection: string; grants: typeof grants }) =>
      runAdmin("connection:allow", { ...input, organization: ORGANIZATION, holder: `account:${account}` }, "github")
    const denied = { status: "refused", reason: expect.any(String), ...(coded ? { code: "accessDenied" } : {}) }
    const start = githubCalls.length
    expect(await member.action(makeFunctionReference<"action">("connectors:allow"), {
      connection: `github:${second}`, holder: { account: "self" }, grants,
    })).toEqual({ status: "refused", reason: expect.any(String) })
    expect(await read(second)).toEqual(denied)
    expect(githubCalls).toHaveLength(start)

    // Only the fixture admin changes grants. The same signed member repeats the same read after revocation.
    await setGrants({ connection: second, grants })
    try {
      expect(await read(own)).toEqual(denied)
      expect(githubCalls).toHaveLength(start)
      expect(await read(second)).toEqual({
        status: "found", resource: {
          id: memberRepository.name, immutableId: memberRepository.id, ownerImmutableId: OWNER_ID, organization: "fixture-gh",
          name: "member-site", visibility: "private", defaultBranch: "main", protected: false, url: `https://github.com/${memberRepository.name}`,
        },
      })
      expect(githubCalls[start]).toEqual({ path: `/repos/${memberRepository.name}`, account: "member" })
      expect(githubCalls.slice(start).every(({ account }) => account === "member")).toBe(true)
      expect(await catalog()).toEqual(before)

      await setGrants({ connection: own, grants })
      const failure = githubCalls.length
      const unavailable = await read(own)
      expect(JSON.stringify(unavailable).includes(GITHUB_ACCESS_TOKEN)).toBe(false)
      expect(unavailable).toEqual({ status: "refused", reason: "get on the repository failed" })
      expect(githubCalls.slice(failure)).toEqual([{ path: `/repos/${memberRepository.name}`, account: "primary" }])
    } finally {
      await setGrants({ connection: second, grants: [] })
      await setGrants({ connection: own, grants: [] })
    }
    const revoked = githubCalls.length
    expect(await read(second)).toEqual(denied)
    expect(githubCalls).toHaveLength(revoked)
    expect(await catalog()).toEqual(before)
  })
})

// ---- compute -------------------------------------------------------------------------------------------------------

describe("compute", () => {
  test("refuses while the organization has no compute connection", async () => {
    expect(await action(await jobToken(), "compute:get", { id: "jive-compute-test/build" })).toEqual({ status: "refused", reason: "The organization has no digitalocean connection." })
  })

  describe("with a connection", () => {
    let connection = ""
    beforeAll(async () => {
      connection = await storeConnection({ mount: "computeDigitalOcean", system: "digitalocean", organization: ORGANIZATION, reach: ["jive-compute-test"], account: "team-1", resources: DIGITALOCEAN_RESOURCES, blob: JSON.stringify({ accessToken: "do_fixture", refreshToken: null }) })
    })

    test("the installed connector exposes the selected team once and replays its migration without changing metadata", async () => {
      const read = async () => (await runAdmin("connection:forOrganization", { organization: ORGANIZATION }, "computeDigitalOcean"))
        .filter((one: { account: { id: string } }) => one.account.id === "team-1")
      const selected = await read()
      expect(selected).toHaveLength(1)
      expect(selected[0].connection).toBe(connection)
      for (let replay = 0; replay < 2; replay++) {
        expect(await runAdmin("connection:migrateFilesystems", { organization: ORGANIZATION, connection }, "computeDigitalOcean"))
          .toEqual({ grants: 0, resources: 0 })
      }
      expect(await read()).toEqual(selected)
      await expect(runAdmin("connection:migrateFilesystems", { organization: "other", connection }, "computeDigitalOcean")).rejects.toThrow()
    })

    test("the old and new filesystem routes enforce the member and CI gates before any provider action", async () => {
      const foreign = "computeDigitalOcean:other"
      const spec = { pool: "jive-compute-test", name: "cache", sizeGib: 100, region: "nyc3" }
      const id = "jive-compute-test/cache"
      const person = await personToken()
      const job = await jobToken()
      for (const [name, route] of [["Filesystem", "filesystem"], ["Volume", "volume"]] as const) {
        for (const [operation, data] of [["create", { spec }], ["remove", { id }]] as const) {
          const args = { ...data, connection: foreign }
          const path = `/ci/compute/${operation}-${route}`
          const refusal = { status: "refused", reason: "That isn't one of the organization's digitalocean connections." }
          expect(await action(person, `compute:${operation}${name}`, args)).toEqual(refusal)
          expect(await ci(job, path, args)).toMatchObject({ status: 200, body: refusal })
          expect((await ci(null, path, args)).status).toBe(401)
          expect((await ci(job, path, { ...args, caller: { holder: "account:owner" } })).status).toBe(400)
        }
      }
    })

    test("only an owner grants it, and the grant names the repository by its GitHub id", async () => {
      const grants = [{ resourceType: "worker", instance: "jive-compute-test", permission: "run" }]
      expect(await action(await personToken({ role: "member" }), "compute:allow", { holder: { repository: "42" }, grants })).toEqual({ status: "refused", reason: "Only an owner of this organization may grant compute." })
      // A job reaches compute only through the CI gate's routes, and `allow` has none. Called directly, its token's issue
      // time is one Convex doesn't hand the function, so the gate refuses the job before any role is read.
      expect(await action(await jobToken(), "compute:allow", { holder: { repository: "42" }, grants })).toMatchObject({ status: "refused" })
      expect(await action(await personToken(), "compute:allow", { holder: { repository: "42" }, grants })).toEqual({ status: "allowed", holder: "repository:42" })
      expect(connection).not.toBe("")
    })

    test("a job reads only a worker it holds a grant on, and DigitalOcean is asked nothing else", async () => {
      const refused = await action(await jobToken(), "compute:get", { id: "jive-compute-test/build" })
      expect(refused.status).toBe("refused")
      expect(refused.reason).toContain("has no grant")
    })

    test("a job of another organization runs nothing", async () => {
      expect((await action(await jobToken({ repository_owner_id: "2002", repository: "other-org/site" }), "compute:run", { spec: {} })).status).toBe("refused")
    })
  })

  test("the worker report route answers only whether the connector took the report", async () => {
    const post = (body: string) => fetch(`${site}/connectors/compute/digitalocean/worker-report`, { method: "POST", body })
    expect((await post("not json")).status).toBe(400)
    expect((await post(JSON.stringify({ worker: "jive-compute-test/w1", secret: "nope", exitCode: 0, timedOut: false, outputBase64: "" }))).status).toBe(403)
  })
})

// ---- moving a connection here from another server -----------------------------------------------------------------

describe("importing a connection", () => {
  test("a credential sealed here for import is one the connector opens, once the admin stores it", async () => {
    const credential = JSON.stringify({ accessToken: IMPORTED_ACCESS_TOKEN, refreshToken: null })
    const sealed = await runAdmin("connectors:sealForImport", { mount: "github", credential })
    expect(sealed).toMatchObject({ status: "sealed", keyVersion: 1, organization: ORGANIZATION, system: "github" })
    expect(JSON.stringify(sealed)).not.toContain(IMPORTED_ACCESS_TOKEN)
    // Admit additional accounts even when this test runs without the member fixture.
    await runAdmin("connection:activateAdditionalAccounts", { organization: ORGANIZATION }, "github")
    const stored = await runAdmin("connection:store", {
      organization: ORGANIZATION, system: "github", account: { id: "imported", name: "imported" }, reach: ["imported-gh"],
      sealed: sealed.sealed, keyVersion: sealed.keyVersion, expiresAt: null, refreshable: false, resources: GITHUB_RESOURCES,
    }, "github")
    const connection = stored.connection as string | undefined
    expect(typeof connection).toBe("string")
    await runAdmin("connection:allow", { connection, organization: ORGANIZATION, holder: "repository:42", grants: [{ resourceType: "repository", instance: "imported-gh/site", permission: "read" }] }, "github")
    const before = githubCalls.length
    expect(await action(await jobToken(), "connectors:call", { connection: `github:${connection}`, module: "repositories", function: "get", args: { id: "imported-gh/site" } })).toEqual({ status: "missing" })
    expect(githubCalls.slice(before).every(({ account }) => account === "imported")).toBe(true)
  })

  test("refuses a mount the organization doesn't install, and is no caller's", async () => {
    expect(await runAdmin("connectors:sealForImport", { mount: "nope", credential: "x" })).toEqual({ status: "refused", reason: "nope is no connector this organization installs" })
    await expect(client(await personToken()).action(makeFunctionReference<"action">("connectors:sealForImport"), { mount: "github", credential: "x" })).rejects.toThrow("Could not find public function")
  })

  test("a connection is connected from a pipeline variable only for a connector the app maps one to, and only by the admin", async () => {
    expect(await runAdmin("connectors:connectFromVariable", { mount: "github", reach: ["*"], value: "x" })).toEqual({ status: "refused", reason: "github is connected from no pipeline variable" })
    await expect(client(await personToken()).action(makeFunctionReference<"action">("connectors:connectFromVariable"), { mount: "github", reach: ["*"], value: "x" })).rejects.toThrow("Could not find public function")
  })
})

// ---- the app's access token and its Connectors flow ---------------------------------------------------------------

describe("workflow app endpoints", () => {
  test("members read the workflow list and live needs, and only owners reach binding validation", async () => {
    const componentConnection = await storeConnection({
      mount: "github", system: "github", organization: ORGANIZATION, reach: ["fixture-gh"], account: "workflow-fixture", resources: GITHUB_RESOURCES,
      blob: JSON.stringify({ accessToken: GITHUB_ACCESS_TOKEN, refreshToken: null }),
    })
    const member = client(await personToken({ role: "member" }))
    const owner = client(await personToken())
    const list = makeFunctionReference<"query">("workflows:list")
    const needs = makeFunctionReference<"query">("workflows:checkNeeds")
    const bind = makeFunctionReference<"mutation">("workflows:bind")
    const args = { workflow: "candidate", resource: "repo", connection: `github:${componentConnection}`, instance: "fixture-gh/site" }
    // The tests above left the organization GitHub connections of its own: a repository can be bound to any of them,
    // and to the one just stored at once, with no deploy between.
    const repositories = (await organizationConnections()).filter(({ types }) => types.some(({ provider, type }) => provider === "git-host" && type === "repository"))
      .map(({ connection, system }) => ({ connection, system }))
    expect(repositories).toContainEqual({ connection: args.connection, system: "github" })
    expect(await member.query(list, {})).toEqual([])
    expect(await member.query(needs, { workflows: [{ name: args.workflow, resources: [
      { name: args.resource, provider: "git-host", type: "repository" },
      { name: "board", provider: "task-board", type: "board" },
    ] }] })).toEqual([{ name: args.workflow, resources: [
      { name: args.resource, provider: "git-host", type: "repository", connectorInstalled: true, connections: repositories },
      { name: "board", provider: "task-board", type: "board", connectorInstalled: false, connections: [] },
    ] }])
    await expect(member.mutation(bind, args)).rejects.toThrow("Only an owner")
    await expect(owner.mutation(bind, args)).rejects.toThrow("not installed in this organization")
    for (const token of [null, await workerToken({ role: "owner" }), await jobToken(), await personToken({ organization: "other" })]) {
      await expect(client(token).query(list, {})).rejects.toThrow("member of this organization")
    }
  })
})

describe("the app's access token", () => {
  const groupsAs = async (token: string | null) => answer(() => client(token).query(makeFunctionReference<"query">("connectors:groups"), {}))

  test("lets a member read the organization's connectors, grouped, and only an owner may connect", async () => {
    const asOwner = await groupsAs(await personToken())
    expect(asOwner.canConnect).toBe(true)
    const mounts = asOwner.categories.flatMap((category: { connectors: Array<{ mount: string }> }) => category.connectors.map(({ mount }) => mount))
    expect([...new Set(mounts)].sort()).toEqual(["computeDigitalOcean", "github"])
    const github = asOwner.categories.find((category: { kind: string }) => category.kind === "git-host").connectors[0]
    const githubConnections = (await organizationConnections()).filter(({ system }) => system === "github").map(({ connection }) => connection)
    expect(githubConnections.length).toBeGreaterThan(0)
    expect(github.connections.map(({ connectionId }: { connectionId: string }) => connectionId).sort()).toEqual(githubConnections.sort())
    expect(github.connect?.steps?.[0]?.kind).toBe("device-code")
    const digitalOcean = asOwner.categories.find((category: { kind: string }) => category.kind === "compute").connectors[0]
    expect(digitalOcean).toMatchObject({ mount: "computeDigitalOcean", connect: null, connectHosts: [] })
    expect((await groupsAs(await personToken({ role: "member" }))).canConnect).toBe(false)
  })

  test.each([
    { name: "signed with the workers' key", token: () => personToken({}, jive.privateKey) },
    { name: "for the workers' audience", token: () => personToken({ aud: `jive-organization:${ORGANIZATION}` }, access.privateKey) },
    { name: "for another organization", token: () => personToken({ aud: "jive-organization-access:other", organization: "other" }) },
    { name: "naming another organization in its claims", token: () => personToken({ organization: "other" }) },
    { name: "expired", token: () => personToken({ iat: now() - 900, exp: now() - 60 }) },
    { name: "a worker's token", token: () => workerToken() },
    { name: "a job's token", token: () => jobToken() },
  ])("refuses a token $name", async ({ token }) => {
    expect((await groupsAs(await token())).status).toBe("refused")
  })

  test("starts no sign-in for a member, and none that needs a redirect back", async () => {
    expect((await action(await personToken({ role: "member" }), "connectors:startSignIn", { mount: "github", inputs: {} })).reason).toBe("Only an owner of this organization may connect it.")
    expect((await action(await personToken(), "connectors:startSignIn", { mount: "computeDigitalOcean", inputs: { region: "nyc2" } })).reason).toContain("redirect back to Jive")
    expect((await action(await personToken(), "connectors:pollSignIn", { mount: "nope", requestId: "r" })).reason).toBe("This connector sign-in is unavailable.")
  })
})
