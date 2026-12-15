import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { FunctionReturnType } from "convex/server"
import type { GitHostComponentApi } from "jive-abstract-resource-provider-git-host"
import { GITHUB_OWNER_ID_VARIABLE } from "../app/ci-gate/claims"
import { GITHUB_ACTIONS_ISSUER, GITHUB_PIPELINE, WITH_GITHUB } from "./github-pipeline"
import { computeFunctions } from "../app/compute/functions"
import { workerReportPath } from "../app/compute/worker-report"
import { connectorFunctions } from "../app/connectors/functions"
import { installConnectors } from "../app/connectors/install"
import { requiredRepositoryFunctions } from "../app/connectors/required-repositories"

/**
 * The organization's connector functions as Convex runs them, over connector components that record each call made to
 * them. What a connector itself checks (a holder's grant, the reach, sealing) is its own and tested there, and on a
 * real backend in `integration-connectors`.
 */
const ORGANIZATION = "jive-sh"
const OWNER = "1001"
const job = {
  issuer: GITHUB_ACTIONS_ISSUER, repository_id: "42", repository_owner_id: OWNER, repository: "jive-sh/site",
  workflow_ref: "jive-sh/site/.github/workflows/pipeline.yml@refs/heads/main", job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/heads/main", event_name: "push", runner_environment: "github-hosted", environment: "Production", iat: Math.floor(Date.now() / 1000),
}
const owner = { issuer: "https://api.jive.sh", subject: "account-7", organization: ORGANIZATION, role: "owner" }
const member = { ...owner, role: "member" }
type RepositoryReply = FunctionReturnType<GitHostComponentApi["repositories"]["get"]>
const found = {
  status: "found",
  resource: {
    id: "jive-sh/site", immutableId: job.repository_id, ownerImmutableId: OWNER, organization: ORGANIZATION, name: "site",
    defaultBranch: "main", protected: false, visibility: "private", url: "https://github.com/jive-sh/site",
  },
} satisfies RepositoryReply
const denied = { status: "refused", code: "accessDenied", reason: "No read grant." } as const
const repositoryReplies = new Map<string, RepositoryReply>()

let calls: Array<{ readonly function: string; readonly args: any }>
/** What each connector's \`connection.forOrganization\` answers, per organization. */
const held: Record<string, Record<string, ReadonlyArray<string>>> = {}
const componentOf = (name: string) => new Proxy({}, { get: (_target, module) => new Proxy({}, { get: (_inner, fn) => `${name}.${String(module)}.${String(fn)}` }) })
const components: Record<string, any> = { gitHostGithub: componentOf("gitHostGithub"), computeDigitalOcean: componentOf("computeDigitalOcean") }
const run = async (reference: string, args: any) => {
  calls.push({ function: reference, args })
  const [mount, module, name] = reference.split(".") as [string, string, string]
  const type = mount === "gitHostGithub" ? { provider: "git-host", type: "repository", permissions: ["read"] } : { provider: "compute", type: "worker", permissions: ["run"] }
  if (module === "connection" && name === "types") return [type]
  if (module === "connection" && name === "forOrganization") return (held[mount]?.[args.organization] ?? []).map((connection) => ({
    connection, account: { id: connection, name: `account-${connection}` }, expiresAt: null,
    resources: [{ provider: type.provider, resourceType: type.type }],
  }))
  if (module === "repositories" && name === "get") {
    const reply = repositoryReplies.get(args.connection)
    if (reply === undefined || (reply.status === "found" && reply.resource.id !== args.id)) return { status: "missing" }
    return reply
  }
  if (module === "reports" && name === "report") return { status: args.secret === "right" ? "accepted" : "refused" }
  return { status: "answered" }
}
const ctxOf = (identity: Record<string, unknown> | null) => ({ auth: { getUserIdentity: async () => identity }, runQuery: run, runAction: run, runMutation: run })
const installed = [{ mount: "gitHostGithub", identity: { system: "github", name: "github", connect: null, pipelineIdentity: GITHUB_PIPELINE } }, { mount: "computeDigitalOcean", identity: { system: "digitalocean", name: "digitalocean", connect: null } }]
const connectors = connectorFunctions({ organization: ORGANIZATION, installed, components })
const compute = computeFunctions({ organization: ORGANIZATION, installed: WITH_GITHUB, mount: "computeDigitalOcean", system: "digitalocean", components })
const invoke = (fn: unknown, identity: Record<string, unknown> | null, args: unknown = {}): Promise<any> => (fn as any)._handler(ctxOf(identity), args)
const toComponents = () => calls.filter(({ function: name }) => !name.endsWith(".types") && !name.endsWith(".forOrganization"))

beforeEach(() => {
  calls = []
  repositoryReplies.clear()
  repositoryReplies.set("g1", found)
  process.env[GITHUB_OWNER_ID_VARIABLE] = OWNER
  process.env["CONVEX_SITE_URL"] = "https://happy-otter-123.convex.site"
  held["gitHostGithub"] = { [ORGANIZATION]: ["g1"], other: ["g9"] }
  held["computeDigitalOcean"] = { [ORGANIZATION]: ["d1"] }
})
afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE]
  delete process.env["CONVEX_SITE_URL"]
})

describe("installing the organization's connectors", () => {
  const app = () => {
    const used: Array<{ readonly component: string; readonly options: unknown }> = []
    return { used, app: { env: { CONNECTION_KEY: "app.env.CONNECTION_KEY" }, use: (component: string, options: unknown) => used.push({ component, options }) } }
  }

  test("installs each listed connector under its mount with the server's own CONNECTION_KEY and its own env", () => {
    const { used, app: target } = app()
    installConnectors({ app: target, installed, components: { gitHostGithub: { component: "github", env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } }, computeDigitalOcean: { component: "do" } } })
    expect(used).toEqual([
      { component: "github", options: { name: "gitHostGithub", env: { REQUIRE_ACCOUNT_ACTIVATION: "true", CONNECTION_KEY: "app.env.CONNECTION_KEY" } } },
      { component: "do", options: { name: "computeDigitalOcean", env: { CONNECTION_KEY: "app.env.CONNECTION_KEY" } } },
    ])
  })

  test("refuses a connector that names a CONNECTION_KEY of its own", () => {
    const { used, app: target } = app()
    expect(() => installConnectors({ app: target, installed: [installed[0]!], components: { gitHostGithub: { component: "github", env: { CONNECTION_KEY: "elsewhere" } } } })).toThrow("seals under the server's")
    expect(used).toEqual([])
  })

  test("refuses lists that disagree or name one connector twice, installing nothing", () => {
    const { used, app: target } = app()
    expect(() => installConnectors({ app: target, installed, components: { gitHostGithub: { component: "github" } } })).toThrow("computeDigitalOcean has no component")
    expect(() => installConnectors({ app: target, installed: [installed[0]!], components: { gitHostGithub: { component: "github" }, extra: { component: "x" } } })).toThrow("extra is not in installed.ts")
    expect(() => installConnectors({ app: target, installed: [installed[0]!, installed[0]!], components: { gitHostGithub: { component: "github" } } })).toThrow("more than once")
    expect(used).toEqual([])
  })
})

describe("the organization's connection inventory", () => {
  test("lists each installed connector's connections of this organization, with its system and provider/type pairs and no credential", async () => {
    expect(await invoke(connectors.connections, null)).toEqual([
      { connection: "gitHostGithub:g1", system: "github", types: [{ provider: "git-host", type: "repository" }] },
      { connection: "computeDigitalOcean:d1", system: "digitalocean", types: [{ provider: "compute", type: "worker" }] },
    ])
    expect(calls.filter(({ function: name }) => name.endsWith(".forOrganization")).map(({ args }) => args.organization)).toEqual([ORGANIZATION, ORGANIZATION])
  })

  test("is internal, so only the deployment's key reads it", () => {
    expect((connectors.connections as any).isInternal).toBe(true)
  })

  test("gives the deploy the connectors' addresses on this server: the compute connector's report route", async () => {
    expect(await invoke(connectors.serverEnvironment, null)).toEqual([
      { name: "WORKER_REPORT_URL", value: `https://happy-otter-123.convex.site${workerReportPath("digitalocean")}` },
    ])
    expect(workerReportPath("digitalocean")).toBe("/connectors/compute/digitalocean/worker-report")
  })

  test("is an internal action, so on a server that has just started each connector's query runs under its own time limit", () => {
    expect((connectors.serverEnvironment as any).isAction).toBe(true)
    expect((connectors.serverEnvironment as any).isInternal).toBe(true)
  })

  test("a compute migration preserves the worker report route of the installed source", async () => {
    const replacement = {
      mount: "nextCompute", identity: { system: "next-compute", name: "Next compute", connect: null },
      movesFrom: [{ mount: "computeDigitalOcean", covers: [{ provider: "compute", resourceType: "filesystem" }] }],
    }
    const configured = connectorFunctions({
      organization: ORGANIZATION,
      installed: [...installed, replacement],
      components: { ...components, nextCompute: componentOf("nextCompute") },
    })
    expect(await invoke(configured.serverEnvironment, null)).toEqual([
      { name: "WORKER_REPORT_URL", value: `https://happy-otter-123.convex.site${workerReportPath("digitalocean")}` },
    ])
  })
})

describe("calling a connector through the CI gate", () => {
  const call = (identity: Record<string, unknown> | null, args: Record<string, unknown>) =>
    invoke(connectors.call, identity, { connection: "gitHostGithub:g1", module: "repositories", function: "get", args: { id: "jive-sh/site" }, ...args })

  test("hands the connector the connection, and the job's repository as the holder its grant must name, in this organization", async () => {
    expect(await call(job, {})).toEqual(found)
    expect(toComponents()).toEqual([{ function: "gitHostGithub.repositories.get", args: { id: "jive-sh/site", connection: "g1", caller: { holder: "repository:42", organization: ORGANIZATION } } }])
  })

  test("hands a person's call to the connector as their account", async () => {
    await call(member, {})
    expect(toComponents()[0]!.args.caller).toEqual({ holder: "account:account-7", organization: ORGANIZATION })
  })

  test.each([
    { name: "a confirmed denial", reply: denied },
    { name: "an unclassified refusal", reply: { status: "refused", reason: denied.reason } as const },
  ])("passes through $name without granting or trying another member connection", async ({ reply }) => {
    held["gitHostGithub"] = { [ORGANIZATION]: ["g1", "g2"] }
    repositoryReplies.set("g1", reply)
    repositoryReplies.set("g2", found)
    const args = { id: found.resource.id }
    expect(await call(member, { args })).toEqual(reply)
    expect(toComponents()).toEqual([{
      function: "gitHostGithub.repositories.get",
      args: { ...args, connection: "g1", caller: { holder: "account:account-7", organization: ORGANIZATION } },
    }])
    held["gitHostGithub"] = { [ORGANIZATION]: ["g2"] }
    expect(await call(member, { args })).toEqual({ status: "refused", reason: "that is no connection of this organization's" })
    expect(toComponents()).toHaveLength(1)
  })

  test("the owner repository-choice action retains its strict refusal shape", async () => {
    repositoryReplies.set("g1", denied)
    const { verifyRepositoryChoice } = requiredRepositoryFunctions({ organization: ORGANIZATION, installed, components })
    expect(await invoke(verifyRepositoryChoice, owner, {
      connection: "gitHostGithub:g1", resource: "infrastructureRepository", instance: found.resource.id,
    })).toEqual({ status: "refused", reason: denied.reason })
  })

  test("reading a repository through either member connection leaves its CI assignment alone", async () => {
    held["gitHostGithub"] = { [ORGANIZATION]: ["g1", "g2"] }
    repositoryReplies.set("g2", found)
    const automation = { id: "42", name: "jive-sh/site", connectionId: "gitHostGithub:g2" }
    const unexpectedWrite = async () => { throw new Error("A member read must not select or seed an automation account.") }
    const configured = connectorFunctions({
      organization: ORGANIZATION, installed, components,
      repositoryAccounts: {
        async list(_ctx, mount) { return mount === "gitHostGithub" ? [automation] : [] },
        resolve: unexpectedWrite, observeJob: unexpectedWrite, reconcileSignIn: unexpectedWrite,
      },
    })
    const catalog = () => invoke(configured.groups, member)
    const before = await catalog()
    expect(before.canConnect).toBe(false)
    expect(before.categories[0].connectors[0]).toMatchObject({
      repositories: [automation], system: "github", resourceTypes: ["repository"],
      connections: ["g1", "g2"].map((id) => ({
        connectionId: `gitHostGithub:${id}`, accountName: `account-${id}`, resources: null, enabled: [{ provider: "git-host", resourceType: "repository" }],
      })),
    })
    for (const connection of ["gitHostGithub:g1", "gitHostGithub:g2"]) {
      expect(await invoke(configured.call, member, {
        connection, module: "repositories", function: "get", args: { id: "jive-sh/site" },
      })).toEqual(found)
    }
    expect(await catalog()).toEqual(before)
    expect(toComponents()).toEqual(["g1", "g2"].map((connection) => ({
      function: "gitHostGithub.repositories.get",
      args: { id: "jive-sh/site", connection, caller: { holder: "account:account-7", organization: ORGANIZATION } },
    })))
  })

  test.each([
    { name: "a job of another organization's repository", identity: { ...job, repository_owner_id: "2002" } },
    { name: "a pull request's run", identity: { ...job, event_name: "pull_request" } },
    { name: "another branch", identity: { ...job, ref: "refs/heads/dev" } },
    { name: "another workflow", identity: { ...job, workflow_ref: "jive-sh/site/.github/workflows/release.yml@refs/heads/main" } },
    { name: "no token", identity: null },
    { name: "a person of another organization", identity: { ...owner, organization: "other" } },
  ])("refuses $name before any connector is asked", async ({ identity }) => {
    expect((await call(identity, {})).status).toBe("refused")
    expect(calls).toEqual([])
  })

  test("refuses another organization's connection held in the same connector, and an unknown one, before any function of it runs", async () => {
    for (const connection of ["gitHostGithub:g9", "gitHostGithub:nope", "jira:j1", "gitHostGithub"]) {
      expect(await call(job, { connection })).toEqual({ status: "refused", reason: "that is no connection of this organization's" })
    }
    expect(toComponents()).toEqual([])
  })

  test.each([
    { module: "connection", function: "allow" },
    { module: "connection", function: "disconnect" },
    { module: "connection", function: "connect" },
    { module: "connection", function: "issue" },
    { module: "deviceSignIn", function: "start" },
    { module: "repositories/../connection", function: "allow" },
    { module: "repositories", function: "get.extra" },
  ])("never reaches $module.$function, which a caller could grant or connect with", async (target) => {
    expect((await call(owner, target)).status).toBe("refused")
    expect(toComponents()).toEqual([])
  })

  test("refuses arguments that name the connection or the caller, which only this server sets", async () => {
    for (const args of [{ caller: { holder: "account:root", organization: ORGANIZATION } }, { connection: "g9" }, [1], "x"]) {
      expect((await call(job, { args })).status).toBe("refused")
    }
    expect(toComponents()).toEqual([])
  })

  test("is public, for a token the gate checks, and the inventory is not", () => {
    expect((connectors.call as any).isPublic).toBe(true)
    expect((connectors.issue as any).isPublic).toBe(true)
  })
})

describe("a job's credential", () => {
  const grant = { resourceType: "package", instance: "jive-abstract-organization", permission: "publish" }

  test("is made by the connector for the job's repository, environment and token, for one grant", async () => {
    expect(await invoke(connectors.issue, job, { connection: "gitHostGithub:g1", grant, idToken: "npm-audience-token" })).toEqual({ status: "answered" })
    expect(toComponents()).toEqual([{
      function: "gitHostGithub.connection.issue",
      args: {
        connection: "g1", caller: { holder: "repository:42", organization: ORGANIZATION }, grant,
        job: { repository: { id: "42", owner: "jive-sh", name: "site" }, environment: "Production", step: "deploy", idToken: "npm-audience-token" },
      },
    }])
  })

  test("is never made for a person, or for a job the gate refuses, or from another organization's connection", async () => {
    expect((await invoke(connectors.issue, owner, { connection: "gitHostGithub:g1", grant })).reason).toContain("never a person")
    expect((await invoke(connectors.issue, { ...job, repository_owner_id: "2002" }, { connection: "gitHostGithub:g1", grant })).status).toBe("refused")
    expect((await invoke(connectors.issue, job, { connection: "gitHostGithub:g9", grant })).status).toBe("refused")
    expect(toComponents()).toEqual([])
  })
})

describe("compute", () => {
  test("runs, reads and removes a worker as the job's repository, through the organization's one compute connection", async () => {
    await invoke(compute.run, job, { spec: { pool: "decomp", image: "x" } })
    await invoke(compute.get, job, { id: "decomp/build" })
    await invoke(compute.remove, job, { id: "decomp/build", connection: "computeDigitalOcean:d1" })
    const caller = { holder: "repository:42", organization: ORGANIZATION }
    expect(toComponents()).toEqual([
      { function: "computeDigitalOcean.workers.create", args: { connection: "d1", caller, spec: { pool: "decomp", image: "x" } } },
      { function: "computeDigitalOcean.workers.get", args: { connection: "d1", caller, id: "decomp/build" } },
      { function: "computeDigitalOcean.workers.remove", args: { connection: "d1", caller, id: "decomp/build" } },
    ])
  })

  const spec = { pool: "jive-compute-test", name: "cache", sizeGib: 100, region: "nyc3" }
  const id = "jive-compute-test/cache"
  for (const name of ["Filesystem", "Volume"] as const) {
    test(`the ${name} member actions use the installed filesystem API as the authenticated caller`, async () => {
      await invoke(compute[`create${name}`], owner, { spec })
      await invoke(compute[`remove${name}`], owner, { id })
      const caller = { holder: "account:account-7", organization: ORGANIZATION }
      expect(toComponents()).toEqual([
        { function: "computeDigitalOcean.filesystems.create", args: { connection: "d1", caller, spec } },
        { function: "computeDigitalOcean.filesystems.remove", args: { connection: "d1", caller, id } },
      ])
      expect(await invoke(compute[`create${name}`], null, { spec })).toMatchObject({ status: "refused" })
      expect(await invoke(compute[`remove${name}`], owner, { id, connection: "computeDigitalOcean:other" }))
        .toMatchObject({ status: "refused" })
      expect(toComponents()).toHaveLength(2)
    })
  }

  for (const name of ["filesystem", "volume"] as const) {
    test(`the ${name} CI routes preserve the repository holder and reject injected principals`, async () => {
      const create = compute.ci[`/ci/compute/create-${name}`]
      const remove = compute.ci[`/ci/compute/remove-${name}`]
      const ctx = ctxOf(job) as unknown as Parameters<typeof create>[0]
      await create(ctx, { spec }, {} as never)
      await remove(ctx, { id }, {} as never)
      const caller = { holder: "repository:42", organization: ORGANIZATION }
      expect(toComponents()).toEqual([
        { function: "computeDigitalOcean.filesystems.create", args: { connection: "d1", caller, spec } },
        { function: "computeDigitalOcean.filesystems.remove", args: { connection: "d1", caller, id } },
      ])
      expect(await create(ctx, { spec, caller }, {} as never)).toBeUndefined()
      expect(await remove(ctx, { id, organization: "other" }, {} as never)).toBeUndefined()
      expect(toComponents()).toHaveLength(2)
    })
  }

  test("refuses a job the gate refuses, and a connection that isn't the organization's, before the connector is asked", async () => {
    expect((await invoke(compute.run, { ...job, ref: "refs/heads/other" }, { spec: {} })).status).toBe("refused")
    expect((await invoke(compute.get, job, { id: "w", connection: "computeDigitalOcean:other" })).reason).toBe("That isn't one of the organization's digitalocean connections.")
    held["computeDigitalOcean"] = {}
    expect((await invoke(compute.get, job, { id: "w" })).reason).toBe("The organization has no digitalocean connection.")
    held["computeDigitalOcean"] = { [ORGANIZATION]: ["d1", "d2"] }
    expect((await invoke(compute.get, job, { id: "w" })).reason).toBe("The organization has several digitalocean connections; name one.")
    expect(toComponents()).toEqual([])
  })

  test("only an owner grants, to a repository by its GitHub id or to their own account", async () => {
    const grants = [{ resourceType: "worker", instance: "decomp", permission: "run" }]
    expect(await invoke(compute.allow, owner, { holder: { repository: "42" }, grants })).toEqual({ status: "allowed", holder: "repository:42" })
    expect(await invoke(compute.allow, owner, { holder: { account: "self" }, grants })).toEqual({ status: "allowed", holder: "account:account-7" })
    expect(toComponents()).toEqual([
      { function: "computeDigitalOcean.connection.allow", args: { connection: "d1", organization: ORGANIZATION, holder: "repository:42", grants } },
      { function: "computeDigitalOcean.connection.allow", args: { connection: "d1", organization: ORGANIZATION, holder: "account:account-7", grants } },
    ])
    calls = []
    expect((await invoke(compute.allow, member, { holder: { repository: "42" }, grants })).reason).toBe("Only an owner of this organization may grant compute.")
    expect((await invoke(compute.allow, job, { holder: { repository: "42" }, grants })).reason).toBe("Only an owner of this organization may grant compute.")
    expect((await invoke(compute.allow, owner, { holder: { repository: "jive-sh/site" }, grants })).status).toBe("refused")
    expect((await invoke(compute.allow, owner, { holder: { repository: "42" }, grants: [{ ...grants[0], immutableId: "x" }] })).status).toBe("refused")
    expect(toComponents()).toEqual([])
  })

  test("takes one worker report, answering only whether the connector took it", async () => {
    const report = (body: string) => (compute.workerReport as any)._handler(ctxOf(null), new Request("https://x/report", { method: "POST", body }))
    const valid = { worker: "w1", secret: "right", exitCode: 0, timedOut: false, outputBase64: "" }
    expect((await report(JSON.stringify(valid))).status).toBe(204)
    expect((await report(JSON.stringify({ ...valid, secret: "wrong" }))).status).toBe(403)
    expect((await report(JSON.stringify({ ...valid, exitCode: "0" }))).status).toBe(400)
    expect((await report("not json")).status).toBe(400)
    expect((await report("x".repeat(128 * 1024 + 1))).status).toBe(413)
    expect(toComponents().map(({ args }) => args)).toEqual([valid, { ...valid, secret: "wrong" }])
  })
})
