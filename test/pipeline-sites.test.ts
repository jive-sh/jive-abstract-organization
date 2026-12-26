import { getFunctionName } from "convex/server"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Option } from "effect"
import { GITHUB_OWNER_ID_VARIABLE } from "../app/ci-gate/claims"
import { GITHUB_ACTIONS_ISSUER, GITHUB_PIPELINE, PLAIN, WITH_GITHUB } from "./github-pipeline"
import { connectorFunctions } from "../app/connectors/functions"
import { LARGEST_ARCHIVE_BYTES, pipelineSiteFunctions } from "../app/pipeline-sites/functions"

/**
 * Publishing a repository's site through the CI gate, and the connector functions an owner, a deploy or an import calls,
 * over connector components that record each call. The connectors' own checks are theirs, and run on a real backend in
 * `integration-connectors`.
 */
const ORGANIZATION = "jive-sh"
const job = {
  issuer: GITHUB_ACTIONS_ISSUER, repository_id: "42", repository_owner_id: "1001", repository: "jive-sh/docs",
  workflow_ref: "jive-sh/docs/.github/workflows/pipeline.yml@refs/heads/main", job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/heads/main", event_name: "push", runner_environment: "github-hosted", environment: "github-pages", iat: Math.floor(Date.now() / 1000),
}
const owner = { issuer: "https://api.jive.sh", subject: "account-7", organization: ORGANIZATION, role: "owner" }

let calls: Array<{ readonly function: string; readonly args: any }>
let deleted: Array<string>
let storageReads: number
let pagesConnections: ReadonlyArray<string>
let archiveBytes: number | null
let publishAnswer: unknown
const componentOf = (name: string) => new Proxy({}, { get: (_target, module) => new Proxy({}, { get: (_inner, fn) => `${name}.${String(module)}.${String(fn)}` }) })
const components: Record<string, any> = { staticSiteHostGithubPages: componentOf("staticSiteHostGithubPages"), packageRegistryNpm: componentOf("packageRegistryNpm") }
const run = async (reference: any, args: any) => {
  if (typeof reference !== "string") {
    const name = getFunctionName(reference)
    if (name.endsWith(":claimArchive")) return args.repositoryId === "42" ? "ticket-1" : null
    if (name.endsWith(":disposeArchive")) return deleted.push("archive-1")
    storageReads += 1
    return archiveBytes
  }
  calls.push({ function: reference, args })
  const [, module, name] = reference.split(".") as [string, string, string]
  if (module === "connection" && name === "forOrganization") return pagesConnections.map((connection) => ({ connection, account: { id: "a", name: "a" }, expiresAt: null }))
  if (module === "connection" && name === "types") return [{ provider: "static-site-host", type: "site", permissions: ["publish"] }]
  if (module === "connection" && name === "connect") return { status: "connected", connection: "n1", account: { id: "a", name: "a" } }
  if (module === "sites" && name === "publish") return publishAnswer
  if (module === "sites" && name === "publication") return { status: "served" }
  return null
}
const ctxOf = (identity: Record<string, unknown> | null) => ({
  auth: { getUserIdentity: async () => identity }, runQuery: run, runAction: run, runMutation: run,
  storage: {
    generateUploadUrl: async () => "https://upload.test/one",
    getUrl: async (id: string) => {
      storageReads += 1
      return `https://site.test/storage/${id}`
    },
    delete: async (id: string) => { deleted.push(id) },
  },
})
const sites = pipelineSiteFunctions({ organization: ORGANIZATION, installed: WITH_GITHUB, mount: "staticSiteHostGithubPages", components, module: "pipelineSites" })
const invoke = (fn: unknown, identity: Record<string, unknown> | null, args: unknown = {}): Promise<any> => (fn as any)._handler(ctxOf(identity), args)
const pages = (operation: "publish" | "publication", identity: Record<string, unknown> | null, args: Record<string, unknown>) =>
  sites.ci[`/ci/pages/${operation}`](ctxOf(identity) as unknown as Parameters<typeof sites.ci["/ci/pages/publish"]>[0], args, {} as never)
const archiveArgs = { archive: "archive-1", message: "docs at abc123" }
const publish = (identity: Record<string, unknown> | null) => pages("publish", identity, archiveArgs)
const toConnector = () => calls.filter(({ function: name }) => !name.endsWith(".forOrganization"))

beforeEach(() => {
  calls = []
  deleted = []
  storageReads = 0
  pagesConnections = ["p1"]
  archiveBytes = 1000
  publishAnswer = { status: "published", revision: "rev-1" }
  process.env[GITHUB_OWNER_ID_VARIABLE] = "1001"
})
afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE]
})

describe("publishing a repository's site", () => {
  test("publishes the archive as the job's own repository's site, as that repository, and deletes the archive", async () => {
    expect(await publish(job)).toEqual({ status: "published", revision: "rev-1" })
    expect(toConnector()).toEqual([{
      function: "staticSiteHostGithubPages.sites.publish",
      args: { connection: "p1", caller: { holder: "repository:42", organization: ORGANIZATION }, id: "jive-sh/docs", archiveUrl: "https://site.test/storage/archive-1", message: "docs at abc123" },
    }])
    expect(deleted).toEqual(["archive-1"])
  })

  test("a missing site comes back as a refusal naming the repository", async () => {
    publishAnswer = { status: "missing" }
    expect(await publish(job)).toEqual({ status: "refused", reason: "the repository jive-sh/docs has no GitHub Pages site" })
    expect(deleted).toEqual(["archive-1"])
  })

  test("the connector's refusal comes back as it is, and the archive is still deleted", async () => {
    publishAnswer = { status: "refused", reason: "repository:42 has no grant of \"publish\" on the site \"jive-sh/docs\"" }
    expect(await publish(job)).toMatchObject({ reason: expect.stringContaining("has no grant") })
    expect(deleted).toEqual(["archive-1"])
  })

  test.each([
    { name: "another organization's job", identity: { ...job, repository_owner_id: "2002" } },
    { name: "a pull request's run", identity: { ...job, event_name: "pull_request" } },
    { name: "another branch", identity: { ...job, ref: "refs/heads/preview" } },
    { name: "a build job with no environment", identity: { ...job, environment: undefined } },
    { name: "a person, even an owner", identity: owner },
    { name: "no token", identity: null },
  ])("refuses $name, asks no connector, and leaves the archive intact", async ({ identity }) => {
    expect(await publish(identity)).toMatchObject({ status: "refused" })
    expect(calls).toEqual([])
    expect(storageReads).toBe(0)
    expect(deleted).toEqual([])
  })

  test("refuses with no Pages connection, or several, and leaves the archive intact", async () => {
    pagesConnections = []
    expect(await publish(job)).toMatchObject({ reason: "the organization has no GitHub Pages connection" })
    pagesConnections = ["p1", "p2"]
    expect(await publish(job)).toMatchObject({ reason: expect.stringContaining("several GitHub Pages connections") })
    expect(toConnector()).toEqual([])
    expect(storageReads).toBe(0)
    expect(deleted).toEqual([])
  })

  test("refuses an archive over 20 MiB, or none, before the connector is asked", async () => {
    archiveBytes = LARGEST_ARCHIVE_BYTES + 1
    expect(await publish(job)).toMatchObject({ reason: expect.stringContaining(`a site is at most ${LARGEST_ARCHIVE_BYTES}`) })
    archiveBytes = null
    expect(await publish(job)).toMatchObject({ reason: "no archive of that id is stored" })
    expect(toConnector()).toEqual([])
    expect(LARGEST_ARCHIVE_BYTES).toBe(20 * 1024 * 1024)
  })

  test("the site is never an argument: the job's own repository claim names it", async () => {
    expect(await pages("publish", job, { ...archiveArgs, id: "jive-sh/server" })).toBeUndefined()
    expect(toConnector()).toEqual([])
  })

  test("the old upload mutation directs callers to the HTTP gate", async () => {
    expect(await invoke(sites.archiveUploadUrl, job)).toMatchObject({ status: "refused" })
  })

  test("a different repository cannot read or clean up the archive", async () => {
    expect(await publish({ ...job, repository_id: "43" })).toEqual({ status: "refused", reason: "No available Pages archive is bound to this repository." })
    expect(storageReads).toBe(0)
    expect(deleted).toEqual([])
  })

  test("publication asks the connector about the job's own site's revision through the same gate", async () => {
    expect(await pages("publication", job, { revision: "rev-1" })).toEqual({ status: "served" })
    expect(toConnector()).toEqual([{ function: "staticSiteHostGithubPages.sites.publication", args: { connection: "p1", caller: { holder: "repository:42", organization: ORGANIZATION }, id: "jive-sh/docs", revision: "rev-1" } }])
    calls = []
    expect(await pages("publication", { ...job, ref: "refs/heads/x" }, { revision: "rev-1" })).toMatchObject({ status: "refused" })
    expect(toConnector()).toEqual([])
  })

  test("legacy Pages actions refuse publication and lookup without touching storage or a connector", async () => {
    expect(await invoke(sites.publish, job, archiveArgs)).toMatchObject({ status: "refused", reason: expect.stringContaining("/ci/pages/publish") })
    expect(await invoke(sites.publication, job, { revision: "rev-1" })).toMatchObject({ status: "refused", reason: expect.stringContaining("/ci/pages/publication") })
    expect(calls).toEqual([])
    expect(storageReads).toBe(0)
    expect(deleted).toEqual([])
  })
})

describe("an owner's grants, a deploy's connect and an import", () => {
  const pages = { system: "github-pages", name: "github-pages", reach: "account" as const, passkeySites: [], signIn: { _tag: "NotOffered" as const }, pipelineIdentity: GITHUB_PIPELINE }
  const connectors = connectorFunctions({
    organization: ORGANIZATION,
    installed: [{ ...PLAIN, mount: "staticSiteHostGithubPages", identity: pages }, { ...PLAIN, mount: "packageRegistryNpm", identity: { system: "npm", name: "npm", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" as const } } }],
    components,
    signInOf: { packageRegistryNpm: (token) => JSON.stringify({ token, endable: false }) },
  })
  const grants = [{ resourceType: "site", instance: "jive-sh/docs", permission: "publish" }]

  test("ordinary dispatch reserves Pages publication and lookup for the dedicated routes", async () => {
    const ciContext = ctxOf(job) as unknown as Parameters<typeof connectors.ci["/ci/connectors/call"]>[0]
    for (const operation of ["publish", "publication"] as const) {
      const args = { connection: "staticSiteHostGithubPages:p1", module: "sites", function: operation }
      const refusal = { status: "refused", reason: `Use /ci/pages/${operation} for repository-bound Pages operations.` }
      expect(await invoke(connectors.call, owner, args)).toEqual(refusal)
      expect(await connectors.ci["/ci/connectors/call"](ciContext, args, {} as never)).toEqual(refusal)
    }
    expect(calls).toEqual([])
  })

  test("an owner replaces a holder's grants on one of the organization's connections", async () => {
    expect(await invoke(connectors.allow, owner, { connection: "staticSiteHostGithubPages:p1", holder: { repository: "42" }, grants })).toEqual({ status: "allowed", holder: "repository:42" })
    expect(toConnector()).toContainEqual({ function: "staticSiteHostGithubPages.connection.allow", args: { connection: "p1", organization: ORGANIZATION, holder: "repository:42", grants } })
  })

  test("nobody else grants, and no connection outside the organization's is granted on", async () => {
    for (const identity of [{ ...owner, role: "member" }, job, { ...owner, organization: "other" }]) {
      expect((await invoke(connectors.allow, identity, { connection: "staticSiteHostGithubPages:p1", holder: { repository: "42" }, grants })).status).toBe("refused")
    }
    expect((await invoke(connectors.allow, owner, { connection: "staticSiteHostGithubPages:p9", holder: { repository: "42" }, grants })).reason).toBe("that is no connection of this organization's")
    expect((await invoke(connectors.allow, owner, { connection: "staticSiteHostGithubPages:p1", holder: { repository: "jive-sh/docs" }, grants })).status).toBe("refused")
    expect(toConnector().filter(({ function: name }) => name.endsWith(".allow"))).toEqual([])
  })

  test("the deploy connects npm from its token, as the app's own sign-in for it, under this organization", async () => {
    expect(await invoke(connectors.connectFromVariable, null, { mount: "packageRegistryNpm", reach: ["*"], value: "npm_secret" })).toEqual({ status: "connected", connection: "packageRegistryNpm:n1" })
    expect(toConnector()).toEqual([{ function: "packageRegistryNpm.connection.connect", args: { organization: ORGANIZATION, reach: ["*"], blob: JSON.stringify({ token: "npm_secret", endable: false }) } }])
  })

  test("refuses a connector the app maps no variable to; both are internal", async () => {
    expect(await invoke(connectors.connectFromVariable, null, { mount: "staticSiteHostGithubPages", reach: ["*"], value: "x" })).toEqual({ status: "refused", reason: "staticSiteHostGithubPages is connected from no pipeline variable" })
    expect([(connectors.connectFromVariable as any).isInternal, (connectors.sealForImport as any).isInternal]).toEqual([true, true])
  })

  test("seals an imported credential under this server's key, bound as the connector binds it, and never returns it", async () => {
    process.env["CONNECTION_KEY"] = `1:${Buffer.alloc(32, 7).toString("base64")}`
    try {
      const sealed = await invoke(connectors.sealForImport, null, { mount: "packageRegistryNpm", credential: "the-plaintext-credential" })
      expect(sealed).toMatchObject({ status: "sealed", keyVersion: 1, organization: ORGANIZATION, system: "npm" })
      expect(JSON.stringify(sealed)).not.toContain("the-plaintext-credential")
      const { openCredential } = await import("jive-abstract-connector")
      expect(await openCredential(Option.fromUndefinedOr(process.env["CONNECTION_KEY"]), sealed, JSON.stringify([ORGANIZATION, "npm"]))).toEqual({ plaintext: "the-plaintext-credential" })
      expect(await openCredential(Option.fromUndefinedOr(process.env["CONNECTION_KEY"]), sealed, JSON.stringify(["other", "npm"]))).toBe("unreadable")
    } finally {
      delete process.env["CONNECTION_KEY"]
    }
    expect((await invoke(connectors.sealForImport, null, { mount: "packageRegistryNpm", credential: "x" })).reason).toContain("can't seal")
  })
})
