import { describe, expect, test } from "bun:test"
import { Effect, Exit, Layer, pipe, Redacted } from "effect"
import { ConvexDeployer, type DeploymentTarget, type IConvexDeployer } from "../src/deploy/convex-deployer"
import { DeploymentProvisioner, type IDeploymentProvisioner, ProvisionFailed } from "../src/deploy/deployment-provisioner"
import { deploy, deployPlan } from "../src/deploy/hooks"
import { decodeOrganizationManifest } from "../src/deploy/manifest"
import { type IOrganizationDirectory, NoConvexServer, OrganizationDirectory } from "../src/deploy/organization-directory"

/**
 * A fake `@jive-sh/server` holding two organizations, one on a managed server and one on a self-hosted one, and a
 * fake Convex CLI that records what it was asked to push to. Neither touches a real system.
 */
const fakeJive = () => {
  const servers = new Map<string, DeploymentTarget>([
    ["acme", { hosting: "managed", url: "https://happy-otter-123.convex.cloud", deployKey: Redacted.make("prod:happy-otter-123|fake-key") }],
    ["globex", { hosting: "selfHosted", url: "https://convex.globex.example", adminKey: Redacted.make("globex|fake-admin-key") }],
  ])
  const provisioned: Array<string> = []
  const deployed: Array<DeploymentTarget> = []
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
  }
  const deployer: IConvexDeployer = {
    *deploy(target: DeploymentTarget) {
      deployed.push(target)
    },
  }
  const layer = Layer.mergeAll(
    Layer.succeed(DeploymentProvisioner, provisioner),
    Layer.succeed(ConvexDeployer, deployer),
    Layer.succeed(OrganizationDirectory, directory),
  )
  return { provisioned, deployed, layer }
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
  })

  test("the deploy pushes to a self-hosted server with the admin key Jive handed over", async () => {
    const jive = fakeJive()
    await Effect.runPromise(pipe(Effect.gen(() => deploy("globex")), Effect.provide(jive.layer)))
    expect(jive.deployed.map((target) => ({ hosting: target.hosting, url: target.url, key: keyOf(target) }))).toEqual([
      { hosting: "selfHosted", url: "https://convex.globex.example", key: "globex|fake-admin-key" },
    ])
  })

  test("an organization with no server fails the plan and the deploy, pushing nothing", async () => {
    const jive = fakeJive()
    expect(Exit.isFailure(await Effect.runPromiseExit(pipe(Effect.gen(() => deployPlan("initech")), Effect.provide(jive.layer))))).toBe(true)
    expect(Exit.isFailure(await Effect.runPromiseExit(pipe(Effect.gen(() => deploy("initech")), Effect.provide(jive.layer))))).toBe(true)
    expect(jive.deployed).toEqual([])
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
