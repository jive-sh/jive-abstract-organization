import { describe, expect, mock, spyOn, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Cause, Effect, Exit, Layer, pipe, Redacted, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ConvexCliDeployer, ConvexDeployer, type DeploySetup, type DeploymentTarget, type IConvexDeployer } from "../src/deploy/convex-deployer"
import { DeploymentProvisioner, type IDeploymentProvisioner, ProvisionFailed } from "../src/deploy/deployment-provisioner"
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
  readonly functionSpec?: string
  readonly componentData?: string
  readonly source?: DeploySetup["source"]
  readonly namedResources?: DeploySetup["namedResources"]
  readonly failPreparation?: boolean
  /** A `convex run` target that exits non-zero, as a refused or failing server function does: every call, or only its `call`th (from 1). */
  readonly failRun?: { readonly name: string; readonly call?: number }
  readonly bindings?: DeploySetup["bindings"]
}) => {
  const calls: Array<{ readonly args: ReadonlyArray<unknown>; readonly stdin: string | null }> = []
  let failRunCalls = 0
  const failsThisRun = (args: ReadonlyArray<unknown>) => {
    if (input.failRun === undefined || args[0] !== "run" || args[1] !== input.failRun.name) return false
    failRunCalls += 1
    return input.failRun.call === undefined || input.failRun.call === failRunCalls
  }
  const exit = await Effect.runPromiseExit(pipe(Effect.gen(function* () {
    const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const spawner = ChildProcessSpawner.make((command) => Effect.gen(function* () {
      if (command._tag !== "StandardCommand") throw new Error("expected one Convex command")
      const given = command.options.stdin
      const stdin = typeof given === "object" && given !== null && "pipe" in given ? yield* pipe(given as Stream.Stream<Uint8Array>, Stream.decodeText(), Stream.mkString) : null
      calls.push({ args: command.args, stdin })
      if ((input.failPreparation && command.args[1] === "computeLauncher:prepare") || (command.args[0] === "env" && command.args[1] === input.failEnv) ||
          failsThisRun(command.args)) {
        return yield* realSpawner.spawn(ChildProcess.make(process.execPath, ["-e",
          `console.log("synthetic-env-stdout"); console.error("synthetic-env-stderr", ${JSON.stringify(stdin)}); process.exitCode = 1`,
        ]))
      }
      let answer = ""
      if (command.args[0] === "env" && command.args[1] === "list") answer = input.names
      if (command.args[1] === "connectors:serverEnvironment") answer = input.serverEnvironment
      if (command.args[0] === "function-spec") answer = input.functionSpec ?? JSON.stringify({ functions: [] })
      if (command.args[0] === "data") answer = input.componentData ?? ""
      return yield* realSpawner.spawn(ChildProcess.make(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(answer)})`]))
    }))
    const deployer = new ConvexCliDeployer({ spawner, convex: "convex", cwd: process.cwd(), base: { PATH: "", HOME: "" } })
    yield* Effect.gen(() => deployer.deploy({ hosting: "managed", url: "https://configured.convex.cloud", deployKey: Redacted.make("test-only") }, { organization: "acme", githubOwner: { id: input.githubOwnerId ?? "1001", login: "acme-gh" }, bindings: input.bindings ?? bindings, connect: input.connect, source: input.source, namedResources: input.namedResources }))
  }), Effect.provide(BunServices.layer)))
  return { calls, exit }
}

const reportUrl = JSON.stringify([{ name: "WORKER_REPORT_URL", value: "https://configured.convex.site/connectors/compute/digitalocean/worker-report" }])

describe("the Convex CLI deploy", () => {
  test("the variable connection transport rejects redirects and keeps backend credential echoes out of diagnostics", async () => {
    const credential = "fixture-npm-variable"
    const echo = credential + " and test-only"
    const log = spyOn(console, "log").mockImplementation(() => {})
    // Assigned, not spied on: once any convex-test handler has run in this process, `fetch` is its accessor, which `spyOn` can't wrap.
    const realFetch = globalThis.fetch
    const fetcher = mock((...args: Parameters<typeof fetch>) => realFetch(...args))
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

  test("runs keys:initialize then connectors:configurePasskeySigners after push only when exported as internal Actions", async () => {
    const internalInit = { identifier: "keys.js:initialize", functionType: "Action", visibility: { kind: "internal" } }
    const internalConfigure = {
      identifier: "connectors.js:configurePasskeySigners",
      functionType: "Action",
      visibility: { kind: "internal" },
    }
    const withBoth = await cliRun({
      names: "CONNECTION_KEY\nWORKER_SIGNING_KEY",
      serverEnvironment: "[]",
      functionSpec: JSON.stringify({ functions: [internalConfigure, internalInit] }),
    })
    expect(Exit.isSuccess(withBoth.exit)).toBe(true)
    expect(withBoth.calls.filter(({ args }) => args[0] === "run").map(({ args }) => args[1])).toEqual([
      "connectors:serverEnvironment",
      "keys:initialize",
      "connectors:configurePasskeySigners",
      "workflows:bindResource",
      "workflows:register",
    ])

    const withInitOnly = await cliRun({
      names: "CONNECTION_KEY\nWORKER_SIGNING_KEY",
      serverEnvironment: "[]",
      functionSpec: JSON.stringify({ functions: [internalInit] }),
    })
    expect(Exit.isSuccess(withInitOnly.exit)).toBe(true)
    expect(withInitOnly.calls.filter(({ args }) => args[0] === "run").map(({ args }) => args[1])).toEqual([
      "connectors:serverEnvironment",
      "keys:initialize",
      "workflows:bindResource",
      "workflows:register",
    ])

    const publicExports = await cliRun({
      names: "CONNECTION_KEY\nWORKER_SIGNING_KEY",
      serverEnvironment: "[]",
      functionSpec: JSON.stringify({
        functions: [
          { ...internalInit, visibility: { kind: "public" } },
          { ...internalConfigure, visibility: { kind: "public" } },
        ],
      }),
    })
    expect(Exit.isSuccess(publicExports.exit)).toBe(true)
    expect(publicExports.calls.some(({ args }) => args[1] === "keys:initialize")).toBe(false)
    expect(publicExports.calls.some(({ args }) => args[1] === "connectors:configurePasskeySigners")).toBe(false)
  })
})

describe("organization manifest", () => {
  test("the template's manifest names its Jive organization", async () => {
    const manifest = await Effect.runPromise(decodeOrganizationManifest(await Bun.file(new URL("../src/template/package.json", import.meta.url)).text()))
    expect(manifest.jive.organization).toEqual({ name: "example-jive-organization" })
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

test("a failed deploy switches compute starts back on unless it failed while applying two or more bindings, and still fails", async () => {
  const prepare = { identifier: "computeLauncher.js:prepare", functionType: "Mutation", visibility: { kind: "internal" } }
  const functions = [prepare, ...Object.entries({
    wake: "Mutation", launch: "Action", worker: "Action", claim: "Mutation", settle: "Mutation", launched: "Query",
  }).map(([name, functionType]) => ({ ...prepare, identifier: `computeLauncher.js:${name}`, functionType }))]
  const declared = [{
    provider: "compute", name: "inputs", type: "filesystem", connection: "computeDigitalOcean:owned",
    instance: "jive-compute-test/inputs", create: { sizeGib: 100, region: "nyc3" },
  } as const]
  const input = {
    names: "CONNECTION_KEY\nWORKER_SIGNING_KEY", serverEnvironment: "[]", source: { name: "acme-gh/app", id: "42" },
    functionSpec: JSON.stringify({ functions }), namedResources: declared,
  }
  const activation = JSON.stringify({ organization: "acme", activate: true })
  const runs = (calls: ReadonlyArray<{ readonly args: ReadonlyArray<unknown> }>) => calls.filter(({ args }) => args[0] === "run")
  const activated = (calls: ReadonlyArray<{ readonly args: ReadonlyArray<unknown> }>) => runs(calls).some(({ args }) => args[2] === activation)
  const two = [
    { workflow: "review", resource: "source", connection: "gitHostGithub:second", instance: "acme/repo" },
    { workflow: "review", resource: "target", connection: "gitHostGithub:second", instance: "acme/site" },
  ]
  const one = [two[0]!]
  const reopening = [
    { name: "provisioning fails before any binding", bindings: two, failRun: { name: "workflows:provisionResource" } },
    { name: "the only binding fails", bindings: one, failRun: { name: "workflows:bindResource" } },
    { name: "registration fails after every binding returned", bindings: two, failRun: { name: "workflows:register" } },
  ]
  for (const failure of reopening) {
    const failed = await cliRun({ ...input, bindings: failure.bindings, failRun: failure.failRun })
    expect(Exit.isFailure(failed.exit)).toBe(true)
    const names = runs(failed.calls).map(({ args }) => args[1])
    expect(names.slice(names.indexOf(failure.failRun.name))).toEqual([failure.failRun.name, "computeLauncher:prepare"])
    expect(runs(failed.calls).at(-1)?.args[2]).toBe(activation)
  }
  // A failed bind may still have committed, so with two or more bindings any failure among them may leave a mix.
  for (const call of [1, 2]) {
    const failed = await cliRun({ ...input, bindings: two, failRun: { name: "workflows:bindResource", call } })
    expect(Exit.isFailure(failed.exit)).toBe(true)
    expect(activated(failed.calls)).toBe(false)
    expect(runs(failed.calls).at(-1)?.args[1]).toBe("workflows:bindResource")
    if (Exit.isFailure(failed.exit)) {
      expect(String(Cause.squash(failed.exit.cause))).toContain("Compute launches stay off because this deploy failed while applying its resource bindings")
    }
  }
  // A hold that never committed is not lifted: nothing switches starts on after a failed migration.
  const holdFailed = await cliRun({ ...input, failPreparation: true })
  expect(Exit.isFailure(holdFailed.exit)).toBe(true)
  expect(runs(holdFailed.calls).filter(({ args }) => args[1] === "computeLauncher:prepare").map(({ args }) => args[2])).toEqual([
    JSON.stringify({ organization: "acme", provision: [{ connection: "computeDigitalOcean:owned", instance: "jive-compute-test/inputs" }] }),
  ])
})
