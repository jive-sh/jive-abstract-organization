import { describe, expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Cause, Effect, Exit, Layer, Logger, pipe, Redacted, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ConvexCliDeployer, type DeploySetup } from "../src/deploy/convex-deployer"
import { decodeOrganizationManifest, resolveDeploySetupPlan } from "../src/deploy/manifest"
import { isComputeNamedResource, isOrgNamedResource, resolveBindings } from "../src/deploy/named-resources"

const ORGANIZATION = "jive-sh"

const decodeManifest = (organization: Record<string, unknown>) =>
  decodeOrganizationManifest(JSON.stringify({ jive: { organization: { name: ORGANIZATION, ...organization } } }))

describe("generic organization manifest resource wiring and static validation", () => {
  test("decodes generic multi-provider named resources with explicit or default connectors, named or inline setup targets, and args", async () => {
    const manifest = await Effect.runPromise(
      decodeManifest({
        namedResources: [
          {
            name: "jive-repo",
            provider: "git-host",
            resourceType: "repository",
            id: "jive-sh/jive",
            connector: "github.default",
          },
          {
            name: "jive-pkg",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/jive",
            setup: {
              resources: {
                repository: "jive-repo",
              },
              args: {
                access: "public",
                workflowFile: "pipeline.yml",
                environment: "latest",
              },
            },
          },
          {
            name: "alerts",
            provider: "observability",
            resourceType: "monitor",
            id: "prod/api",
            connector: "maple.primary",
            setup: {
              resources: {
                source: {
                  provider: "git-host",
                  resourceType: "repository",
                  id: "jive-sh/api",
                  connector: "github.default",
                },
              },
            },
          },
        ],
      }),
    )

    const entries = manifest.jive.organization.namedResources ?? []
    expect(entries).toHaveLength(3)
    expect(entries.every(isOrgNamedResource)).toBe(true)

    const plan = resolveDeploySetupPlan(manifest.jive.organization)
    expect(plan).toEqual([
      {
        name: "jive-pkg",
        provider: "package-registry",
        resourceType: "package",
        id: "@jive-sh/jive",
        dependsOn: [],
        setup: {
          resources: {
            repository: {
              provider: "git-host",
              resourceType: "repository",
              id: "jive-sh/jive",
              connector: "github.default",
            },
          },
          args: {
            access: "public",
            workflowFile: "pipeline.yml",
            environment: "latest",
          },
        },
      },
      {
        name: "alerts",
        provider: "observability",
        resourceType: "monitor",
        id: "prod/api",
        connector: "maple.primary",
        dependsOn: [],
        setup: {
          resources: {
            source: {
              provider: "git-host",
              resourceType: "repository",
              id: "jive-sh/api",
              connector: "github.default",
            },
          },
          args: {},
        },
      },
    ])
  })

  test("preserves full backwards compatibility with legacy compute namedResources and workflow bindings alongside generic resources", async () => {
    const legacyCompute = {
      provider: "compute",
      name: "computeCheckWorkers",
      type: "worker",
      connection: "computeDigitalOcean:jd77bzafvry012w90k8majqqed8ke9j3",
      instance: "jive-compute-test",
    }
    const genericRepo = {
      name: "docs-repo",
      provider: "git-host",
      resourceType: "repository",
      id: "jive-sh/docs",
    }
    const manifest = await Effect.runPromise(
      decodeManifest({
        namedResources: [legacyCompute, genericRepo],
        resources: [
          {
            workflow: "computeCheck",
            resource: "machines",
            provider: "compute",
            name: "computeCheckWorkers",
            type: "worker",
          },
        ],
      }),
    )

    const entries = manifest.jive.organization.namedResources ?? []
    expect(entries.filter(isComputeNamedResource)).toHaveLength(1)
    expect(entries.filter(isOrgNamedResource)).toHaveLength(1)
    expect(resolveBindings(manifest.jive.organization)).toEqual([
      {
        workflow: "computeCheck",
        resource: "machines",
        provider: "compute",
        type: "worker",
        connection: legacyCompute.connection,
        instance: legacyCompute.instance,
      },
    ])
    expect(resolveDeploySetupPlan(manifest.jive.organization)).toEqual([])
  })

  test("topologically orders dependent setup resources before dependents and handles diamond DAGs", async () => {
    const manifest = await Effect.runPromise(
      decodeManifest({
        namedResources: [
          {
            name: "top",
            provider: "static-site-host",
            resourceType: "site",
            id: "jive.sh",
            setup: { resources: { left: "left", right: "right" } },
          },
          {
            name: "left",
            provider: "object-store",
            resourceType: "bucket",
            id: "assets-left",
            setup: { resources: { base: "base" } },
          },
          {
            name: "right",
            provider: "object-store",
            resourceType: "bucket",
            id: "assets-right",
            setup: { resources: { base: "base" } },
          },
          {
            name: "base",
            provider: "git-host",
            resourceType: "repository",
            id: "jive-sh/site",
            setup: {},
          },
        ],
      }),
    )

    const plan = resolveDeploySetupPlan(manifest.jive.organization)
    expect(plan.map((item) => item.name)).toEqual(["base", "left", "right", "top"])
    expect(plan.map((item) => ({ name: item.name, dependsOn: item.dependsOn }))).toEqual([
      { name: "base", dependsOn: [] },
      { name: "left", dependsOn: ["base"] },
      { name: "right", dependsOn: ["base"] },
      { name: "top", dependsOn: ["left", "right"] },
    ])
  })

  test("refuses duplicate resource keys, invalid connector syntax, unknown references, cycles, reserved args, and excess fields", async () => {
    const validRepo = {
      name: "repo",
      provider: "git-host",
      resourceType: "repository",
      id: "jive-sh/jive",
    }

    const invalidCases: ReadonlyArray<{ readonly label: string; readonly namedResources: ReadonlyArray<unknown> }> = [
      {
        label: "duplicate generic resource key",
        namedResources: [validRepo, { ...validRepo, id: "jive-sh/other" }],
      },
      {
        label: "duplicate key colliding with legacy compute resource",
        namedResources: [
          {
            provider: "compute",
            name: "shared",
            type: "worker",
            connection: "computeDigitalOcean:owned",
            instance: "jive-compute-test",
          },
          { ...validRepo, name: "shared" },
        ],
      },
      {
        label: "connector missing dot",
        namedResources: [{ ...validRepo, connector: "github" }],
      },
      {
        label: "connector using legacy colon syntax",
        namedResources: [{ ...validRepo, connector: "github:default" }],
      },
      {
        label: "connector with uppercase slug",
        namedResources: [{ ...validRepo, connector: "GitHub.default" }],
      },
      {
        label: "connector with multiple dots",
        namedResources: [{ ...validRepo, connector: "github.team.default" }],
      },
      {
        label: "unknown named resource reference in setup.resources",
        namedResources: [
          {
            name: "pkg",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/jive",
            setup: { resources: { repository: "missing-repo" } },
          },
        ],
      },
      {
        label: "self-referencing dependency cycle",
        namedResources: [
          {
            name: "a",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/a",
            setup: { resources: { dep: "a" } },
          },
        ],
      },
      {
        label: "2-node dependency cycle",
        namedResources: [
          {
            name: "a",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/a",
            setup: { resources: { dep: "b" } },
          },
          {
            name: "b",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/b",
            setup: { resources: { dep: "a" } },
          },
        ],
      },
      {
        label: "3-node dependency cycle",
        namedResources: [
          { name: "a", provider: "custom", resourceType: "item", id: "1", setup: { resources: { next: "b" } } },
          { name: "b", provider: "custom", resourceType: "item", id: "2", setup: { resources: { next: "c" } } },
          { name: "c", provider: "custom", resourceType: "item", id: "3", setup: { resources: { next: "a" } } },
        ],
      },
      {
        label: "reserved argument key in setup.args",
        namedResources: [
          {
            name: "a",
            provider: "custom",
            resourceType: "item",
            id: "1",
            setup: { args: { connection: "hijack" } },
          },
        ],
      },
      {
        label: "colliding key across setup.resources and setup.args",
        namedResources: [
          validRepo,
          {
            name: "pkg",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/jive",
            setup: {
              resources: { repository: "repo" },
              args: { repository: "override" },
            },
          },
        ],
      },
      {
        label: "misspelled excess field on generic resource",
        namedResources: [{ ...validRepo, extraField: true }],
      },
      {
        label: "misspelled excess field inside setup",
        namedResources: [{ ...validRepo, setup: { unknownKey: {} } }],
      },
    ]

    for (const { label, namedResources } of invalidCases) {
      const exit = await Effect.runPromiseExit(decodeManifest({ namedResources }))
      expect(Exit.isFailure(exit), `expected failure for: ${label}`).toBe(true)
    }
  })
})

describe("ConvexCliDeployer deploy-time setup integration", () => {
  const runDeployer = async (input: {
    readonly namedResources?: DeploySetup["namedResources"]
    readonly setupResources?: DeploySetup["setupResources"]
    readonly functionSpec?: string
    readonly setupReply?: string
  }) => {
    const calls: Array<{ readonly args: ReadonlyArray<unknown> }> = []
    const warnings: Array<string> = []
    const testLogger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(String(message))
    })

    const exit = await Effect.runPromiseExit(
      pipe(
        Effect.gen(function* () {
          const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (command._tag !== "StandardCommand") throw new Error("expected StandardCommand")
              calls.push({ args: command.args })
              let answer = ""
              if (command.args[0] === "env" && command.args[1] === "list") {
                answer = "CONNECTION_KEY\nWORKER_SIGNING_KEY\n"
              }
              if (command.args[1] === "connectors:serverEnvironment") answer = "[]"
              if (command.args[0] === "function-spec") {
                answer =
                  input.functionSpec ??
                  JSON.stringify({
                    functions: [
                      { identifier: "keys.js:initialize", functionType: "Action", visibility: { kind: "internal" } },
                      {
                        identifier: "connectors.js:configurePasskeySigners",
                        functionType: "Action",
                        visibility: { kind: "internal" },
                      },
                      {
                        identifier: "connectors.js:runDeploySetup",
                        functionType: "Action",
                        visibility: { kind: "internal" },
                      },
                    ],
                  })
              }
              if (command.args[1] === "connectors:runDeploySetup") {
                answer = input.setupReply ?? JSON.stringify({ status: "ready", results: [] })
              }
              return yield* realSpawner.spawn(
                ChildProcess.make(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(answer)})`]),
              )
            }),
          )
          const deployer = new ConvexCliDeployer({
            spawner,
            convex: "convex",
            cwd: process.cwd(),
            base: { PATH: "", HOME: "" },
          })
          yield* Effect.gen(() =>
            deployer.deploy(
              { hosting: "managed", url: "https://configured.convex.cloud", deployKey: Redacted.make("test-only") },
              {
                organization: ORGANIZATION,
                githubOwner: { id: "1001", login: "jive-sh" },
                bindings: [],
                namedResources: input.namedResources,
                setupResources: input.setupResources,
              },
            ),
          )
        }),
        Effect.provide(Layer.mergeAll(BunServices.layer, Logger.layer([testLogger]))),
      ),
    )
    return { calls, exit, warnings }
  }

  const sampleSetupResources = [
    {
      name: "jive-pkg",
      provider: "package-registry",
      resourceType: "package",
      id: "@jive-sh/jive",
      dependsOn: [],
      setup: {
        resources: {
          repository: { provider: "git-host", resourceType: "repository", id: "jive-sh/jive", connector: "github.default" },
        },
        args: { access: "public", workflowFile: "pipeline.yml", environment: "latest" },
      },
    },
  ] as const

  test("no-op when no setupResources are declared, and generic namedResources do not trigger computeLauncher requirements", async () => {
    const { calls, exit } = await runDeployer({
      namedResources: [
        { name: "jive-repo", provider: "git-host", resourceType: "repository", id: "jive-sh/jive" },
      ],
      setupResources: [],
      functionSpec: JSON.stringify({ functions: [] }),
    })
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(calls.some(({ args }) => args[1] === "connectors:runDeploySetup")).toBe(false)
    expect(calls.filter(({ args }) => args[0] === "run").map(({ args }) => args[1])).toEqual([
      "connectors:serverEnvironment",
      "workflows:register",
    ])
  })

  test("invokes connectors:runDeploySetup after keys:initialize and configurePasskeySigners and before workflows:register", async () => {
    const { calls, exit } = await runDeployer({
      setupResources: sampleSetupResources,
      setupReply: JSON.stringify({
        status: "ready",
        results: [
          {
            name: "jive-pkg",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/jive",
            status: "ready",
          },
        ],
      }),
    })
    expect(Exit.isSuccess(exit)).toBe(true)
    const runOrder = calls.filter(({ args }) => args[0] === "run").map(({ args }) => args[1])
    expect(runOrder).toEqual([
      "connectors:serverEnvironment",
      "keys:initialize",
      "connectors:configurePasskeySigners",
      "connectors:runDeploySetup",
      "workflows:register",
    ])
    const setupCall = calls.find(({ args }) => args[1] === "connectors:runDeploySetup")
    expect(setupCall?.args[2]).toBe(JSON.stringify({ resources: sampleSetupResources }))
  })

  test("logs clear warnings and completes deploy on attention statuses (inProgress, personNeeded, passkeyApproval)", async () => {
    const { exit, warnings } = await runDeployer({
      setupResources: sampleSetupResources,
      setupReply: JSON.stringify({
        status: "attention",
        results: [
          {
            name: "jive-pkg",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/jive",
            status: "passkeyApproval",
            reason: "Register org passkey on npm",
            url: "https://www.npmjs.com/settings/tfa",
            rpId: "www.npmjs.com",
          },
        ],
      }),
    })
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(warnings.some((w) => w.includes("jive-pkg") && w.includes("www.npmjs.com"))).toBe(true)
  })

  test("fails closed with clear per-resource diagnostics when connectors:runDeploySetup returns refused", async () => {
    const { calls, exit } = await runDeployer({
      setupResources: sampleSetupResources,
      setupReply: JSON.stringify({
        status: "refused",
        results: [
          {
            name: "jive-pkg",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/jive",
            status: "refused",
            reason: "No active connection provides package-registry.package for this organization.",
          },
        ],
      }),
    })
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const msg = String(Cause.squash(exit.cause))
      expect(msg).toContain("Deploy resource setup refused")
      expect(msg).toContain("jive-pkg")
      expect(msg).toContain("No active connection provides package-registry.package")
    }
    expect(calls.some(({ args }) => args[1] === "workflows:register")).toBe(false)
  })

  test("fails closed when connectors:runDeploySetup is not exported as an internal Action", async () => {
    const missing = await runDeployer({
      setupResources: sampleSetupResources,
      functionSpec: JSON.stringify({ functions: [] }),
    })
    expect(Exit.isFailure(missing.exit)).toBe(true)
    if (Exit.isFailure(missing.exit)) {
      expect(String(Cause.squash(missing.exit.cause))).toContain("Export connectors:runDeploySetup as an internal Action")
    }

    const publicExport = await runDeployer({
      setupResources: sampleSetupResources,
      functionSpec: JSON.stringify({
        functions: [
          { identifier: "connectors.js:runDeploySetup", functionType: "Action", visibility: { kind: "public" } },
        ],
      }),
    })
    expect(Exit.isFailure(publicExport.exit)).toBe(true)
  })
})
