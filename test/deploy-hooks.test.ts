import { describe, expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Effect, Exit, Layer, pipe, Redacted } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { ResourceConnection } from "../app/workflows/resources"
import { ConvexCliDeployer, ConvexDeployer, DeployFailed, type DeploymentTarget, type IConvexDeployer, type ReadConnections } from "../src/deploy/convex-deployer"
import { DeploymentProvisioner, type IDeploymentProvisioner, ProvisionFailed } from "../src/deploy/deployment-provisioner"
import { deploy, deployPlan } from "../src/deploy/hooks"
import { decodeOrganizationManifest } from "../src/deploy/manifest"
import { type IOrganizationDirectory, NoConvexServer, OrganizationDirectory } from "../src/deploy/organization-directory"

/**
 * A fake `@jive-sh/server` holding two organizations, one on a managed server and one on a self-hosted one, and a
 * fake Convex CLI that records what it was asked to push to. Neither touches a real system.
 */
const acmeConnections: ResourceConnection[] = [
  { connection: "gitHostGithub:original", system: "github", types: [{ provider: "git-host", type: "repository" }] },
  { connection: "gitHostGithub:second", system: "github", types: [{ provider: "git-host", type: "repository" }] },
]

const fakeJive = (catalogUrl?: string | null) => {
  const servers = new Map<string, DeploymentTarget>([
    ["acme", { hosting: "managed", url: "https://happy-otter-123.convex.cloud", deployKey: Redacted.make("prod:happy-otter-123|fake-key") }],
    ["globex", { hosting: "selfHosted", url: "https://convex.globex.example", adminKey: Redacted.make("globex|fake-admin-key") }],
  ])
  const provisioned: Array<string> = []
  const deployed: Array<DeploymentTarget> = []
  const synchronized: Array<ReadonlyArray<ResourceConnection> | undefined> = []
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
      return server.url
    },
    *workflowConnections(organization: string) {
      const server = servers.get(organization)
      if (catalogUrl === null || server === undefined) {
        return yield* Effect.fail(new NoConvexServer({ organization, cause: "catalog refused" }))
      }
      return { url: catalogUrl ?? server.url, connections: organization === "acme" ? acmeConnections : [] }
    },
  }
  const deployer: IConvexDeployer = {
    *deploy(target: DeploymentTarget, connections?: ReadConnections) {
      deployed.push(target)
      synchronized.push(connections === undefined ? undefined : yield* pipe(
        connections, Effect.mapError((cause) => new DeployFailed({ url: target.url, cause })),
      ))
    },
  }
  const layer = Layer.mergeAll(
    Layer.succeed(DeploymentProvisioner, provisioner),
    Layer.succeed(ConvexDeployer, deployer),
    Layer.succeed(OrganizationDirectory, directory),
  )
  return { provisioned, deployed, synchronized, layer }
}

const keyOf = (target: DeploymentTarget) => (target.hosting === "managed" ? Redacted.value(target.deployKey) : Redacted.value(target.adminKey))

describe("organization deploy (against a fake Jive server)", () => {
  test("the plan deploys to the organization's server address, provisioning nothing", async () => {
    const jive = fakeJive()
    expect(await Effect.runPromise(pipe(Effect.gen(() => deployPlan("acme")), Effect.provide(jive.layer)))).toEqual({ deploy: true, url: "https://happy-otter-123.convex.cloud" })
    expect(jive.provisioned).toEqual([])
  })

  test("the deploy pushes to a managed server with the deploy key Jive handed over", async () => {
    const jive = fakeJive()
    await Effect.runPromise(pipe(Effect.gen(() => deploy("acme")), Effect.provide(jive.layer)))
    expect(jive.deployed.map((target) => ({ hosting: target.hosting, url: target.url, key: keyOf(target) }))).toEqual([
      { hosting: "managed", url: "https://happy-otter-123.convex.cloud", key: "prod:happy-otter-123|fake-key" },
    ])
    expect(jive.synchronized).toEqual([acmeConnections])
  })

  test("the deploy pushes to a self-hosted server with the admin key Jive handed over", async () => {
    const jive = fakeJive()
    await Effect.runPromise(pipe(Effect.gen(() => deploy("globex")), Effect.provide(jive.layer)))
    expect(jive.deployed.map((target) => ({ hosting: target.hosting, url: target.url, key: keyOf(target) }))).toEqual([
      { hosting: "selfHosted", url: "https://convex.globex.example", key: "globex|fake-admin-key" },
    ])
    expect(jive.synchronized).toEqual([[]])
  })

  test("a refused catalog or one for a different target stops the deployment", async () => {
    for (const catalogUrl of [null, "https://different.convex.cloud"]) {
      const jive = fakeJive(catalogUrl)
      expect(Exit.isFailure(await Effect.runPromiseExit(pipe(Effect.gen(() => deploy("acme")), Effect.provide(jive.layer))))).toBe(true)
      expect(jive.deployed).toEqual([])
      if (catalogUrl === null) expect(jive.provisioned).toEqual([])
    }
  })

  test("an organization with no server fails the plan and the deploy, pushing nothing", async () => {
    const jive = fakeJive()
    expect(Exit.isFailure(await Effect.runPromiseExit(pipe(Effect.gen(() => deployPlan("initech")), Effect.provide(jive.layer))))).toBe(true)
    expect(Exit.isFailure(await Effect.runPromiseExit(pipe(Effect.gen(() => deploy("initech")), Effect.provide(jive.layer))))).toBe(true)
    expect(jive.deployed).toEqual([])
  })

  test("a binding to a connection from outside the deploy catalog fails before provisioning", async () => {
    const jive = fakeJive()
    const exit = await Effect.runPromiseExit(pipe(Effect.gen(() => deploy("acme", [
      { workflow: "review", resource: "source", connection: "foreign", instance: "other/repo" },
    ])), Effect.provide(jive.layer)))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(jive.provisioned).toEqual([])
    expect(jive.deployed).toEqual([])
  })
})

test("the Convex CLI installs the catalog and bindings together after deploy and before registering workflows", async () => {
  const calls: ReadonlyArray<unknown>[] = []
  const bindings = [{ workflow: "review", resource: "source", connection: "gitHostGithub:second", instance: "acme/repo" }]
  await Effect.runPromise(pipe(Effect.gen(function* () {
    const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const spawner = ChildProcessSpawner.make((command) => {
      if (command._tag !== "StandardCommand") throw new Error("expected one Convex command")
      calls.push(command.args)
      const script = command.args[1] === "workflows:connectionCatalogRevision" ? "console.log(4)" : ""
      return realSpawner.spawn(ChildProcess.make(process.execPath, ["-e", script]))
    })
    const deployer = new ConvexCliDeployer({ spawner, convex: "convex", cwd: process.cwd(), base: { PATH: "", HOME: "" } })
    yield* Effect.gen(() => deployer.deploy({
      hosting: "managed", url: "https://configured.convex.cloud", deployKey: Redacted.make("test-only"),
    }, Effect.sync(() => {
      calls.push(["read connections"])
      return acmeConnections
    }), bindings))
  }), Effect.provide(BunServices.layer)))
  expect(calls).toEqual([
    ["deploy", "--yes", "--typecheck", "disable"],
    ["run", "workflows:connectionCatalogRevision", "{}"],
    ["read connections"],
    ["run", "workflows:setConnections", JSON.stringify({ connections: acmeConnections, expectedRevision: 4, bindings })],
    ["run", "workflows:register", "{}"],
  ])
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
