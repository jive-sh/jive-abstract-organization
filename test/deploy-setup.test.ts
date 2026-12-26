import { describe, expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { getFunctionName } from "convex/server"
import { Cause, Effect, Exit, Layer, Logger, pipe, Redacted, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { ConnectorProviderSchema } from "../app/connectors/cli-tables"
import { connectorFunctions } from "../app/connectors/functions"
import type { InstalledConnector } from "../app/connectors/inventory"
import type { DeploySetupReport, DeploySetupResourceInput } from "../app/connectors/setup"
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

const PACKAGE_REGISTRY_SCHEMA: ReadonlyArray<ConnectorProviderSchema> = [
  {
    provider: "package-registry",
    resourceTypes: [
      {
        name: "package",
        module: "packages",
        label: "Packages",
        description: "Packages on the registry",
        permissions: ["publish", "administer"],
        requires: { create: "publish", get: "publish", list: "publish", update: "administer", remove: "administer" },
        spec: { type: "object", value: {} },
        resource: { type: "object", value: {} },
        changes: { type: "object", value: {} },
        parent: { type: "object", value: {} },
        setup: {
          requires: "publish",
          resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }],
          args: {
            access: {
              fieldType: {
                type: "union",
                value: [
                  { type: "literal", value: "public" },
                  { type: "literal", value: "restricted" },
                ],
              },
              optional: true,
            },
            workflowFile: { fieldType: { type: "string" }, optional: true },
            environment: { fieldType: { type: "string" }, optional: true },
          },
          returns: { type: "any" },
        },
        operations: [],
      },
    ],
  },
]

const GIT_HOST_SCHEMA: ReadonlyArray<ConnectorProviderSchema> = [
  {
    provider: "git-host",
    resourceTypes: [
      {
        name: "repository",
        module: "repositories",
        label: "Repositories",
        description: "Git repositories",
        permissions: ["read", "write-source"],
        requires: { create: "write-source", get: "read", list: "read", update: "write-source", remove: "write-source" },
        spec: { type: "object", value: {} },
        resource: { type: "object", value: {} },
        changes: { type: "object", value: {} },
        parent: { type: "object", value: {} },
        operations: [],
      },
    ],
  },
]

const CUSTOM_PROVIDER_SCHEMA: ReadonlyArray<ConnectorProviderSchema> = [
  {
    provider: "custom-service",
    resourceTypes: [
      {
        name: "target",
        module: "targets",
        label: "Targets",
        description: "Generic custom target",
        permissions: ["manage"],
        requires: { create: "manage", get: "manage", list: "manage", update: "manage", remove: "manage" },
        spec: { type: "object", value: {} },
        resource: { type: "object", value: {} },
        changes: { type: "object", value: {} },
        parent: { type: "object", value: {} },
        setup: {
          requires: "manage",
          resourceArguments: [{ argument: "upstream", provider: "custom-service", resourceType: "target", optional: true }],
          args: {
            region: { fieldType: { type: "string" }, optional: false },
          },
          returns: { type: "any" },
        },
        operations: [],
      },
    ],
  },
]

function createSetupFixture(options?: {
  readonly installed?: ReadonlyArray<InstalledConnector>
  readonly schemaByMount?: Readonly<Record<string, ReadonlyArray<ConnectorProviderSchema> | null>>
  readonly typesByMount?: Readonly<Record<string, ReadonlyArray<{ readonly provider: string; readonly type: string }>>>
  readonly connectionsByMount?: Readonly<Record<string, ReadonlyArray<{ readonly connection: string }>>>
  readonly aliases?: ReadonlyArray<{ readonly connector: string; readonly mount: string; readonly alias: string; readonly connectionId: string }>
  readonly defaults?: ReadonlyArray<{ readonly provider: string; readonly connectionId: string }>
  readonly missingSetupExports?: ReadonlySet<string>
  readonly setupHandler?: (mount: string, module: string, args: Record<string, unknown>) => unknown
}) {
  const installed: ReadonlyArray<InstalledConnector> = options?.installed ?? [
    { mount: "github", identity: { system: "github", name: "GitHub", reach: "repositoryOwner", passkeySites: [], signIn: { _tag: "NotOffered" as const } } },
    { mount: "packageRegistryNpm", identity: { system: "npm", name: "npm", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" as const } } },
    { mount: "customVendor", identity: { system: "acme-cloud", name: "Acme Cloud", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" as const } } },
  ]
  const schemaByMount: Record<string, ReadonlyArray<ConnectorProviderSchema> | null> = {
    github: GIT_HOST_SCHEMA,
    packageRegistryNpm: PACKAGE_REGISTRY_SCHEMA,
    customVendor: CUSTOM_PROVIDER_SCHEMA,
    ...(options?.schemaByMount ?? {}),
  }
  const typesByMount: Record<string, ReadonlyArray<{ readonly provider: string; readonly type: string }>> = {
    github: [{ provider: "git-host", type: "repository" }],
    packageRegistryNpm: [{ provider: "package-registry", type: "package" }],
    customVendor: [{ provider: "custom-service", type: "target" }],
    ...(options?.typesByMount ?? {}),
  }
  const connectionsByMount: Record<string, ReadonlyArray<{ readonly connection: string }>> = {
    github: [{ connection: "gh-1" }],
    packageRegistryNpm: [{ connection: "npm-1" }],
    customVendor: [{ connection: "acme-1" }],
    ...(options?.connectionsByMount ?? {}),
  }

  const setupCalls: Array<{ readonly mount: string; readonly module: string; readonly args: Record<string, unknown> }> = []
  const allowCalls: Array<{ readonly mount: string; readonly args: Record<string, unknown> }> = []

  const componentOf = (mount: string) =>
    new Proxy(
      {},
      {
        get: (_target, moduleKey) => {
          const mod = String(moduleKey)
          return new Proxy(
            {},
            {
              get: (_inner, fnKey) => {
                const fn = String(fnKey)
                if (mod === "connection" && fn === "schema" && schemaByMount[mount] === null) return undefined
                if (fn === "setup" && options?.missingSetupExports?.has(`${mount}.${mod}`)) return undefined
                return `${mount}.${mod}.${fn}`
              },
            },
          )
        },
      },
    )

  const components: Record<string, object> = Object.fromEntries(installed.map(({ mount }) => [mount, componentOf(mount)]))
  const api = connectorFunctions({ organization: ORGANIZATION, installed, components })

  const cliState = {
    aliases: options?.aliases ?? [
      { connector: "github", mount: "github", alias: "default", connectionId: "github:gh-1" },
      { connector: "npm", mount: "packageRegistryNpm", alias: "default", connectionId: "packageRegistryNpm:npm-1" },
      { connector: "acme-cloud", mount: "customVendor", alias: "default", connectionId: "customVendor:acme-1" },
    ],
    defaults: options?.defaults ?? [],
    bindings: [],
    workflowResourceBindings: [],
  }

  const ctx: any = {
    runQuery: async (ref: unknown, args: any) => {
      if (typeof ref !== "string") {
        const fnName = getFunctionName(ref as any)
        if (fnName === "connectors:_cliState") return cliState
        throw new Error(`Unexpected query ref ${fnName}`)
      }
      const [mount, mod, fn] = ref.split(".")
      if (mod === "connection" && fn === "types") return typesByMount[mount!] ?? []
      if (mod === "connection" && fn === "forOrganization") {
        return args.organization === ORGANIZATION ? (connectionsByMount[mount!] ?? []) : []
      }
      if (mod === "connection" && fn === "schema") return schemaByMount[mount!]
      throw new Error(`Unexpected query ${ref}`)
    },
    runMutation: async (ref: unknown, args: any) => {
      if (typeof ref === "string") {
        const [mount, mod, fn] = ref.split(".")
        if (mod === "connection" && fn === "allow") {
          allowCalls.push({ mount: mount!, args })
          return null
        }
      }
      throw new Error(`Unexpected mutation ${String(ref)}`)
    },
    runAction: async (ref: unknown, args: any) => {
      if (typeof ref === "string") {
        const [mount, mod, fn] = ref.split(".")
        if (fn === "setup") {
          setupCalls.push({ mount: mount!, module: mod!, args })
          if (options?.setupHandler !== undefined) return options.setupHandler(mount!, mod!, args)
          return { status: "ready", resource: { id: args.id } }
        }
      }
      throw new Error(`Unexpected action ${String(ref)}`)
    },
  }

  const runDeploySetup = (resources: ReadonlyArray<DeploySetupResourceInput>): Promise<DeploySetupReport> =>
    (api.runDeploySetup as any)._handler(ctx, { resources })

  return { api, runDeploySetup, setupCalls, allowCalls }
}

describe("connectors:runDeploySetup orchestration", () => {
  test("visibility invariant: runDeploySetup is an internal action and never mounted as a public or CI HTTP route", () => {
    const { api } = createSetupFixture()
    expect((api.runDeploySetup as any).isInternal).toBe(true)
    expect((api.runDeploySetup as any).isAction).toBe(true)
    expect((api.runDeploySetup as any).isPublic).not.toBe(true)
    expect(Object.keys(api.ci).some((path) => path.includes("setup"))).toBe(false)
  })

  test("resolves default provider connection, passes exact ResourceRef with derived system and args, and grants/revokes ephemeral permission", async () => {
    const { runDeploySetup, setupCalls, allowCalls } = createSetupFixture()
    const report = await runDeploySetup([
      {
        name: "jive-pkg",
        provider: "package-registry",
        resourceType: "package",
        id: "@jive-sh/jive",
        setup: {
          resources: {
            repository: {
              provider: "git-host",
              resourceType: "repository",
              id: "jive-sh/jive",
            },
          },
          args: {
            access: "public",
            workflowFile: "pipeline.yml",
            environment: "latest",
          },
        },
      },
    ])

    expect(report).toEqual({
      status: "ready",
      results: [
        {
          name: "jive-pkg",
          provider: "package-registry",
          resourceType: "package",
          id: "@jive-sh/jive",
          status: "ready",
          connection: {
            ref: "npm.default",
            connector: "npm",
            id: "default",
            mount: "packageRegistryNpm",
            connectionId: "packageRegistryNpm:npm-1",
            source: "default",
          },
          resource: { id: "@jive-sh/jive" },
        },
      ],
    })

    expect(setupCalls).toHaveLength(1)
    const call = setupCalls[0]!
    expect(call.mount).toBe("packageRegistryNpm")
    expect(call.module).toBe("packages")
    expect(call.args).toMatchObject({
      connection: "npm-1",
      id: "@jive-sh/jive",
      repository: {
        provider: "git-host",
        resourceType: "repository",
        id: "jive-sh/jive",
        system: "github",
      },
      access: "public",
      workflowFile: "pipeline.yml",
      environment: "latest",
    })
    const caller = call.args["caller"] as { organization: string; holder: string }
    expect(caller.organization).toBe(ORGANIZATION)
    expect(caller.holder).toMatch(/^organization:deploy-setup:/)

    // Ephemeral grant was scoped to the exact resource & required permission, then revoked.
    expect(allowCalls).toEqual([
      {
        mount: "packageRegistryNpm",
        args: {
          organization: ORGANIZATION,
          connection: "npm-1",
          holder: caller.holder,
          grants: [{ resourceType: "package", instance: "@jive-sh/jive", permission: "publish" }],
        },
      },
      {
        mount: "packageRegistryNpm",
        args: {
          organization: ORGANIZATION,
          connection: "npm-1",
          holder: caller.holder,
          grants: [],
        },
      },
    ])
  })

  test("resolves explicit <connector>.<id> and configured provider defaults when multiple connections exist, and refuses ambiguity when no default is set", async () => {
    const baseOptions = {
      connectionsByMount: {
        github: [{ connection: "gh-1" }],
        packageRegistryNpm: [{ connection: "npm-1" }, { connection: "npm-2" }],
      },
      aliases: [
        { connector: "github", mount: "github", alias: "default", connectionId: "github:gh-1" },
        { connector: "npm", mount: "packageRegistryNpm", alias: "first", connectionId: "packageRegistryNpm:npm-1" },
        { connector: "npm", mount: "packageRegistryNpm", alias: "second", connectionId: "packageRegistryNpm:npm-2" },
      ],
    }

    // Without default: explicit connector succeeds, omitted connector refuses ambiguity.
    const withoutDefault = createSetupFixture(baseOptions)
    const reportNoDefault = await withoutDefault.runDeploySetup([
      {
        name: "explicit-pkg",
        provider: "package-registry",
        resourceType: "package",
        id: "@jive-sh/explicit",
        connector: "npm.second",
        setup: { resources: { repository: { provider: "git-host", resourceType: "repository", id: "jive-sh/explicit" } } },
      },
      {
        name: "ambiguous-pkg",
        provider: "package-registry",
        resourceType: "package",
        id: "@jive-sh/ambiguous",
        setup: { resources: { repository: { provider: "git-host", resourceType: "repository", id: "jive-sh/ambiguous" } } },
      },
    ])

    expect(reportNoDefault.status).toBe("refused")
    expect(reportNoDefault.results[0]).toMatchObject({
      name: "explicit-pkg",
      status: "ready",
      connection: { ref: "npm.second", connectionId: "packageRegistryNpm:npm-2", source: "explicit" },
    })
    expect(reportNoDefault.results[1]).toMatchObject({
      name: "ambiguous-pkg",
      status: "refused",
    })
    if (reportNoDefault.results[1]?.status === "refused") {
      expect(reportNoDefault.results[1].reason).toContain("Multiple active connections")
    }

    // With configured provider default: omitted connector resolves to configured default.
    const withDefault = createSetupFixture({
      ...baseOptions,
      defaults: [{ provider: "package-registry", connectionId: "packageRegistryNpm:npm-2" }],
    })
    const reportWithDefault = await withDefault.runDeploySetup([
      {
        name: "default-pkg",
        provider: "package-registry",
        resourceType: "package",
        id: "@jive-sh/defaulted",
        setup: { resources: { repository: { provider: "git-host", resourceType: "repository", id: "jive-sh/defaulted" } } },
      },
    ])
    expect(reportWithDefault.status).toBe("ready")
    expect(reportWithDefault.results[0]).toMatchObject({
      status: "ready",
      connection: { ref: "npm.second", connectionId: "packageRegistryNpm:npm-2", source: "default" },
    })
  })

  test("handles ready, inProgress, personNeeded, passkeyApproval, skipped, and refused results accurately", async () => {
    const replies: Record<string, unknown> = {
      "@jive-sh/ready": { status: "ready", resource: { id: "@jive-sh/ready" } },
      "@jive-sh/progress": { status: "inProgress", retryAfterSeconds: 30 },
      "@jive-sh/person": { status: "personNeeded", reason: "Confirm org creation", url: "https://example.test/confirm" },
      "@jive-sh/passkey": {
        status: "passkeyApproval",
        reason: "Register org passkey",
        url: "https://example.test/passkey",
        rpId: "example.test",
        passkeyId: "pk-1",
      },
    }

    const { runDeploySetup } = createSetupFixture({
      setupHandler: (_mount, _module, args) => replies[String(args["id"])],
    })
    const repoRef = { provider: "git-host", resourceType: "repository", id: "jive-sh/x" }

    const attentionReport = await runDeploySetup([
      { name: "r-skip", provider: "git-host", resourceType: "repository", id: "jive-sh/x" },
      { name: "r-ready", provider: "package-registry", resourceType: "package", id: "@jive-sh/ready", setup: { resources: { repository: repoRef } } },
      { name: "r-progress", provider: "package-registry", resourceType: "package", id: "@jive-sh/progress", setup: { resources: { repository: repoRef } } },
      { name: "r-person", provider: "package-registry", resourceType: "package", id: "@jive-sh/person", setup: { resources: { repository: repoRef } } },
      { name: "r-passkey", provider: "package-registry", resourceType: "package", id: "@jive-sh/passkey", setup: { resources: { repository: repoRef } } },
    ])

    expect(attentionReport.status).toBe("attention")
    expect(attentionReport.results.map((r) => ({ name: r.name, status: r.status }))).toEqual([
      { name: "r-skip", status: "skipped" },
      { name: "r-ready", status: "ready" },
      { name: "r-progress", status: "inProgress" },
      { name: "r-person", status: "personNeeded" },
      { name: "r-passkey", status: "passkeyApproval" },
    ])
    expect(attentionReport.results[2]).toMatchObject({ status: "inProgress", retryAfterSeconds: 30 })
    expect(attentionReport.results[3]).toMatchObject({
      status: "personNeeded",
      reason: "Confirm org creation",
      url: "https://example.test/confirm",
    })
    expect(attentionReport.results[4]).toMatchObject({
      status: "passkeyApproval",
      reason: "Register org passkey",
      url: "https://example.test/passkey",
      rpId: "example.test",
      passkeyId: "pk-1",
    })
  })

  test("refuses missing required resourceArguments, provider/type mismatches, missing active connection, invalid args, and missing setup schema", async () => {
    const { runDeploySetup, setupCalls } = createSetupFixture({
      connectionsByMount: {
        github: [{ connection: "gh-1" }],
        packageRegistryNpm: [{ connection: "npm-1" }],
        customVendor: [], // No active connection for custom-service!
      },
    })

    const report = await runDeploySetup([
      {
        name: "missing-required-resource-arg",
        provider: "package-registry",
        resourceType: "package",
        id: "@jive-sh/a",
        setup: {},
      },
      {
        name: "provider-type-mismatch",
        provider: "package-registry",
        resourceType: "package",
        id: "@jive-sh/b",
        setup: {
          resources: {
            repository: { provider: "package-registry", resourceType: "package", id: "@jive-sh/other" },
          },
        },
      },
      {
        name: "no-active-connection",
        provider: "custom-service",
        resourceType: "target",
        id: "t-1",
        setup: { args: { region: "us-east" } },
      },
      {
        name: "no-setup-contract-on-type",
        provider: "git-host",
        resourceType: "repository",
        id: "jive-sh/repo",
        setup: {},
      },
      {
        name: "invalid-arg-value",
        provider: "package-registry",
        resourceType: "package",
        id: "@jive-sh/c",
        setup: {
          resources: { repository: { provider: "git-host", resourceType: "repository", id: "jive-sh/c" } },
          args: { access: "invalid-access-mode" },
        },
      },
      {
        name: "unknown-arg-key",
        provider: "package-registry",
        resourceType: "package",
        id: "@jive-sh/d",
        setup: {
          resources: { repository: { provider: "git-host", resourceType: "repository", id: "jive-sh/d" } },
          args: { nonExistentArg: true },
        },
      },
    ])

    expect(report.status).toBe("refused")
    expect(setupCalls).toEqual([])
    expect(report.results.every((r) => r.status === "refused")).toBe(true)
    const reasons = report.results.map((r) => (r.status === "refused" ? r.reason : ""))
    expect(reasons[0]).toContain('Missing required setup resource argument "repository"')
    expect(reasons[1]).toContain("expects git-host.repository, got package-registry.package")
    expect(reasons[2]).toContain("No active connection provides custom-service.target")
    expect(reasons[3]).toContain("does not declare a setup operation")
    expect(reasons[4]).toContain('Invalid value for setup argument "access"')
    expect(reasons[5]).toContain('Unknown setup argument "nonExistentArg"')
  })

  test("revokes ephemeral grant even when connector setup throws, skips refused downstream dependents, and continues unrelated resources", async () => {
    const { runDeploySetup, setupCalls, allowCalls } = createSetupFixture({
      setupHandler: (_mount, _module, args) => {
        if (args["id"] === "upstream-1") throw new Error("secret-credential-must-not-leak")
        return { status: "ready", resource: { id: args["id"] } }
      },
    })

    const report = await runDeploySetup([
      {
        name: "upstream",
        provider: "custom-service",
        resourceType: "target",
        id: "upstream-1",
        setup: { args: { region: "us-east" } },
      },
      {
        name: "downstream",
        provider: "custom-service",
        resourceType: "target",
        id: "downstream-1",
        dependsOn: ["upstream"],
        setup: {
          resources: { upstream: { provider: "custom-service", resourceType: "target", id: "upstream-1" } },
          args: { region: "us-east" },
        },
      },
      {
        name: "unrelated",
        provider: "custom-service",
        resourceType: "target",
        id: "unrelated-1",
        setup: { args: { region: "eu-west" } },
      },
    ])

    expect(report.status).toBe("refused")
    expect(report.results.map((r) => ({ name: r.name, status: r.status }))).toEqual([
      { name: "upstream", status: "refused" },
      { name: "downstream", status: "refused" },
      { name: "unrelated", status: "ready" },
    ])
    // Thrown error text never leaks out of setup.
    if (report.results[0]?.status === "refused") {
      expect(report.results[0].reason).not.toContain("secret-credential-must-not-leak")
    }
    if (report.results[1]?.status === "refused") {
      expect(report.results[1].reason).toContain('Dependency "upstream" failed setup')
    }
    // Downstream was not invoked; upstream and unrelated both invoked and both revoked their ephemeral grants.
    expect(setupCalls.map((c) => c.args["id"])).toEqual(["upstream-1", "unrelated-1"])
    expect(allowCalls).toHaveLength(4)
    expect(allowCalls[1]!.args["grants"]).toEqual([])
    expect(allowCalls[3]!.args["grants"]).toEqual([])
  })

  test("empty resource list is a fast no-op", async () => {
    const { runDeploySetup, setupCalls, allowCalls } = createSetupFixture()
    expect(await runDeploySetup([])).toEqual({ status: "ready", results: [] })
    expect(setupCalls).toEqual([])
    expect(allowCalls).toEqual([])
  })

  test("handles missing linked connector gracefully when omitted, refuses mismatched explicit linked connector, missing schema, missing setup export, and missing required setup.args", async () => {
    const noGitHub = createSetupFixture({
      connectionsByMount: {
        github: [],
        packageRegistryNpm: [{ connection: "npm-1" }],
        customVendor: [{ connection: "acme-1" }],
      },
    })

    // Linked resource with no explicit connector and no active git-host connection omits `system` on ResourceRef.
    const omittedSystemReport = await noGitHub.runDeploySetup([
      {
        name: "pkg-no-linked-system",
        provider: "package-registry",
        resourceType: "package",
        id: "@jive-sh/standalone",
        setup: {
          resources: {
            repository: { provider: "git-host", resourceType: "repository", id: "jive-sh/standalone" },
          },
        },
      },
      {
        name: "pkg-bad-explicit-linked-connector",
        provider: "package-registry",
        resourceType: "package",
        id: "@jive-sh/bad-linked",
        setup: {
          resources: {
            repository: {
              provider: "git-host",
              resourceType: "repository",
              id: "jive-sh/bad",
              connector: "github.default",
            },
          },
        },
      },
      {
        name: "custom-missing-required-arg",
        provider: "custom-service",
        resourceType: "target",
        id: "t-missing-region",
        setup: {},
      },
    ])

    expect(omittedSystemReport.status).toBe("refused")
    expect(omittedSystemReport.results[0]).toMatchObject({ status: "ready" })
    expect(noGitHub.setupCalls[0]?.args["repository"]).toEqual({
      provider: "git-host",
      resourceType: "repository",
      id: "jive-sh/standalone",
    })
    expect("system" in (noGitHub.setupCalls[0]?.args["repository"] as Record<string, unknown>)).toBe(false)
    expect(omittedSystemReport.results[1]).toMatchObject({ status: "refused" })
    if (omittedSystemReport.results[1]?.status === "refused") {
      expect(omittedSystemReport.results[1].reason).toContain('Setup resource argument "repository"')
    }
    expect(omittedSystemReport.results[2]).toMatchObject({ status: "refused" })
    if (omittedSystemReport.results[2]?.status === "refused") {
      expect(omittedSystemReport.results[2].reason).toContain('Missing required setup argument "region"')
    }

    // Missing connection.schema or missing `<module>:setup` export fails closed.
    const missingSchema = createSetupFixture({
      schemaByMount: { packageRegistryNpm: null },
      missingSetupExports: new Set(["customVendor.targets"]),
    })
    const schemaReport = await missingSchema.runDeploySetup([
      {
        name: "pkg-no-schema",
        provider: "package-registry",
        resourceType: "package",
        id: "@jive-sh/no-schema",
        setup: { resources: { repository: { provider: "git-host", resourceType: "repository", id: "jive-sh/a" } } },
      },
      {
        name: "custom-no-setup-fn",
        provider: "custom-service",
        resourceType: "target",
        id: "t-no-fn",
        setup: { args: { region: "us-east" } },
      },
    ])
    expect(schemaReport.status).toBe("refused")
    expect(schemaReport.results[0]).toMatchObject({ status: "refused" })
    expect(schemaReport.results[1]).toMatchObject({ status: "refused" })
    if (schemaReport.results[0]?.status === "refused") {
      expect(schemaReport.results[0].reason).toContain("does not expose connection.schema")
    }
    if (schemaReport.results[1]?.status === "refused") {
      expect(schemaReport.results[1].reason).toContain("does not expose targets:setup")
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
