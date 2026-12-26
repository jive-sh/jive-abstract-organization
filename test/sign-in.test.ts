import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { githubIdentity } from "jive-connector-github"
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../app/ci-gate/claims"
import { GITHUB_ACTIONS_ISSUER, PLAIN, WITH_GITHUB } from "./github-pipeline"
import { connectorFunctions } from "../app/connectors/functions"
import type { InstalledConnector } from "../app/connectors/inventory"

/**
 * The app's Connectors flow on the organization's server: `groups` for any member, and a device-code sign-in for an
 * owner, over connector components that record each call. The device sign-in itself is the connector's
 * (`defineDeviceSignIn` in jive-abstract-connector), tested there.
 */
const ORGANIZATION = "jive-sh"
const owner = { issuer: "https://api.jive.sh", subject: "account-7", organization: ORGANIZATION, role: "owner" }
const member = { ...owner, subject: "account-8", role: "member" }
const job = {
  issuer: GITHUB_ACTIONS_ISSUER, repository_id: "42", repository_owner_id: "1001", repository: "jive-sh/docs",
  workflow_ref: "jive-sh/docs/.github/workflows/pipeline.yml@refs/heads/main", job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/heads/main", event_name: "push", runner_environment: "github-hosted", environment: "Production", iat: Math.floor(Date.now() / 1000),
}

const device = { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] } as const
const region = { inputs: [{ name: "region", input: { _tag: "Choice", options: ["nyc2", "ams3"] } }], steps: [{ kind: "oauth-pkce" }, { kind: "done" }] } as const
const zone = { inputs: [{ name: "account", input: { _tag: "FreeText" } }], steps: [{ kind: "device-code" }, { kind: "done" }] } as const
const installed: ReadonlyArray<InstalledConnector> = [
  { ...PLAIN, mount: "gitHostGithub", identity: { system: "github", name: "GitHub", reach: "repositoryOwner", passkeySites: [], signIn: { _tag: "Offered" as const, declaration: device } } },
  { ...PLAIN, mount: "computeDigitalOcean", identity: { system: "digitalocean", name: "DigitalOcean", reach: "account", passkeySites: [], signIn: { _tag: "Offered", declaration: region } } },
  { ...PLAIN, mount: "domainHostCloudflare", identity: { system: "cloudflare", name: "Cloudflare", reach: "account", passkeySites: [], signIn: { _tag: "Offered", declaration: zone } } },
  { ...PLAIN, mount: "taskBoardJira", identity: { system: "jira", name: "Jira", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" as const } } },
]
const types: Record<string, ReadonlyArray<{ provider: string; type: string }>> = {
  gitHostGithub: [{ provider: "git-host", type: "repository" }, { provider: "git-host", type: "organization" }],
  computeDigitalOcean: [{ provider: "compute", type: "worker" }, { provider: "compute", type: "filesystem" }],
  domainHostCloudflare: [{ provider: "domain-host", type: "zone" }],
  taskBoardJira: [{ provider: "task-board", type: "board" }],
}
const selectedResource = { provider: "git-host", resourceType: "repository" }
const offeredResource = { ...selectedResource, label: "Repositories", description: "Git repositories", permissions: ["read"] }

let calls: Array<{ readonly function: string; readonly args: any }>
let pollAnswer: unknown
let presentAnswer: unknown
const componentOf = (name: string) => new Proxy({}, { get: (_target, module) => new Proxy({}, { get: (_inner, fn) => `${name}.${String(module)}.${String(fn)}` }) })
const components: Record<string, any> = Object.fromEntries(installed.map(({ mount }) => [mount, componentOf(mount)]))
const started = { status: "started", requestId: "req-1", verificationUrl: "https://github.com/login/device", userCode: "ABCD-1234", expiresAt: 1_900_000_000_000, pollAfterMs: 5000 }
const run = async (reference: string, args: any) => {
  calls.push({ function: reference, args })
  const [mount, module, name] = reference.split(".") as [string, string, string]
  if (module === "connection" && name === "types") return types[mount]
  if (module === "connection" && name === "forOrganization") return mount === "gitHostGithub" && args.organization === ORGANIZATION ? [{ connection: "g1", account: { id: "1", name: "alex-gh" }, expiresAt: null, resources: [selectedResource] }] : []
  if (module === "connection" && name === "offers") return [offeredResource]
  if (module === "connection" && name === "request") return { status: "ready", warning: "Can read repositories." }
  if (module === "deviceSignIn" && name === "start") return started
  if (module === "deviceSignIn" && name === "poll") return pollAnswer
  if (module === "deviceSignIn" && name === "present") return presentAnswer
  return null
}
const ctxOf = (identity: Record<string, unknown> | null) => ({ auth: { getUserIdentity: async () => identity }, runQuery: run, runAction: run, runMutation: run })
const connectors = connectorFunctions({ organization: ORGANIZATION, installed, components })
const invoke = (fn: unknown, identity: Record<string, unknown> | null, args: unknown = {}): Promise<any> => (fn as any)._handler(ctxOf(identity), args)
const toSignIn = () => calls.filter(({ function: name }) => name.includes(".deviceSignIn."))

beforeEach(() => {
  calls = []
  pollAnswer = { status: "pending", pollAfterMs: 7000 }
  presentAnswer = started
  process.env[GITHUB_OWNER_ID_VARIABLE] = "1001"
  process.env[GITHUB_OWNER_LOGIN_VARIABLE] = "Jive-sh"
})
afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE]
  delete process.env[GITHUB_OWNER_LOGIN_VARIABLE]
})

describe("the organization's connectors, grouped", () => {
  test("group each connector under the providers it implements, with its mount, its connections and the sign-in the app can run", async () => {
    const groups = await invoke(connectors.groups, owner)
    expect(groups.canConnect).toBe(true)
    expect(groups.categories.map(({ kind, name }: { kind: string; name: string }) => ({ kind, name }))).toEqual([
      { kind: "git-host", name: "Git host" }, { kind: "compute", name: "Compute" }, { kind: "domain-host", name: "Domain host" }, { kind: "task-board", name: "Task board" },
    ])
    expect(groups.categories[0].connectors).toEqual([{
      mount: "gitHostGithub", system: "github", name: "GitHub", connectHosts: ["app"], connect: device,
      resourceTypes: ["organization", "repository"], offers: [],
      connections: [{ connectionId: "gitHostGithub:g1", accountName: "alex-gh", resources: null, enabled: [selectedResource] }],
    }])
  })

  test("lists enabled resources separately and passes only the owner's selected resources to a new sign-in", async () => {
    const mount = "gitHostGithub"
    const modern = connectorFunctions({
      organization: ORGANIZATION,
      installed: installed.map((connector) => connector.mount === mount ? { ...connector, requestedResources: true } : connector),
      components,
    })
    const groups = await invoke(modern.groups, owner)
    expect(groups.categories[0].connectors[0]).toMatchObject({
      offers: [offeredResource],
      connections: [{ enabled: [selectedResource] }],
    })
    const requested = [selectedResource]
    expect(await invoke(modern.request, owner, { mount, requested })).toEqual({ warning: "Can read repositories." })
    expect(await invoke(modern.startSignIn, owner, { mount, inputs: {}, requested: [] })).toMatchObject({ status: "refused" })
    expect(toSignIn()).toEqual([])
    expect(await invoke(modern.startSignIn, owner, { mount, inputs: {}, requested })).toMatchObject({ status: "waiting" })
    expect(toSignIn()).toEqual([{
      function: "gitHostGithub.deviceSignIn.start",
      args: { owner: owner.subject, organization: ORGANIZATION, requested },
    }])
  })

  test("show no sign-in for a connector that needs a redirect back, or has none", async () => {
    const groups = await invoke(connectors.groups, owner)
    const connector = (mount: string) => groups.categories.flatMap((category: any) => category.connectors).find((one: any) => one.mount === mount)
    expect(connector("computeDigitalOcean")).toMatchObject({ connect: null, connectHosts: [] })
    expect(connector("taskBoardJira")).toMatchObject({ connect: null, connectHosts: [] })
    expect(connector("domainHostCloudflare")).toMatchObject({ connect: zone, connectHosts: ["app"] })
  })

  test("keep the accounts of a connector built before identities declared a sign-in this way, and offer no sign-in to it", async () => {
    const older = { ...PLAIN, mount: "gitHostGithub", identity: { system: "github", name: "GitHub", connect: device } as never }
    const alone = connectorFunctions({ organization: ORGANIZATION, installed: [older], components })
    const [category] = (await invoke(alone.groups, owner)).categories
    expect(category.connectors).toMatchObject([{ connect: null, connectHosts: [], connections: [{ connectionId: "gitHostGithub:g1", accountName: "alex-gh" }] }])
    expect(await invoke(alone.startSignIn, owner, { mount: older.mount, inputs: {} })).toMatchObject({ status: "refused" })
  })

  test("a member reads them, but may not connect", async () => {
    expect((await invoke(connectors.groups, member)).canConnect).toBe(false)
  })

  test.each([
    { name: "a person of another organization", identity: { ...owner, organization: "other" } },
    { name: "a job of the CI gate", identity: job },
    { name: "no token", identity: null },
  ])("refuses $name", async ({ identity }) => {
    await expect(invoke(connectors.groups, identity)).rejects.toThrow("Only a member of this organization may read its connectors.")
  })
})

describe("an owner's sign-in", () => {
  test("starts the connector's own device sign-in as the owner's account, for this organization, and shows its code", async () => {
    expect(await invoke(connectors.startSignIn, owner, { mount: "gitHostGithub", inputs: {} })).toEqual({
      status: "waiting", requestId: "req-1",
      step: { kind: "device-code", verificationUrl: "https://github.com/login/device", userCode: "ABCD-1234", expiresAt: 1_900_000_000_000, pollAfterMs: 5000 },
    })
    expect(toSignIn()).toEqual([{ function: "gitHostGithub.deviceSignIn.start", args: { owner: "account-7", organization: ORGANIZATION } }])
  })

  test("passes the connector's inputs, only once they are all there and valid", async () => {
    expect((await invoke(connectors.startSignIn, owner, { mount: "domainHostCloudflare", inputs: {} })).reason).toBe("Enter the requested connector inputs.")
    expect((await invoke(connectors.startSignIn, owner, { mount: "domainHostCloudflare", inputs: { account: "a", extra: "b" } })).reason).toBe("Enter the requested connector inputs.")
    expect(toSignIn()).toEqual([])
    await invoke(connectors.startSignIn, owner, { mount: "domainHostCloudflare", inputs: { account: "acme" } })
    expect(toSignIn()).toEqual([{ function: "domainHostCloudflare.deviceSignIn.start", args: { owner: "account-7", organization: ORGANIZATION, inputs: { account: "acme" } } }])
  })

  test("polls it as the same account, serving this organization with its GitHub owner's login as the reach", async () => {
    expect(await invoke(connectors.pollSignIn, owner, { mount: "gitHostGithub", requestId: "req-1" })).toMatchObject({ status: "waiting", requestId: "req-1", step: { pollAfterMs: 7000 } })
    expect(toSignIn()[0]).toEqual({ function: "gitHostGithub.deviceSignIn.poll", args: { owner: "account-7", requestId: "req-1", organization: ORGANIZATION, uses: [{ organization: ORGANIZATION, reach: ["jive-sh"] }] } })
  })

  /** One connector installed alone, so the poll it gets is the only one recorded. */
  const usesPolledWith = async (connector: InstalledConnector) => {
    const alone = connectorFunctions({ organization: ORGANIZATION, installed: [connector], components: { [connector.mount]: componentOf(connector.mount) } })
    await invoke(alone.pollSignIn, owner, { mount: connector.mount, requestId: "req-1" })
    return toSignIn().find(({ function: name }) => name === `${connector.mount}.deviceSignIn.poll`)?.args.uses
  }
  const signsInOn = (identity: { readonly system: string; readonly name: string }) => ({ ...PLAIN, mount: `${identity.system}Connector`, identity: { ...identity, reach: "account" as const, passkeySites: [], signIn: { _tag: "Offered" as const, declaration: device } } })

  test("polls jive-connector-github's own connector with the GitHub owner's login as the reach", async () => {
    expect(await usesPolledWith({ ...PLAIN, mount: "github", identity: githubIdentity })).toEqual([{ organization: ORGANIZATION, reach: ["jive-sh"] }])
  })

  test.each([
    { name: "Cloudflare", connector: installed.find(({ mount }) => mount === "domainHostCloudflare")! },
    { name: "npm", connector: signsInOn({ system: "npm", name: "npm" }) },
    { name: "Convex", connector: signsInOn({ system: "convex", name: "Convex" }) },
  ])("polls $name, where a GitHub login names nothing, with everything as the reach", async ({ connector }) => {
    expect(await usesPolledWith(connector)).toEqual([{ organization: ORGANIZATION, reach: ["*"] }])
  })

  test("polls any connector that declares the repositories' owner as its reach with that login, whatever its system is called", async () => {
    const { identity, mount } = signsInOn({ system: "another-git-host", name: "Another git host" })
    expect(await usesPolledWith({ ...PLAIN, mount, identity: { ...identity, reach: "repositoryOwner" } })).toEqual([{ organization: ORGANIZATION, reach: ["jive-sh"] }])
  })

  test("refuses a connector that declares no reach, and one that declares another, before it is asked anything", async () => {
    for (const declared of [{}, { reach: "everything" }]) {
      const { identity: { reach: _reach, ...identity }, mount } = signsInOn({ system: "older", name: "Older" })
      const alone = connectorFunctions({ organization: ORGANIZATION, installed: [{ ...PLAIN, mount, identity: { ...identity, ...declared } as never }], components: { [mount]: componentOf(mount) } })
      const refusal = { status: "refused", reason: "Older doesn't say what a sign-in may act on. Update its connector." }
      expect(await invoke(alone.startSignIn, owner, { mount, inputs: {} })).toEqual(refusal)
      expect(await invoke(alone.pollSignIn, owner, { mount, requestId: "req-1" })).toEqual(refusal)
      expect(await invoke(alone.connect, owner, { connector: "older" })).toEqual(refusal)
      expect(await invoke(alone.pollConnect, owner, { connector: "older", requestId: "req-1" })).toEqual(refusal)
    }
    expect(toSignIn()).toEqual([])
  })

  test("polls each connector of one server with its own reach, whichever is installed first", async () => {
    await invoke(connectors.pollSignIn, owner, { mount: "domainHostCloudflare", requestId: "req-1" })
    await invoke(connectors.pollSignIn, owner, { mount: "gitHostGithub", requestId: "req-1" })
    const polls = toSignIn().filter(({ function: name }) => name.endsWith(".deviceSignIn.poll"))
    expect(polls.map(({ function: name, args }) => ({ name, uses: args.uses }))).toEqual([
      { name: "domainHostCloudflare.deviceSignIn.poll", uses: [{ organization: ORGANIZATION, reach: ["*"] }] },
      { name: "gitHostGithub.deviceSignIn.poll", uses: [{ organization: ORGANIZATION, reach: ["jive-sh"] }] },
    ])
  })

  test("with no GitHub owner's login set, polls every connector with everything as the reach", async () => {
    delete process.env[GITHUB_OWNER_LOGIN_VARIABLE]
    expect(await usesPolledWith({ ...PLAIN, mount: "github", identity: githubIdentity })).toEqual([{ organization: ORGANIZATION, reach: ["*"] }])
    expect(await usesPolledWith(installed.find(({ mount }) => mount === "domainHostCloudflare")!)).toEqual([{ organization: ORGANIZATION, reach: ["*"] }])
  })

  test.each([
    { name: "connected, as the connection's id", answer: { status: "connected", account: "alex-gh", connectionId: "g2" }, result: { status: "completed", step: { kind: "done", connectionId: "gitHostGithub:g2" } } },
    { name: "expired", answer: { status: "expired" }, result: { status: "refused", reason: "This connector sign-in expired. Start it again." } },
    { name: "denied, with why", answer: { status: "denied", reason: "The sign-in was declined on GitHub." }, result: { status: "refused", reason: "The sign-in was declined on GitHub." } },
    { name: "refused, with why", answer: { status: "refused", reason: "additional accounts are unavailable" }, result: { status: "refused", reason: "additional accounts are unavailable" } },
  ])("answers a sign-in that ended $name", async ({ answer, result }) => {
    pollAnswer = answer
    expect(await invoke(connectors.pollSignIn, owner, { mount: "gitHostGithub", requestId: "req-1" })).toEqual(result)
  })

  test("answers expired when the waiting code is another request's", async () => {
    presentAnswer = { ...started, requestId: "req-other" }
    expect(await invoke(connectors.pollSignIn, owner, { mount: "gitHostGithub", requestId: "req-1" })).toEqual({ status: "refused", reason: "This connector sign-in expired. Start it again." })
  })

  test("refuses a connector that signs in by a redirect back, one with no sign-in, and one not installed, before any is asked", async () => {
    expect((await invoke(connectors.startSignIn, owner, { mount: "computeDigitalOcean", inputs: { region: "nyc2" } })).reason).toContain("redirect back to Jive")
    expect((await invoke(connectors.pollSignIn, owner, { mount: "computeDigitalOcean", requestId: "r" })).reason).toContain("redirect back to Jive")
    expect((await invoke(connectors.startSignIn, owner, { mount: "taskBoardJira", inputs: {} })).reason).toBe("This connector sign-in is unavailable.")
    expect((await invoke(connectors.startSignIn, owner, { mount: "gitLab", inputs: {} })).reason).toBe("This connector sign-in is unavailable.")
    expect(toSignIn()).toEqual([])
  })

  test.each([
    { name: "a member", identity: member },
    { name: "an owner of another organization", identity: { ...owner, organization: "other" } },
    { name: "a job of the CI gate", identity: job },
    { name: "no token", identity: null },
  ])("is refused to $name, and no connector is asked", async ({ identity }) => {
    expect((await invoke(connectors.startSignIn, identity, { mount: "gitHostGithub", inputs: {} })).status).toBe("refused")
    expect((await invoke(connectors.pollSignIn, identity, { mount: "gitHostGithub", requestId: "req-1" })).status).toBe("refused")
    expect(toSignIn()).toEqual([])
  })

  test("all three are public, for the app's token", () => {
    expect([(connectors.groups as any).isPublic, (connectors.startSignIn as any).isPublic, (connectors.pollSignIn as any).isPublic]).toEqual([true, true, true])
  })
})
