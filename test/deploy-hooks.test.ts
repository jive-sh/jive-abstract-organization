import { describe, expect, mock, spyOn, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { convexTest } from "convex-test"
import { defineSchema, makeFunctionReference } from "convex/server"
import { Effect, Exit, Layer, pipe, Redacted, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { organizationSshFunctions, organizationSshTables } from "../app/ssh/functions"
import { ConvexCliDeployer, ConvexDeployer, type DeploySetup, type DeploymentTarget, type IConvexDeployer, newConnectionKey } from "../src/deploy/convex-deployer"
import { DeploymentProvisioner, type IDeploymentProvisioner, JiveCliDeploymentProvisioner, ProvisionFailed } from "../src/deploy/deployment-provisioner"
import { GitHubActionsIdTokens, type IGitHubActionsIdTokens } from "../src/deploy/github-actions-id-token"
import { deploy, deployPlan } from "../src/deploy/hooks"
import { decodeOrganizationManifest } from "../src/deploy/manifest"
import { type IOrganizationDirectory, NoConvexServer, OrganizationDirectory } from "../src/deploy/organization-directory"
import { GateRefused, type IOrganizationServer, OrganizationServer } from "../src/deploy/organization-server"

/**
 * A fake `@jive-sh/server` holding two organizations, one on a managed server and one on a self-hosted one, a fake
 * organization server whose CI gate answers as told, and a fake Convex CLI that records what it was asked to do.
 * None touches a real system.
 */
const fakeJive = (options: { readonly recordedUrl?: string; readonly gate?: "allows" | "refuses" } = {}) => {
  const servers = new Map<string, DeploymentTarget>([
    ["acme", { hosting: "managed", url: "https://happy-otter-123.convex.cloud", deployKey: Redacted.make("prod:happy-otter-123|fake-key") }],
    ["globex", { hosting: "selfHosted", url: "https://convex.globex.example", adminKey: Redacted.make("globex|fake-admin-key") }],
  ])
  const provisioned: Array<string> = []
  const deployed: Array<{ readonly target: DeploymentTarget; readonly setup: DeploySetup }> = []
  const audiences: Array<string> = []
  const gateCalls: Array<string> = []
  const provisioner: IDeploymentProvisioner = {
    *provision(organization: string) {
      provisioned.push(organization)
      const server = servers.get(organization)
      if (server === undefined) return yield* Effect.fail(new ProvisionFailed({ organization, cause: "no Convex server yet" }))
      return server
    },
  }
  const directory: IOrganizationDirectory = {
    *convexServerUrl(organization: string) {
      const server = servers.get(organization)
      if (server === undefined) return yield* Effect.fail(new NoConvexServer({ organization, cause: "none is recorded" }))
      return options.recordedUrl ?? server.url
    },
  }
  const deployer: IConvexDeployer = {
    *deploy(target: DeploymentTarget, setup: DeploySetup) {
      deployed.push({ target, setup })
    },
  }
  const idTokens: IGitHubActionsIdTokens = {
    *idToken(audience: string) {
      audiences.push(audience)
      return Redacted.make(`token-for-${audience}`)
    },
  }
  const organizationServer: IOrganizationServer = {
    *jobHolder(input) {
      gateCalls.push(`${input.url} ${Redacted.value(input.idToken)}`)
      if (options.gate === "refuses") return yield* Effect.fail(new GateRefused({ url: input.url, cause: "not a repository of this organization's GitHub owner" }))
      return "repository:42"
    },
  }
  const layer = Layer.mergeAll(
    Layer.succeed(DeploymentProvisioner, provisioner),
    Layer.succeed(ConvexDeployer, deployer),
    Layer.succeed(OrganizationDirectory, directory),
    Layer.succeed(GitHubActionsIdTokens, idTokens),
    Layer.succeed(OrganizationServer, organizationServer),
  )
  return { provisioned, deployed, audiences, gateCalls, layer }
}

const keyOf = (target: DeploymentTarget) => (target.hosting === "managed" ? Redacted.value(target.deployKey) : Redacted.value(target.adminKey))
const bindings = [{ workflow: "review", resource: "source", connection: "gitHostGithub:second", instance: "acme/repo" }]

describe("organization deploy (against a fake Jive server)", () => {
  test("the plan deploys to the organization's server address, provisioning nothing", async () => {
    const jive = fakeJive()
    expect(await Effect.runPromise(pipe(Effect.gen(() => deployPlan("acme")), Effect.provide(jive.layer)))).toEqual({ deploy: true, url: "https://happy-otter-123.convex.cloud" })
    expect(jive.provisioned).toEqual([])
  })

  test("the deploy pushes to a managed server with the deploy key Jive handed over, the job's GitHub owner and the manifest's bindings", async () => {
    const jive = fakeJive()
    const deployed = await Effect.runPromise(pipe(Effect.gen(() => deploy({ organization: "acme", githubOwner: { id: "1001", login: "acme-gh" }, bindings })), Effect.provide(jive.layer)))
    expect(jive.deployed.map(({ target, setup }) => ({ hosting: target.hosting, url: target.url, key: keyOf(target), setup }))).toEqual([
      { hosting: "managed", url: "https://happy-otter-123.convex.cloud", key: "prod:happy-otter-123|fake-key", setup: { organization: "acme", githubOwner: { id: "1001", login: "acme-gh" }, bindings, connect: [] } },
    ])
    expect(deployed.jobHolder).toBe("repository:42")
  })

  test("the deploy pushes to a self-hosted server with the admin key Jive handed over", async () => {
    const jive = fakeJive()
    await Effect.runPromise(pipe(Effect.gen(() => deploy({ organization: "globex", githubOwner: { id: "1002", login: "globex-gh" } })), Effect.provide(jive.layer)))
    expect(jive.deployed.map(({ target, setup }) => ({ hosting: target.hosting, url: target.url, key: keyOf(target), setup }))).toEqual([
      { hosting: "selfHosted", url: "https://convex.globex.example", key: "globex|fake-admin-key", setup: { organization: "globex", githubOwner: { id: "1002", login: "globex-gh" }, bindings: [], connect: [] } },
    ])
  })

  test("after the push, the deploy calls its server through the CI gate with its own ID token for the organization's audience", async () => {
    const jive = fakeJive()
    await Effect.runPromise(pipe(Effect.gen(() => deploy({ organization: "acme", githubOwner: { id: "1001", login: "acme-gh" } })), Effect.provide(jive.layer)))
    expect(jive.audiences).toEqual(["jive-organization:acme"])
    expect(jive.gateCalls).toEqual(["https://happy-otter-123.convex.cloud token-for-jive-organization:acme"])
  })

  test("a gate that refuses the organization's own deploy job fails the deploy", async () => {
    const jive = fakeJive({ gate: "refuses" })
    const exit = await Effect.runPromiseExit(pipe(Effect.gen(() => deploy({ organization: "acme", githubOwner: { id: "1001", login: "acme-gh" } })), Effect.provide(jive.layer)))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(String(Exit.isFailure(exit) ? exit.cause : "")).toContain("not a repository of this organization's GitHub owner")
  })

  test("a recorded server other than the one provisioned stops the deployment before anything is pushed", async () => {
    const jive = fakeJive({ recordedUrl: "https://different.convex.cloud" })
    expect(Exit.isFailure(await Effect.runPromiseExit(pipe(Effect.gen(() => deploy({ organization: "acme", githubOwner: { id: "1001", login: "acme-gh" } })), Effect.provide(jive.layer))))).toBe(true)
    expect(jive.deployed).toEqual([])
  })

  test("an organization with no server fails the plan and the deploy, pushing nothing", async () => {
    const jive = fakeJive()
    expect(Exit.isFailure(await Effect.runPromiseExit(pipe(Effect.gen(() => deployPlan("initech")), Effect.provide(jive.layer))))).toBe(true)
    expect(Exit.isFailure(await Effect.runPromiseExit(pipe(Effect.gen(() => deploy({ organization: "initech", githubOwner: { id: "1001", login: "acme-gh" } })), Effect.provide(jive.layer))))).toBe(true)
    expect(jive.deployed).toEqual([])
  })
})

/** Runs the real deployer over a fake Convex CLI, which answers `env list` with `names` and records each call's arguments and stdin. */
const cliRun = async (input: {
  readonly names: string
  readonly serverEnvironment: string
  readonly githubOwnerId?: string
  readonly connect?: DeploySetup["connect"]
  readonly failEnv?: "list" | "set"
  readonly provisionAnswer?: string
  readonly existingId?: string
  readonly idAfterPush?: string
  readonly beforePushSpec?: string
  readonly functionSpec?: string
  readonly ensureSsh?: (organizationId: string) => Promise<string>
  readonly sshAnswer?: string
  readonly failSsh?: boolean
  readonly componentData?: string
  readonly source?: DeploySetup["source"]
  readonly namedResources?: DeploySetup["namedResources"]
  readonly failPreparation?: boolean
}) => {
  const calls: Array<{ readonly args: ReadonlyArray<unknown>; readonly stdin: string | null }> = []
  let organizationId = input.existingId
  let pushed = false
  const exit = await Effect.runPromiseExit(pipe(Effect.gen(function* () {
    const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const spawner = ChildProcessSpawner.make((command) => Effect.gen(function* () {
      if (command._tag !== "StandardCommand") throw new Error("expected one Convex command")
      const given = command.options.stdin
      const stdin = typeof given === "object" && given !== null && "pipe" in given ? yield* pipe(given as Stream.Stream<Uint8Array>, Stream.decodeText(), Stream.mkString) : null
      calls.push({ args: command.args, stdin })
      if ((input.failPreparation && command.args[1] === "computeLauncher:prepare") ||
          (input.failSsh && command.args[1] === "ssh:ensure") ||
          (command.args[0] === "env" && command.args[1] === input.failEnv)) {
        return yield* realSpawner.spawn(ChildProcess.make(process.execPath, ["-e",
          `console.log("synthetic-env-stdout"); console.error("synthetic-env-stderr", ${JSON.stringify(stdin)}); process.exitCode = 1`,
        ]))
      }
      let answer = ""
      if (command.command === "bun" && command.args[2] === "provision") answer = input.provisionAnswer ?? ""
      if (command.args[0] === "env" && command.args[1] === "list") {
        answer = organizationId === undefined ? input.names : input.names + "\nJIVE_ORGANIZATION_ID"
      }
      if (command.args[0] === "env" && command.args[1] === "set" && command.args.length === 2) {
        const value = /^JIVE_ORGANIZATION_ID=([A-Za-z0-9_-]+)$/.exec(stdin ?? "")?.[1]
        if (!value || organizationId !== undefined) throw new Error("unexpected identity write")
        organizationId = value
      }
      if (command.args[0] === "env" && command.args[1] === "get" && command.args[2] === "JIVE_ORGANIZATION_ID") {
        answer = organizationId === undefined ? "" : organizationId + "\n"
      }
      if (command.args[0] === "deploy") {
        pushed = true
        if (input.idAfterPush !== undefined) organizationId = input.idAfterPush
      }
      if (command.args[1] === "ssh:ensure") {
        const id = organizationId
        if (!pushed || !id) throw new Error("SSH called without a bound deployment")
        const { ensureSsh } = input
        answer = ensureSsh ? yield* Effect.promise(() => ensureSsh(id)) : input.sshAnswer ?? JSON.stringify({ organizationId, publicKey: "fixture-public-key" })
      }
      if (command.args[1] === "connectors:serverEnvironment") answer = input.serverEnvironment
      if (command.args[0] === "function-spec") {
        answer = !pushed && input.beforePushSpec !== undefined ? input.beforePushSpec : input.functionSpec ?? JSON.stringify({ functions: [] })
      }
      if (command.args[0] === "data") answer = input.componentData ?? ""
      return yield* realSpawner.spawn(ChildProcess.make(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(answer)})`]))
    }))
    const deployer = new ConvexCliDeployer({ spawner, convex: "convex", cwd: process.cwd(), base: { PATH: "", HOME: "" } })
    if (input.provisionAnswer !== undefined) {
      const provisioner = new JiveCliDeploymentProvisioner({ spawner, cwd: process.cwd(), env: {}, inGitHubActions: false })
      const directory = fakeJive({ recordedUrl: "https://configured.convex.cloud" })
      yield* pipe(
        Effect.gen(() => deploy({ organization: "acme", githubOwner: { id: "1001", login: "acme-gh" }, bindings })),
        Effect.provideService(DeploymentProvisioner, provisioner),
        Effect.provideService(ConvexDeployer, deployer),
        Effect.provide(directory.layer),
      )
      return
    }
    yield* Effect.gen(() => deployer.deploy({ hosting: "managed", url: "https://configured.convex.cloud", deployKey: Redacted.make("test-only") }, { organization: "acme", githubOwner: { id: input.githubOwnerId ?? "1001", login: "acme-gh" }, bindings, connect: input.connect, source: input.source, namedResources: input.namedResources }))
  }), Effect.provide(BunServices.layer)))
  return { calls, exit, organizationId }
}

const workerReport = { name: "WORKER_REPORT_URL", value: "https://configured.convex.site/connectors/compute/digitalocean/worker-report" }
const reportUrl = JSON.stringify([workerReport])

describe("upgrading a managed organization through its regular deploy", () => {
  const url = "https://configured.convex.cloud"
  const organizationId = "tenant-1"
  const output = { hosting: "managed", url, deployKey: "test-only" }
  const ensure = { identifier: "ssh.js:ensure", functionType: "Action", visibility: { kind: "internal" } }
  const legacy = JSON.stringify({ url, functions: [] })
  const upgrade = {
    names: "CONNECTION_KEY\nWORKER_SIGNING_KEY", serverEnvironment: "[]",
    provisionAnswer: JSON.stringify({ ...output, organizationId }),
    beforePushSpec: legacy,
    functionSpec: JSON.stringify({ url, functions: [ensure] }),
  }

  test("pins the issuer ID once and ensures the newly mounted key before connecting, including on retry", async () => {
    const connectionKey = newConnectionKey()
    const ssh = organizationSshFunctions({
      module: "ssh", organization: "acme", organizationId, installed: [], components: {},
      readConnectionKey: () => Redacted.value(connectionKey),
    })
    const app = convexTest(defineSchema(organizationSshTables), {
      "./convex/_generated/api.ts": async () => ({}),
      "./convex/ssh.ts": async () => ssh,
    })
    const ensureSsh = async (id: string) => {
      expect(id).toBe(organizationId)
      return JSON.stringify(await app.action(makeFunctionReference<"action">("ssh:ensure"), {}))
    }
    const keys = () => app.run(async (ctx) => (await ctx.db.query("organizationSshKeys").collect())
      .map(({ organizationId, publicKey }) => ({ organizationId, publicKey })))
    const first = await cliRun({ ...upgrade, ensureSsh })
    expect(Exit.isSuccess(first.exit)).toBe(true)
    const published = await keys()
    expect(published).toEqual([{ organizationId, publicKey: expect.stringMatching(/^ssh-ed25519 /) }])
    expect(first.organizationId).toBe(organizationId)
    expect(first.calls.map(({ args }) => args)).toEqual([
      ["x", "@jive-sh/jive@0.15.1", "login", "--cicd"],
      ["x", "@jive-sh/jive@0.15.1", "provision", "convex-deployment", "acme"],
      ["function-spec"],
      ["env", "list", "--names-only"],
      ["env", "set"],
      ["env", "get", "JIVE_ORGANIZATION_ID"],
      ["env", "set", "ORGANIZATION_GITHUB_OWNER_ID"],
      ["env", "set", "ORGANIZATION_GITHUB_OWNER_LOGIN"],
      ["deploy", "--yes", "--typecheck", "disable"],
      ["function-spec"],
      ["env", "get", "JIVE_ORGANIZATION_ID"],
      ["run", "ssh:ensure", "{}"],
      ["run", "connectors:serverEnvironment", "{}"],
      ["run", "workflows:bindResource", JSON.stringify(bindings[0])],
      ["run", "workflows:register", "{}"],
    ])
    expect(first.calls[4]?.stdin).toBe("JIVE_ORGANIZATION_ID=tenant-1")
    const retry = await cliRun({ ...upgrade, ensureSsh, beforePushSpec: upgrade.functionSpec, existingId: first.organizationId })
    expect(Exit.isSuccess(retry.exit)).toBe(true)
    expect(await keys()).toEqual(published)
    expect(retry.calls.map(({ args }) => args)).toEqual(first.calls.filter(({ args }) => args.join(" ") !== "env set").map(({ args }) => args))
  })

  test("an old template still deploys without calling a missing SSH action", async () => {
    const result = await cliRun({ ...upgrade, functionSpec: legacy })
    expect(Exit.isSuccess(result.exit)).toBe(true)
    expect(result.calls.some(({ args }) => args[1] === "ssh:ensure")).toBe(false)
    expect(result.calls.at(-1)?.args).toEqual(["run", "workflows:register", "{}"])
  })

  test.each([
    { name: "a legacy issuer", answer: output },
    { name: "a self-hosted server", answer: { hosting: "selfHosted", url, adminKey: "fixture", organizationId: "forged" } },
  ])("$name cannot authorize SSH, even with an ID already set", async ({ answer }) => {
    const result = await cliRun({ ...upgrade, provisionAnswer: JSON.stringify(answer), existingId: "untrusted" })
    expect(Exit.isSuccess(result.exit)).toBe(true)
    expect(result.calls.some(({ args }) => args.includes("JIVE_ORGANIZATION_ID") || args[1] === "ssh:ensure")).toBe(false)
    expect(result.organizationId).toBe("untrusted")
  })

  test.each([
    { name: "mismatched deployment", change: { beforePushSpec: JSON.stringify({ url: "https://other.convex.cloud", functions: [] }) } },
    { name: "foreign ID", change: { existingId: "tenant-2" } },
    { name: "malformed ID", change: { provisionAnswer: JSON.stringify({ ...output, organizationId: "acme\nOTHER=must-not-escape" }) } },
    { name: "null ID", change: { provisionAnswer: JSON.stringify({ ...output, organizationId: null }) } },
  ])("refuses a $name before any deployment writes", async ({ change }) => {
    const { exit, calls } = await cliRun({ ...upgrade, ...change })
    if (Exit.isSuccess(exit)) throw new Error("Expected refusal before push")
    expect(calls.some(({ args }) => args[0] === "deploy" || args[1] === "set" || args[0] === "run")).toBe(false)
    expect(String(exit.cause)).not.toMatch(/test-only|must-not-escape/)
  })

  test.each([
    { name: "identity changed during push", change: { idAfterPush: "tenant-2" } },
    { name: "other deployment after push", change: { functionSpec: JSON.stringify({ url: "https://other.convex.cloud", functions: [ensure] }) } },
    { name: "unreadable spec", change: { functionSpec: "must-not-escape" } },
    { name: "public ensure", change: { functionSpec: JSON.stringify({ url, functions: [{ ...ensure, visibility: { kind: "public" } }] }) } },
    { name: "ensure is a query", change: { functionSpec: JSON.stringify({ url, functions: [{ ...ensure, functionType: "Query" }] }) } },
  ])("stops before SSH when the deployment cannot be verified ($name)", async ({ change }) => {
    const { exit, calls } = await cliRun({ ...upgrade, ...change })
    if (Exit.isSuccess(exit)) throw new Error("Expected refusal after push")
    expect(calls.some(({ args }) => args[0] === "deploy")).toBe(true)
    expect(calls.some(({ args }) => args[0] === "run")).toBe(false)
    expect(String(exit.cause)).not.toContain("must-not-escape")
  })

  test.each([
    { name: "foreign key", change: { sshAnswer: JSON.stringify({ organizationId: "tenant-2", publicKey: "must-not-escape" }) } },
    { name: "missing key", change: { sshAnswer: JSON.stringify({ organizationId, publicKey: "" }) } },
    { name: "invalid response", change: { sshAnswer: "must-not-escape" } },
    { name: "failed action", change: { failSsh: true } },
  ])("stops on a $name without printing credentials or proceeding to connectors", async ({ change }) => {
    const { exit, calls } = await cliRun({ ...upgrade, ...change })
    if (Exit.isSuccess(exit)) throw new Error("Expected SSH provisioning to fail")
    expect(calls.at(-1)?.args).toEqual(["run", "ssh:ensure", "{}"])
    expect(String(exit.cause)).toContain("Could not provision the organization's SSH key")
    expect(String(exit.cause)).not.toMatch(/must-not-escape|synthetic-env|test-only/)
  })

  test.each([
    { name: "JIVE_ORGANIZATION_ID" },
    { name: "JIVE_ORGANIZATION_ID=tenant-2" },
    { name: "CONNECTION_KEY" },
    { name: "WORKER_SIGNING_KEY" },
  ])("rejects $name before writing any connector variables", async ({ name }) => {
    const serverEnvironment = JSON.stringify([workerReport, { name, value: "must-not-escape" }])
    const { calls, exit } = await cliRun({ ...upgrade, serverEnvironment })
    if (Exit.isSuccess(exit)) throw new Error("Expected the connector variables to be refused")
    expect(String(exit.cause)).toContain("invalid or reserved environment variable")
    expect(String(exit.cause)).not.toContain("must-not-escape")
    expect(calls.slice(-2).map(({ args }) => args)).toEqual([
      ["run", "ssh:ensure", "{}"],
      ["run", "connectors:serverEnvironment", "{}"],
    ])
  })

  test("sets the connector's worker report URL through stdin on upgrade", async () => {
    const { calls, exit } = await cliRun({ ...upgrade, serverEnvironment: reportUrl })
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(calls).toContainEqual({ args: ["env", "set", workerReport.name], stdin: workerReport.value })
  })
})

describe("the Convex CLI deploy", () => {
  test("the variable connection transport rejects redirects and keeps backend credential echoes out of diagnostics", async () => {
    const credential = "fixture-npm-variable"
    const echo = credential + " and test-only"
    const log = spyOn(console, "log").mockImplementation(() => {})
    // Assigned, not spied on: once any convex-test handler has run in this process, `fetch` is its accessor, which `spyOn` can't wrap.
    const realFetch = globalThis.fetch
    const fetcher = mock(realFetch)
    globalThis.fetch = Object.assign(fetcher, { preconnect: realFetch.preconnect })
    const connect = [{ mount: "packageRegistryNpm", reach: ["*"], value: Redacted.make(credential) }]
    try {
      const cases = [
        { response: { status: "success", value: { status: "connected", connection: "fixture" } }, success: true },
        { response: { status: "success", value: { status: "refused", reason: echo } }, success: false },
        { response: { status: "error", errorMessage: echo, errorData: echo }, success: false },
        { response: null, success: false },
      ]
      for (const { response, success } of cases) {
        fetcher.mockImplementationOnce(Object.assign(async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          if (response === null && init?.redirect === "error") throw new Error(echo)
          return Response.json({ ...response, logLines: ["[LOG] " + echo] })
        }, { preconnect: fetch.preconnect }))
        const { calls, exit } = await cliRun({ names: "CONNECTION_KEY", serverEnvironment: "[]", connect })
        expect(Exit.isSuccess(exit)).toBe(success)
        expect(calls.some(({ args }) => args[1] === "workflows:register")).toBe(success)
        expect(JSON.stringify(calls)).not.toContain(credential)
        if (Exit.isFailure(exit)) {
          expect(String(exit.cause)).toContain("packageRegistryNpm")
          expect(String(exit.cause)).not.toContain(credential)
          expect(String(exit.cause)).not.toContain("test-only")
        }
      }
      expect(fetcher.mock.calls.length).toBe(cases.length)
      for (const [url, init] of fetcher.mock.calls) {
        expect(url).toBe("https://configured.convex.cloud/api/action")
        expect(init?.redirect).toBe("error")
        expect(new Headers(init?.headers).get("authorization")).toBe("Convex test-only")
        expect(JSON.parse(String(init?.body))).toMatchObject({
          path: "connectors:connectFromVariable",
          args: [{ mount: "packageRegistryNpm", reach: ["*"], value: credential }],
        })
      }
      expect(JSON.stringify(log.mock.calls)).not.toContain(credential)
    } finally {
      globalThis.fetch = realFetch
      log.mockRestore()
    }
  })

  test("gives a server with no key its own CONNECTION_KEY through stdin, sets the gate's owner, pushes, sets the connectors' addresses, binds, then registers", async () => {
    const { calls, exit } = await cliRun({ names: "CONVEX_SITE_URL\nOTHER\n", serverEnvironment: reportUrl })
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(calls.map(({ args }) => args)).toEqual([
      ["env", "list", "--names-only"],
      ["env", "set", "CONNECTION_KEY"],
      ["env", "set", "WORKER_SIGNING_KEY"],
      ["env", "set", "ORGANIZATION_GITHUB_OWNER_ID"],
      ["env", "set", "ORGANIZATION_GITHUB_OWNER_LOGIN"],
      ["deploy", "--yes", "--typecheck", "disable"],
      ["run", "connectors:serverEnvironment", "{}"],
      ["env", "set", "WORKER_REPORT_URL"],
      ["function-spec"],
      ["run", "workflows:bindResource", JSON.stringify(bindings[0])],
      ["run", "workflows:register", "{}"],
    ])
    const key = calls[1]!.stdin!
    expect(key).toMatch(/^1:[A-Za-z0-9+/]{43}=$/)
    expect(Buffer.from(key.slice(2), "base64").byteLength).toBe(32)
    const signing = JSON.parse(calls[2]!.stdin!) as Record<string, unknown>
    expect(Object.keys(signing).sort()).toEqual(["crv", "d", "kty", "x", "y"])
    expect(signing).toMatchObject({ kty: "EC", crv: "P-256" })
    expect(calls[3]!.stdin).toBe("1001")
    expect(calls[4]!.stdin).toBe("acme-gh")
    expect(calls[7]!.stdin).toBe("https://configured.convex.site/connectors/compute/digitalocean/worker-report")
    expect(calls.flatMap(({ args }) => args).join(" ")).not.toContain(key)
    expect(calls.flatMap(({ args }) => args).join(" ")).not.toContain(String(signing["d"]))
  })

  test("never replaces a server's CONNECTION_KEY, which seals every connection it holds", async () => {
    const { calls } = await cliRun({ names: "CONNECTION_KEY\nWORKER_SIGNING_KEY\nORGANIZATION_GITHUB_OWNER_ID\n", serverEnvironment: "[]" })
    expect(calls.map(({ args }) => args.join(" "))).not.toContain("env set CONNECTION_KEY")
    expect(calls.map(({ args }) => args.join(" "))).not.toContain("env set WORKER_SIGNING_KEY")
    expect(calls.map(({ args }) => args.join(" "))).toContain("env set ORGANIZATION_GITHUB_OWNER_ID")
  })

  test("a failed spec read allows registration only when Convex confirms the migration plan is absent", async () => {
    const fetch = globalThis.fetch
    const absent = "[Request ID: fixture] Server Error\nCould not find function for 'connectors:connectionMovePlan'."
    try {
      for (const { answer, canRegister } of [
        { answer: { status: "error", errorMessage: absent }, canRegister: true },
        { answer: { status: "success", value: [] }, canRegister: false },
        { answer: { status: "error", errorMessage: "Permission denied" }, canRegister: false },
      ]) {
        globalThis.fetch = Object.assign(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          expect(url).toBe("https://configured.convex.cloud/api/function")
          expect(JSON.parse(String(init?.body)).path).toBe("connectors:connectionMovePlan")
          return Response.json(answer)
        }, { preconnect: fetch.preconnect })
        const { calls, exit } = await cliRun({ names: "CONNECTION_KEY\nWORKER_SIGNING_KEY", serverEnvironment: "[]", functionSpec: "" })
        expect(Exit.isSuccess(exit)).toBe(canRegister)
        expect(calls.some(({ args }) => args[1] === "workflows:register")).toBe(canRegister)
      }
    } finally {
      globalThis.fetch = fetch
    }
  })

  test("registers workflows and reads a migration plan only when all its internal Convex exports exist", async () => {
    // Convex 1.51.0 reports identifiers with .js and omits them for HTTP actions.
    const functions = [
      { identifier: "connectors.js:connectionMovePlan", functionType: "Query", visibility: { kind: "internal" } },
      { identifier: "connectors.js:recordConnectionMove", functionType: "Mutation", visibility: { kind: "internal" } },
      { identifier: "connectors.js:importMovedConnection", functionType: "Action", visibility: { kind: "internal" } },
      { identifier: "connectors.js:allowMovedConnection", functionType: "Mutation", visibility: { kind: "internal" } },
      { identifier: "workflows.js:moveBindings", functionType: "Mutation", visibility: { kind: "internal" } },
    ]
    const realFetch = globalThis.fetch
    const requestPaths: Array<string> = []
    let plan: ReadonlyArray<unknown> = []
    globalThis.fetch = Object.assign(async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      requestPaths.push(JSON.parse(String(init?.body)).path)
      return Response.json({ status: "success", value: plan, logLines: [] })
    }, { preconnect: realFetch.preconnect })
    try {
      const cases = [
        ...functions.map((missing) => ({ deployed: functions.filter((fn) => fn !== missing), supported: false })),
        { deployed: functions, supported: true },
      ]
      for (const { deployed, supported } of cases) {
        requestPaths.length = 0
        const functionSpec = JSON.stringify({
          url: "https://configured.convex.cloud",
          functions: [...deployed, { functionType: "HttpAction", method: "GET", path: "/" }],
        })
        const { calls, exit } = await cliRun({ names: "CONNECTION_KEY\nWORKER_SIGNING_KEY", serverEnvironment: "[]", functionSpec })
        expect(Exit.isSuccess(exit)).toBe(true)
        expect(requestPaths).toEqual(supported ? ["connectors:connectionMovePlan"] : [])
        expect(calls.at(-1)?.args).toEqual(["run", "workflows:register", "{}"])
      }
      plan = [{ from: { mount: "old", system: "github", offered: [] }, to: { mount: "new", system: "github" }, covers: [], done: [] }]
      requestPaths.length = 0
      const full = await cliRun({
        names: "CONNECTION_KEY\nWORKER_SIGNING_KEY",
        serverEnvironment: "[]",
        functionSpec: JSON.stringify({ functions }),
        componentData: '{"sealed":"fixture-ciphertext"}\n'.repeat(1_000),
      })
      expect(Exit.isFailure(full.exit)).toBe(true)
      if (Exit.isFailure(full.exit)) {
        expect(String(full.exit.cause)).toContain("reaches the migration read limit of 1000 rows")
        expect(String(full.exit.cause)).not.toContain("fixture-ciphertext")
      }
      expect(requestPaths).toEqual(["connectors:connectionMovePlan"])
      expect(full.calls.at(-1)?.args).toEqual(["data", "connections", "--component", "old", "--format", "jsonl", "--limit", "1000"])
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test.each([
    { operation: "list" as const, diagnostic: "Could not list Convex environment variable names" },
    { operation: "set" as const, diagnostic: "Could not set Convex environment variable CONNECTION_KEY" },
  ])("failed env $operation only reports an operation diagnostic", async ({ operation, diagnostic }) => {
    const { calls, exit } = await cliRun({ names: "", serverEnvironment: "[]", failEnv: operation })
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isSuccess(exit)) throw new Error("Expected the env command to fail")
    const failure = String(exit.cause)
    expect(failure).toContain(diagnostic)
    expect(failure).not.toContain("synthetic-env-stdout")
    expect(failure).not.toContain("synthetic-env-stderr")
    expect(calls.some(({ args }) => args[0] === "deploy")).toBe(false)
    if (operation === "set") {
      const key = calls.at(-1)?.stdin
      expect(key).toMatch(/^1:/)
      expect(JSON.stringify(calls.at(-1)?.args)).not.toContain(key!)
      expect(failure).not.toContain(key!)
    }
  })

  test("each new server gets a key of its own", async () => {
    const first = (await cliRun({ names: "", serverEnvironment: "[]" })).calls[1]!.stdin
    const second = (await cliRun({ names: "", serverEnvironment: "[]" })).calls[1]!.stdin
    expect(first).not.toBe(second)
  })

  test("refuses an owner id that is not GitHub's number before touching the server", async () => {
    const { calls, exit } = await cliRun({ names: "", serverEnvironment: "[]", githubOwnerId: "jive-sh" })
    expect(Exit.isFailure(exit)).toBe(true)
    expect(calls).toEqual([])
  })
})

describe("organization manifest", () => {
  test("the template's manifest names its Jive organization", async () => {
    const manifest = await Effect.runPromise(decodeOrganizationManifest(await Bun.file(new URL("../src/template/package.json", import.meta.url)).text()))
    expect(manifest.jive.organization).toEqual({ name: "example-jive-organization", repositories: [] })
  })

  test("a legacy package keeps its bindings without declaring any repositories", async () => {
    const organization = {
      name: "acme", resources: [{ workflow: "build", resource: "source", connection: "host:one", instance: "acme/app" }],
      connect: [{ mount: "packages", variable: "NPM_TOKEN", reach: ["acme"] }],
    }
    const manifest = await Effect.runPromise(decodeOrganizationManifest(JSON.stringify({ jive: { organization } })))
    expect(manifest.jive.organization).toEqual(organization)
  })

  test("a manifest with no organization name is refused", async () => {
    const exit = await Effect.runPromiseExit(decodeOrganizationManifest(JSON.stringify({ jive: { organization: { convexDeployment: { kind: "cloud", name: "acme" } } } })))
    expect(Exit.isFailure(exit)).toBe(true)
  })
})

test("deploy migrates before grants, binds without creating the proof share and activates only after registration", async () => {
  const entry = {
    provider: "compute", name: "inputs", type: "filesystem", connection: "computeDigitalOcean:owned",
    instance: "jive-compute-test/inputs",
  } as const
  const prepare = { identifier: "computeLauncher.js:prepare", functionType: "Mutation", visibility: { kind: "internal" } }
  const functions = [prepare, ...Object.entries({
    wake: "Mutation", launch: "Action", worker: "Action", claim: "Mutation", settle: "Mutation", launched: "Query",
  }).map(([name, functionType]) => ({ ...prepare, identifier: `computeLauncher.js:${name}`, functionType }))]
  const input = {
    names: "CONNECTION_KEY\nWORKER_SIGNING_KEY", serverEnvironment: "[]", source: { name: "acme-gh/app", id: "42" },
    functionSpec: JSON.stringify({ functions }), namedResources: [entry],
  }
  const result = await cliRun(input)
  expect(Exit.isSuccess(result.exit)).toBe(true)
  const order = result.calls.filter(({ args }) => args[0] === "run").map(({ args }) => args[1])
  expect(order).toEqual(["connectors:serverEnvironment", "computeLauncher:prepare", "workflows:bindResource", "workflows:register", "computeLauncher:prepare"])
  expect(result.calls.at(-1)?.args[2]).toBe(JSON.stringify({ organization: "acme", activate: true }))
  const declared = [{ ...entry, connection: "otherCompute:owned", create: { sizeGib: 100, region: "nyc3" } }]
  const explicit = await cliRun({ ...input, namedResources: declared })
  expect(Exit.isSuccess(explicit.exit)).toBe(true)
  expect(explicit.calls.filter(({ args }) => args[0] === "run").map(({ args }) => args[1])).toEqual([
    "connectors:serverEnvironment", "computeLauncher:prepare", "workflows:provisionResource", "workflows:bindResource", "workflows:register", "computeLauncher:prepare",
  ])
  for (const failure of [{ failPreparation: true }, { functionSpec: JSON.stringify({ functions: [] }) },
    { functionSpec: JSON.stringify({ functions: functions.filter((fn) => fn.identifier !== "computeLauncher.js:wake") }) },
    { functionSpec: JSON.stringify({ functions: functions.map((fn) =>
      fn.identifier === "computeLauncher.js:wake" ? { ...fn, visibility: { kind: "public" } } : fn) }) },
    { functionSpec: JSON.stringify({ functions: [{ ...prepare, visibility: { kind: "public" } }] }) }]) {
    const failed = await cliRun({ ...input, ...failure, namedResources: declared })
    expect(Exit.isFailure(failed.exit)).toBe(true)
    expect(failed.calls.some(({ args }) => args[0] === "run" && String(args[1]).startsWith("workflows:"))).toBe(false)
  }
})
