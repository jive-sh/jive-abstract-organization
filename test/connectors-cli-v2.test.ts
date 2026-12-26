import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { defineSchema, getFunctionName, httpRouter } from "convex/server"
import { convexTest } from "convex-test"
import { Option } from "effect"
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE, JOB_TOKEN_MAX_AGE_MS, pipelineCiJobOf } from "../app/ci-gate/claims"
import { installCiHttp } from "../app/ci-gate/http"
import { CI_DISCOVER_PATH, CI_ON_PATH, connectorCliTables, type ConnectorProviderSchema } from "../app/connectors/cli-tables"
import { connectorFunctions } from "../app/connectors/functions"
import type { InstalledConnector } from "../app/connectors/inventory"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { GITHUB_ACTIONS_ISSUER, GITHUB_PIPELINE, PLAIN } from "./github-pipeline"

const ORGANIZATION = "jive-sh"
const GITHUB_OWNER_ID = "1001"

const owner = { issuer: WORKER_ISSUER, subject: "account-owner", organization: ORGANIZATION, role: "owner" }
const otherOwner = { issuer: WORKER_ISSUER, subject: "account-owner-2", organization: ORGANIZATION, role: "owner" }
const member = { issuer: WORKER_ISSUER, subject: "account-member", organization: ORGANIZATION, role: "member" }
const otherOrgOwner = { issuer: WORKER_ISSUER, subject: "account-owner", organization: "other-org", role: "owner" }
const workerIdentity = {
  issuer: WORKER_ISSUER,
  subject: "device-1",
  organization: ORGANIZATION,
  purpose: "work",
  device: "device-1",
  deviceName: "laptop",
  workflows: ["reviewing"],
}

const nowSeconds = () => Math.floor(Date.now() / 1000)

const deployJob = (overrides: Record<string, unknown> = {}) => ({
  issuer: GITHUB_ACTIONS_ISSUER,
  subject: "repo:jive-sh/jive:environment:Production",
  repository_id: "42",
  repository_owner_id: GITHUB_OWNER_ID,
  repository: "jive-sh/jive",
  workflow_ref: "jive-sh/jive/.github/workflows/pipeline.yml@refs/heads/main",
  job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/heads/main",
  event_name: "push",
  runner_environment: "github-hosted",
  environment: "Production",
  iat: nowSeconds() - 30,
  ...overrides,
})

const buildJob = (overrides: Record<string, unknown> = {}) => {
  const base = deployJob(overrides)
  const { environment: _ignored, ...withoutEnv } = base
  return withoutEnv
}

const sameRepoPrJob = (overrides: Record<string, unknown> = {}) =>
  buildJob({
    event_name: "pull_request",
    ref: "refs/pull/12/merge",
    workflow_ref: "jive-sh/jive/.github/workflows/pipeline.yml@refs/pull/12/merge",
    ...overrides,
  })

const OBSERVABILITY_SCHEMA: ReadonlyArray<ConnectorProviderSchema> = [
  {
    provider: "observability",
    resourceTypes: [
      {
        name: "monitor",
        module: "monitors",
        label: "Monitors",
        description: "Alert monitors",
        permissions: ["read", "write"],
        requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
        spec: { type: "object", value: { namespace: { fieldType: { type: "string" }, optional: false } } },
        resource: { type: "object", value: { id: { fieldType: { type: "string" }, optional: false } } },
        changes: { type: "object", value: {} },
        parent: { type: "object", value: { namespace: { fieldType: { type: "string" }, optional: false } } },
        idParts: ["namespace", "name"],
        operations: [],
      },
      {
        name: "metric",
        module: "metrics",
        label: "Metrics",
        description: "OTLP metrics",
        permissions: ["read", "write"],
        requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
        spec: { type: "object", value: {} },
        resource: { type: "object", value: {} },
        changes: { type: "object", value: {} },
        parent: { type: "object", value: {} },
        operations: [
          {
            name: "ingestBatch",
            requires: "write",
            authorizeAt: "createdIn",
            idArguments: [],
            args: {
              id: { fieldType: { type: "string" }, optional: false },
              points: { fieldType: { type: "array", value: { type: "any" } }, optional: false },
            },
            returns: { type: "object", value: { accepted: { fieldType: { type: "number" }, optional: false } } },
          },
        ],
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
        idParts: ["owner", "name"],
        operations: [],
      },
    ],
  },
]

interface FakeConnection {
  readonly connection: string
  readonly account: { readonly id: string; readonly name: string }
  readonly expiresAt: number | null
  readonly resources?: Array<{ readonly provider: string; readonly resourceType: string }>
}

const deviceConnect = { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] } as const
/** A connector of a git host whose pipelines the gate trusts. */
const GITHUB_CONNECTOR = { system: "github", name: "GitHub", reach: "repositoryOwner" as const, passkeySites: [], signIn: { _tag: "Offered" as const, declaration: deviceConnect }, pipelineIdentity: GITHUB_PIPELINE }
const directConnect = { inputs: [], steps: [{ kind: "done" }] } as const

function createFixture(options?: {
  readonly installed?: ReadonlyArray<InstalledConnector>
  readonly schemaByMount?: Readonly<Record<string, ReadonlyArray<ConnectorProviderSchema> | null>>
  readonly typesByMount?: Readonly<Record<string, ReadonlyArray<{ readonly provider: string; readonly type: string }>>>
  readonly offersByMount?: Readonly<Record<string, ReadonlyArray<{ readonly provider: string; readonly resourceType: string; readonly label: string; readonly description: string; readonly permissions: Array<string> }>>>
  readonly initialConnections?: Readonly<Record<string, Array<FakeConnection>>>
  readonly repositoryPins?: Readonly<Record<string, Readonly<Record<string, string>>>>
  readonly dependencyAdditions?: Array<Record<string, unknown>>
  readonly dependencyAddReply?: Record<string, unknown>
}) {
  const installed: ReadonlyArray<InstalledConnector> = options?.installed ?? [
    { ...PLAIN, mount: "github", identity: GITHUB_CONNECTOR, requestedResources: true },
    { ...PLAIN, mount: "observabilityMaple", identity: { system: "maple", name: "Maple", reach: "account", passkeySites: [], signIn: { _tag: "Offered", declaration: deviceConnect } }, requestedResources: true },
    { ...PLAIN, mount: "observabilityDatadog", identity: { system: "datadog", name: "Datadog", reach: "account", passkeySites: [], signIn: { _tag: "Offered", declaration: directConnect } } },
  ]
  const schemaByMount: Record<string, ReadonlyArray<ConnectorProviderSchema> | null> = {
    github: GIT_HOST_SCHEMA,
    observabilityMaple: OBSERVABILITY_SCHEMA,
    observabilityDatadog: OBSERVABILITY_SCHEMA,
    ...(options?.schemaByMount ?? {}),
  }
  const typesByMount: Record<string, ReadonlyArray<{ readonly provider: string; readonly type: string }>> = {
    github: [{ provider: "git-host", type: "repository" }],
    observabilityMaple: [
      { provider: "observability", type: "monitor" },
      { provider: "observability", type: "metric" },
    ],
    observabilityDatadog: [
      { provider: "observability", type: "monitor" },
      { provider: "observability", type: "metric" },
    ],
    ...(options?.typesByMount ?? {}),
  }
  const offersByMount: Record<string, ReadonlyArray<{ readonly provider: string; readonly resourceType: string; readonly label: string; readonly description: string; readonly permissions: Array<string> }>> = {
    github: [{ provider: "git-host", resourceType: "repository", label: "Repositories", description: "Git repos", permissions: ["read", "write-source"] }],
    observabilityMaple: [
      { provider: "observability", resourceType: "monitor", label: "Monitors", description: "Monitors", permissions: ["read", "write"] },
      { provider: "observability", resourceType: "metric", label: "Metrics", description: "Metrics", permissions: ["read", "write"] },
    ],
    observabilityDatadog: [
      { provider: "observability", resourceType: "monitor", label: "Monitors", description: "Monitors", permissions: ["read", "write"] },
      { provider: "observability", resourceType: "metric", label: "Metrics", description: "Metrics", permissions: ["read", "write"] },
    ],
    ...(options?.offersByMount ?? {}),
  }

  const connectionsByMount: Record<string, Array<FakeConnection>> = {
    github: [{ connection: "gh-1", account: { id: "1001", name: "jive-sh" }, expiresAt: null, resources: [{ provider: "git-host", resourceType: "repository" }] }],
    observabilityMaple: [],
    observabilityDatadog: [],
    ...(options?.initialConnections ?? {}),
  }

  const tables = new Map<string, Array<Record<string, any>>>()
  let nextRowId = 1
  const db = {
    query(table: string) {
      const read = () => [...(tables.get(table) ?? [])]
      return {
        collect: async () => read(),
        withIndex(_index: string, filter: (q: any) => unknown) {
          let rows = read()
          const builder = {
            eq(field: string, value: unknown) {
              rows = rows.filter((row) => row[field] === value)
              return builder
            },
          }
          filter(builder)
          return {
            unique: async () => rows[0] ?? null,
            collect: async () => rows,
          }
        },
      }
    },
    async insert(table: string, doc: Record<string, any>) {
      const list = tables.get(table) ?? []
      const _id = `${table}:${nextRowId++}`
      list.push({ ...doc, _id })
      tables.set(table, list)
      return _id
    },
    async patch(id: string, patch: Record<string, any>) {
      for (const list of tables.values()) {
        const found = list.find((row) => row["_id"] === id)
        if (found !== undefined) {
          Object.assign(found, patch)
          return
        }
      }
    },
    async delete(id: string) {
      for (const [table, list] of tables.entries()) {
        const next = list.filter((row) => row["_id"] !== id)
        if (next.length !== list.length) {
          tables.set(table, next)
          return
        }
      }
    },
  }

  const calls: Array<{ readonly function: string; readonly args: any }> = []
  const activatedAdditional = new Set<string>()
  let nextConnNum = 1
  let nextReqNum = 1
  const pendingDeviceByReq = new Map<string, { readonly mount: string; readonly accountName: string; readonly requested?: Array<{ provider: string; resourceType: string }> }>()
  let nextActionReply: ((mount: string, module: string, fn: string, args: any) => unknown) | undefined
  const dependencyAddCalls: Array<Record<string, unknown>> = []
  const dependencyAdditions = options?.dependencyAdditions ?? []
  const dependencyAddReply = options?.dependencyAddReply ?? {
    status: "committed",
    package: "jive-connector-sentry",
    version: "0.1.0",
    commit: "abc1234",
    repository: "jive-sh/jive-sh-organization",
  }

  const componentOf = (mount: string) =>
    new Proxy({}, {
      get: (_target, module) =>
        new Proxy({}, {
          get: (_inner, fn) => {
            if (module === "connection" && fn === "schema" && schemaByMount[mount] === null) return undefined
            return `${mount}.${String(module)}.${String(fn)}`
          },
        }),
    })

  const components: Record<string, any> = Object.fromEntries(installed.map(({ mount }) => [mount, componentOf(mount)]))

  const repositoryAccounts = options?.repositoryPins === undefined ? undefined : {
    list: async () => [],
    observeJob: async () => null,
    reconcileSignIn: async () => null,
    resolve: async (_ctx: any, mount: string, repo: { id: string; name: string }) =>
      options.repositoryPins?.[mount]?.[repo.id] ?? null,
  }

  const api = connectorFunctions({
    organization: ORGANIZATION,
    installed,
    components,
    ...(repositoryAccounts === undefined ? {} : { repositoryAccounts }),
  })

  const makeCtx = (identity: Record<string, unknown> | null): any => {
    const run = async (reference: unknown, args: any): Promise<any> => {
      if (typeof reference !== "string") {
        const name = getFunctionName(reference as any)
        if (name.startsWith("connectors:")) {
          const fnName = name.slice("connectors:".length) as keyof typeof api
          const target = api[fnName] as any
          return await target._handler(makeCtx(identity), args)
        }
        if (name === "dependencies:additions") {
          return { status: "read", additions: dependencyAdditions }
        }
        if (name === "dependencies:add") {
          dependencyAddCalls.push(args)
          return dependencyAddReply
        }
        throw new Error(`Unexpected function reference: ${name}`)
      }
      calls.push({ function: reference, args })
      const [mount, module, fn] = reference.split(".") as [string, string, string]
      if (module === "connection") {
        if (fn === "types") return typesByMount[mount] ?? []
        if (fn === "offers") return offersByMount[mount] ?? []
        if (fn === "schema") {
          const schema = schemaByMount[mount]
          if (schema === null || schema === undefined) throw new Error("missing schema")
          return schema
        }
        if (fn === "forOrganization") {
          return args.organization === ORGANIZATION ? [...(connectionsByMount[mount] ?? [])] : []
        }
        if (fn === "activateAdditionalAccounts") {
          activatedAdditional.add(mount)
          return null
        }
        if (fn === "connect") {
          const connId = `${mount}-c${nextConnNum++}`
          const account = { id: `acct-${connId}`, name: `account-${connId}` }
          const list = connectionsByMount[mount] ?? []
          list.push({ connection: connId, account, expiresAt: null, resources: args.requested })
          connectionsByMount[mount] = list
          return { status: "connected", connection: connId, account }
        }
        if (fn === "disconnect") {
          const list = connectionsByMount[mount] ?? []
          const before = list.length
          connectionsByMount[mount] = list.filter((entry) => entry.connection !== args.connection)
          return connectionsByMount[mount]!.length < before ? { status: "disconnected" } : { status: "missing" }
        }
        if (fn === "allow") return null
      }
      if (module === "deviceSignIn") {
        if (fn === "start") {
          const requestId = `req-${nextReqNum++}`
          pendingDeviceByReq.set(requestId, { mount, accountName: `acct-${requestId}`, requested: args.requested })
          return {
            status: "started",
            requestId,
            verificationUrl: `https://auth.example.test/device/${mount}`,
            userCode: `CODE-${nextReqNum}`,
            expiresAt: Date.now() + 600_000,
            pollAfterMs: 5000,
          }
        }
        if (fn === "poll") {
          const pending = pendingDeviceByReq.get(args.requestId)
          if (pending === undefined) return { status: "expired" }
          const connId = `${mount}-d${nextConnNum++}`
          const list = connectionsByMount[mount] ?? []
          list.push({
            connection: connId,
            account: { id: `id-${connId}`, name: pending.accountName },
            expiresAt: null,
            ...(pending.requested === undefined ? {} : { resources: pending.requested }),
          })
          connectionsByMount[mount] = list
          pendingDeviceByReq.delete(args.requestId)
          return { status: "connected", account: pending.accountName, connectionId: connId }
        }
        if (fn === "present") return null
      }
      if (nextActionReply !== undefined) return nextActionReply(mount, module, fn, args)
      return { status: "ok", mount, module, fn, args }
    }
    return {
      auth: { getUserIdentity: async () => identity },
      db,
      runQuery: run,
      runMutation: run,
      runAction: run,
    }
  }

  const invoke = (fn: unknown, identity: Record<string, unknown> | null, args: unknown = {}): Promise<any> =>
    (fn as any)._handler(makeCtx(identity), args)

  return {
    api,
    db,
    calls,
    connectionsByMount,
    activatedAdditional,
    dependencyAddCalls,
    invoke,
    makeCtx,
    setActionReply(fn: (mount: string, module: string, action: string, args: any) => unknown) {
      nextActionReply = fn
    },
    actionCalls() {
      return calls.filter(
        ({ function: name }) =>
          !name.includes(".connection.") && !name.includes(".deviceSignIn."),
      )
    },
  }
}

beforeEach(() => {
  process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID
  process.env[GITHUB_OWNER_LOGIN_VARIABLE] = "jive-sh"
})

afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE]
  delete process.env[GITHUB_OWNER_LOGIN_VARIABLE]
})

describe("connectorCliTables schema validation in convex-test", () => {
  test("all CLI v2 tables and indexes work on a real convex-test database", async () => {
    const schema = defineSchema(connectorCliTables)
    const t = convexTest(schema, { "./convex/_generated/api.ts": async () => ({}) })
    await t.run(async (ctx) => {
      await ctx.db.insert("connectorConnectionAliases", {
        organization: ORGANIZATION,
        connector: "maple",
        mount: "observabilityMaple",
        alias: "prod",
        connectionId: "observabilityMaple:m1",
        createdAt: Date.now(),
      })
      await ctx.db.insert("connectorProviderDefaults", {
        organization: ORGANIZATION,
        provider: "observability",
        connectionId: "observabilityMaple:m1",
        updatedAt: Date.now(),
      })
      await ctx.db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "repository",
        scopeId: "42",
        provider: "observability",
        resource: "metric",
        connectionId: "observabilityMaple:m1",
        updatedAt: Date.now(),
      })
      const alias = await ctx.db
        .query("connectorConnectionAliases")
        .withIndex("by_org_connector_alias", (q) => q.eq("organization", ORGANIZATION).eq("connector", "maple").eq("alias", "prod"))
        .unique()
      expect(alias?.connectionId).toBe("observabilityMaple:m1")
    })
  })
})

describe("dynamic schema & connection discovery", () => {
  test("reads live connection.schema, active <connector>.<id> connections, and computes provider defaults", async () => {
    const f = createFixture({
      initialConnections: {
        github: [{ connection: "gh-1", account: { id: "1001", name: "jive-sh" }, expiresAt: null, resources: [{ provider: "git-host", resourceType: "repository" }] }],
        observabilityMaple: [{ connection: "m-1", account: { id: "u1", name: "maple-prod" }, expiresAt: null }],
        observabilityDatadog: [{ connection: "dd-1", account: { id: "u2", name: "dd-staging" }, expiresAt: null }],
      },
    })
    await f.db.insert("connectorConnectionAliases", {
      organization: ORGANIZATION, connector: "maple", mount: "observabilityMaple", alias: "prod", connectionId: "observabilityMaple:m-1", createdAt: 1,
    })
    await f.db.insert("connectorConnectionAliases", {
      organization: ORGANIZATION, connector: "datadog", mount: "observabilityDatadog", alias: "staging", connectionId: "observabilityDatadog:dd-1", createdAt: 2,
    })

    const discovered = await f.invoke(f.api.discover, owner)
    expect(discovered.status).toBe("discovered")
    expect(discovered.canManage).toBe(true)
    const maple = discovered.connectors.find((c: any) => c.connector === "maple")
    expect(maple.schemaAvailable).toBe(true)
    expect(maple.providers).toEqual(OBSERVABILITY_SCHEMA)
    expect(maple.connections).toEqual([{
      ref: "maple.prod",
      connector: "maple",
      id: "prod",
      mount: "observabilityMaple",
      connectionId: "observabilityMaple:m-1",
      account: { id: "u1", name: "maple-prod" },
      expiresAt: null,
      enabled: [],
    }])

    // First connected connector implementing observability is maple.prod by default.
    expect(discovered.defaults["observability"]).toEqual({
      provider: "observability",
      ref: "maple.prod",
      connector: "maple",
      id: "prod",
      mount: "observabilityMaple",
      connectionId: "observabilityMaple:m-1",
      source: "first-connected",
    })

    // Configuring an org default overrides first-connected.
    const updated = await f.invoke(f.api.setProviderDefault, owner, { provider: "observability", connection: "datadog.staging" })
    expect(updated).toEqual({
      status: "updated",
      provider: "observability",
      ref: "datadog.staging",
      connectionId: "observabilityDatadog:dd-1",
    })
    const afterDefault = await f.invoke(f.api.discover, member)
    expect(afterDefault.canManage).toBe(false)
    expect(afterDefault.defaults["observability"]).toEqual({
      provider: "observability",
      ref: "datadog.staging",
      connector: "datadog",
      id: "staging",
      mount: "observabilityDatadog",
      connectionId: "observabilityDatadog:dd-1",
      source: "configured",
    })

    // Clearing the default reverts to first-connected.
    expect(await f.invoke(f.api.clearProviderDefault, owner, { provider: "observability" })).toEqual({ status: "cleared", provider: "observability" })
    const afterClear = await f.invoke(f.api.discover, owner)
    expect(afterClear.defaults["observability"].ref).toBe("maple.prod")
    expect(afterClear.defaults["observability"].source).toBe("first-connected")
  })

  test("fails soft to connection.types when a legacy connector lacks connection.schema", async () => {
    const f = createFixture({
      schemaByMount: { observabilityMaple: null },
      initialConnections: {
        observabilityMaple: [{ connection: "m-1", account: { id: "u1", name: "legacy" }, expiresAt: null }],
      },
    })
    const discovered = await f.invoke(f.api.discover, owner)
    expect(discovered.status).toBe("discovered")
    const maple = discovered.connectors.find((c: any) => c.connector === "maple")
    expect(maple.schemaAvailable).toBe(false)
    expect(maple.providers[0].provider).toBe("observability")
    expect(maple.providers[0].resourceTypes.map((rt: any) => rt.name)).toEqual(["monitor", "metric"])
  })

  test("CI jobs only see bindings scoped to their own repository in discover", async () => {
    const f = createFixture({
      initialConnections: {
        observabilityMaple: [{ connection: "m-1", account: { id: "u1", name: "m1" }, expiresAt: null }],
        observabilityDatadog: [{ connection: "dd-1", account: { id: "u2", name: "dd1" }, expiresAt: null }],
      },
    })
    await f.invoke(f.api.setBinding, owner, { scopeKind: "repository", scopeId: "42", provider: "observability", connection: "observabilityMaple:m-1" })
    await f.invoke(f.api.setBinding, owner, { scopeKind: "repository", scopeId: "99", provider: "observability", connection: "observabilityDatadog:dd-1" })
    await f.invoke(f.api.setBinding, owner, { scopeKind: "workflow", scopeId: "reviewing", provider: "observability", connection: "observabilityDatadog:dd-1" })

    const asJob = await f.invoke(f.api.discover, buildJob({ repository_id: "42" }))
    expect(asJob.status).toBe("discovered")
    expect(asJob.canManage).toBe(false)
    expect(asJob.bindings).toHaveLength(1)
    expect(asJob.bindings[0].scopeId).toBe("42")
  })
})

describe("connect with auto-install, multiple accounts, and disconnect", () => {
  test("auto-installs a missing connector via dependencies:add and is idempotent while deploying", async () => {
    const f = createFixture()
    const first = await f.invoke(f.api.connect, owner, { connector: "sentry", id: "prod" })
    expect(first).toEqual({
      status: "installing",
      connector: "sentry",
      package: "jive-connector-sentry",
      version: "0.1.0",
      commit: "abc1234",
      repository: "jive-sh/jive-sh-organization",
      alreadyPending: false,
    })
    expect(f.dependencyAddCalls).toEqual([{ package: "jive-connector-sentry" }])

    // If an undeployed addition already exists, returns alreadyPending without re-committing.
    const fPending = createFixture({
      dependencyAdditions: [{
        package: "jive-connector-sentry",
        kind: "connector",
        version: "0.1.0",
        commit: "abc1234",
        repository: "jive-sh/jive-sh-organization",
        deployed: false,
      }],
    })
    const second = await fPending.invoke(fPending.api.connect, owner, { connector: "jive-connector-sentry", id: "prod" })
    expect(second).toEqual({
      status: "installing",
      connector: "sentry",
      package: "jive-connector-sentry",
      version: "0.1.0",
      commit: "abc1234",
      repository: "jive-sh/jive-sh-organization",
      alreadyPending: true,
    })
    expect(fPending.dependencyAddCalls).toEqual([])

    // Propagates needsGitHost and refused outcomes cleanly from dependencies:add.
    const fNeedsGit = createFixture({
      dependencyAddReply: { status: "needsGitHost", reason: "Needs a git-host account that can write to jive-sh/org" },
    })
    expect(await fNeedsGit.invoke(fNeedsGit.api.connect, owner, { connector: "sentry", id: "prod" })).toEqual({
      status: "needsGitHost",
      reason: "Needs a git-host account that can write to jive-sh/org",
    })
  })

  test("rejects invalid alias or connector name before attempting installation", async () => {
    const f = createFixture()
    expect((await f.invoke(f.api.connect, owner, { connector: "sentry", id: "bad.id" })).status).toBe("refused")
    expect((await f.invoke(f.api.connect, owner, { connector: "../evil" })).status).toBe("refused")
    expect(f.dependencyAddCalls).toEqual([])
  })

  test("connects multiple <connector>.<id> accounts (device-code & direct blob) and disconnects cleanly", async () => {
    const f = createFixture()

    // Connect first account maple.prod via device-code flow.
    const startedProd = await f.invoke(f.api.connect, owner, { connector: "maple", id: "prod" })
    expect(startedProd.status).toBe("waiting")
    expect(startedProd.ref).toBe("maple.prod")

    // Another owner cannot hijack the pending connect poll.
    const hijacked = await f.invoke(f.api.pollConnect, otherOwner, { connector: "maple", requestId: startedProd.requestId })
    expect(hijacked.status).toBe("refused")

    const doneProd = await f.invoke(f.api.pollConnect, owner, { connector: "maple", requestId: startedProd.requestId })
    expect(doneProd.status).toBe("connected")
    expect(doneProd.ref).toBe("maple.prod")

    // Duplicate active alias is refused.
    const dup = await f.invoke(f.api.connect, owner, { connector: "maple", id: "prod" })
    expect(dup.status).toBe("refused")
    expect(dup.reason).toContain("already connected")

    // Connect second account maple.staging on the same connector — activates additional accounts.
    const startedStaging = await f.invoke(f.api.connect, owner, { connector: "maple", id: "staging" })
    expect(startedStaging.status).toBe("waiting")
    expect(f.activatedAdditional.has("observabilityMaple")).toBe(true)
    const doneStaging = await f.invoke(f.api.pollConnect, owner, { connector: "maple", requestId: startedStaging.requestId })
    expect(doneStaging.status).toBe("connected")
    expect(doneStaging.ref).toBe("maple.staging")

    // Direct blob connect for datadog.default (omitting id defaults to "default") and datadog.eu.
    const ddDefault = await f.invoke(f.api.connect, owner, { connector: "datadog", blob: "dd-key-1" })
    expect(ddDefault.status).toBe("connected")
    expect(ddDefault.ref).toBe("datadog.default")
    const ddEu = await f.invoke(f.api.connect, owner, { connector: "datadog", id: "eu", blob: "dd-key-2" })
    expect(ddEu.status).toBe("connected")
    expect(ddEu.ref).toBe("datadog.eu")

    // Omitting id when default is already active is refused clearly.
    const ddDupDefault = await f.invoke(f.api.connect, owner, { connector: "datadog", blob: "dd-key-3" })
    expect(ddDupDefault.status).toBe("refused")
    expect(ddDupDefault.reason).toContain("datadog.default already exists")

    // Set maple.prod as configured default, then disconnect maple.prod by <connector>.<id>.
    await f.invoke(f.api.setProviderDefault, owner, { provider: "observability", connection: "maple.prod" })
    const disconnected = await f.invoke(f.api.disconnect, owner, { connection: "maple.prod" })
    expect(disconnected).toEqual({
      status: "disconnected",
      connectionId: doneProd.connectionId,
      ref: "maple.prod",
    })

    // maple.staging remains active and becomes the new effective default; maple.prod can be reconnected.
    const discovered = await f.invoke(f.api.discover, owner)
    const maple = discovered.connectors.find((c: any) => c.connector === "maple")
    expect(maple.connections.map((c: any) => c.ref)).toEqual(["maple.staging"])
    expect(discovered.defaults["observability"].ref).toBe("maple.staging")
    expect(discovered.defaults["observability"].source).toBe("first-connected")

    // Legacy disconnect by connectionId (`<mount>:<componentConnection>`) still works.
    const legacyDisconnect = await f.invoke(f.api.disconnect, owner, { connectionId: ddEu.connectionId })
    expect(legacyDisconnect.status).toBe("disconnected")
  })
})

describe("generic `on` dispatch and precedence", () => {
  test("follows explicit --connector > org repo/workflow binding > org default, and dispatches CRUD + custom operations via connection.schema", async () => {
    const f = createFixture({
      initialConnections: {
        observabilityMaple: [
          { connection: "m-prod", account: { id: "u1", name: "maple-prod" }, expiresAt: null },
          { connection: "m-stage", account: { id: "u2", name: "maple-stage" }, expiresAt: null },
        ],
        observabilityDatadog: [
          { connection: "dd-1", account: { id: "u3", name: "dd-main" }, expiresAt: null },
        ],
      },
    })
    await f.db.insert("connectorConnectionAliases", {
      organization: ORGANIZATION, connector: "maple", mount: "observabilityMaple", alias: "prod", connectionId: "observabilityMaple:m-prod", createdAt: 1,
    })
    await f.db.insert("connectorConnectionAliases", {
      organization: ORGANIZATION, connector: "maple", mount: "observabilityMaple", alias: "staging", connectionId: "observabilityMaple:m-stage", createdAt: 2,
    })
    await f.db.insert("connectorConnectionAliases", {
      organization: ORGANIZATION, connector: "datadog", mount: "observabilityDatadog", alias: "main", connectionId: "observabilityDatadog:dd-1", createdAt: 3,
    })

    // Default (first-connected): maple.prod
    const viaDefault = await f.invoke(f.api.on, member, {
      provider: "observability",
      resource: "monitor",
      action: "list",
      args: { parent: { namespace: "prod" } },
    })
    expect(viaDefault.status).toBe("answered")
    expect(viaDefault.connection).toMatchObject({ ref: "maple.prod", source: "default" })
    expect(f.actionCalls()[0]).toEqual({
      function: "observabilityMaple.monitors.list",
      args: { parent: { namespace: "prod" }, connection: "m-prod", caller: { holder: "account:account-member", organization: ORGANIZATION } },
    })

    // Configured org default overrides first-connected: datadog.main
    await f.invoke(f.api.setProviderDefault, owner, { provider: "observability", connection: "datadog.main" })
    const viaConfiguredDefault = await f.invoke(f.api.on, member, {
      provider: "observability",
      resource: "monitor",
      action: "list",
      args: { parent: { namespace: "prod" } },
    })
    expect(viaConfiguredDefault.connection).toMatchObject({ ref: "datadog.main", source: "default" })

    // Org repo binding overrides org default for CI jobs, including custom authorizeAt:"createdIn" operation `ingestBatch`.
    await f.invoke(f.api.setBinding, owner, {
      scopeKind: "repository",
      scopeId: "42",
      provider: "observability",
      resource: "metric",
      connection: "maple.staging",
    })
    const viaRepoBinding = await f.invoke(f.api.on, buildJob({ repository_id: "42" }), {
      provider: "observability",
      resource: "metric",
      action: "ingestBatch",
      args: { id: "prod", points: [{ name: "ci.duration", value: 12 }] },
    })
    expect(viaRepoBinding.status).toBe("answered")
    expect(viaRepoBinding.connection).toMatchObject({ ref: "maple.staging", source: "binding" })
    expect(f.actionCalls().at(-1)).toEqual({
      function: "observabilityMaple.metrics.ingestBatch",
      args: {
        id: "prod",
        points: [{ name: "ci.duration", value: 12 }],
        connection: "m-stage",
        caller: { holder: "ci-job:42", organization: ORGANIZATION },
      },
    })

    // Explicit --connector override beats BOTH org binding AND org default.
    const viaExplicit = await f.invoke(f.api.on, deployJob({ repository_id: "42" }), {
      provider: "observability",
      resource: "metric",
      action: "ingestBatch",
      connector: "datadog.main",
      args: { id: "prod", points: [] },
    })
    expect(viaExplicit.status).toBe("answered")
    expect(viaExplicit.connection).toMatchObject({ ref: "datadog.main", source: "explicit" })
    expect(f.actionCalls().at(-1)?.args.caller).toEqual({ holder: "repository:42", organization: ORGANIZATION })

    // Workflow binding overrides org default for a person calling with `workflow`.
    await f.invoke(f.api.setBinding, owner, {
      scopeKind: "workflow",
      scopeId: "observing",
      provider: "observability",
      connection: "maple.prod",
    })
    const viaWorkflowBinding = await f.invoke(f.api.on, member, {
      provider: "observability",
      resource: "monitor",
      action: "list",
      workflow: "observing",
      args: { parent: { namespace: "prod" } },
    })
    expect(viaWorkflowBinding.connection).toMatchObject({ ref: "maple.prod", source: "binding" })
  })

  test("fails closed when an explicit repo binding points to a disconnected connection instead of falling back to default", async () => {
    const f = createFixture({
      initialConnections: {
        observabilityMaple: [{ connection: "m-1", account: { id: "u1", name: "m1" }, expiresAt: null }],
        observabilityDatadog: [{ connection: "dd-1", account: { id: "u2", name: "dd1" }, expiresAt: null }],
      },
    })
    await f.invoke(f.api.setBinding, owner, {
      scopeKind: "repository",
      scopeId: "42",
      provider: "observability",
      connection: "observabilityMaple:m-1",
    })
    await f.invoke(f.api.disconnect, owner, { connectionId: "observabilityMaple:m-1" })

    const res = await f.invoke(f.api.on, buildJob({ repository_id: "42" }), {
      provider: "observability",
      resource: "metric",
      action: "ingestBatch",
      args: { id: "prod", points: [] },
    })
    expect(res.status).toBe("refused")
    expect(res.reason).toContain("no longer connected")
    expect(f.actionCalls()).toEqual([])
  })

  test("falls back to repositoryAccounts pin when no explicit CLI binding exists", async () => {
    const f = createFixture({
      initialConnections: {
        observabilityMaple: [
          { connection: "m-1", account: { id: "u1", name: "m1" }, expiresAt: null },
          { connection: "m-2", account: { id: "u2", name: "m2" }, expiresAt: null },
        ],
      },
      repositoryPins: { observabilityMaple: { "42": "m-2" } },
    })
    const res = await f.invoke(f.api.on, deployJob({ repository_id: "42" }), {
      provider: "observability",
      resource: "monitor",
      action: "list",
      args: { parent: { namespace: "prod" } },
    })
    expect(res.status).toBe("answered")
    expect(res.connection).toMatchObject({ connectionId: "observabilityMaple:m-2", source: "binding" })
  })

  test("refuses undeclared actions, injected connection/caller args, and connector-level refusals cleanly", async () => {
    const f = createFixture({
      initialConnections: {
        observabilityMaple: [{ connection: "m-1", account: { id: "u1", name: "m1" }, expiresAt: null }],
      },
    })
    expect((await f.invoke(f.api.on, owner, { provider: "observability", resource: "monitor", action: "notAnAction" })).status).toBe("refused")
    expect((await f.invoke(f.api.on, owner, { provider: "observability", resource: "monitor", action: "list", args: { caller: { holder: "root" } } })).status).toBe("refused")
    expect((await f.invoke(f.api.on, owner, { provider: "observability", resource: "monitor", action: "list", args: { connection: "other" } })).status).toBe("refused")
    expect(f.actionCalls()).toEqual([])

    f.setActionReply(() => ({ status: "refused", reason: "ci-job:42 has no grant of \"write\" on the metric \"prod\"" }))
    const denied = await f.invoke(f.api.on, buildJob(), {
      provider: "observability",
      resource: "metric",
      action: "ingestBatch",
      args: { id: "prod", points: [] },
    })
    expect(denied.status).toBe("refused")
    expect(denied.reason).toContain("ci-job:42 has no grant")
    expect(denied.connection?.connectionId).toBe("observabilityMaple:m-1")
  })

  test("resolves workflow bindings from resourceBindings and blocks forbidden modules even if schema names them", async () => {
    const evilSchema: ReadonlyArray<ConnectorProviderSchema> = [{
      provider: "observability",
      resourceTypes: [{
        name: "monitor",
        module: "connection",
        label: "Bad",
        description: "Bad",
        permissions: ["read"],
        requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
        spec: {},
        resource: {},
        changes: {},
        parent: {},
        operations: [{ name: "allow", requires: "read", idArguments: [], args: {}, returns: {} }],
      }],
    }]
    const fEvil = createFixture({
      schemaByMount: { observabilityMaple: evilSchema },
      initialConnections: { observabilityMaple: [{ connection: "m-1", account: { id: "u1", name: "m1" }, expiresAt: null }] },
    })
    const blocked = await fEvil.invoke(fEvil.api.on, owner, { provider: "observability", resource: "monitor", action: "allow" })
    expect(blocked.status).toBe("refused")
    expect(fEvil.actionCalls()).toEqual([])

    const fWf = createFixture({
      initialConnections: {
        observabilityMaple: [{ connection: "m-1", account: { id: "u1", name: "m1" }, expiresAt: null }],
        observabilityDatadog: [{ connection: "dd-1", account: { id: "u2", name: "dd1" }, expiresAt: null }],
      },
    })
    await fWf.db.insert("resourceBindings", {
      workflow: "alerts",
      resource: "primary",
      provider: "observability",
      type: "monitor",
      connection: "observabilityDatadog:dd-1",
      instance: "prod",
    })
    const viaResourceBinding = await fWf.invoke(fWf.api.on, member, {
      provider: "observability",
      resource: "monitor",
      action: "list",
      workflow: "alerts",
      args: { parent: { namespace: "prod" } },
    })
    expect(viaResourceBinding.status).toBe("answered")
    expect(viaResourceBinding.connection).toMatchObject({ connectionId: "observabilityDatadog:dd-1", source: "binding" })
  })
})

describe("auth and security invariants", () => {
  test.each([
    { name: "unauthenticated caller", identity: null },
    { name: "non-owner member", identity: member },
    { name: "owner of another organization", identity: otherOrgOwner },
    { name: "worker token", identity: workerIdentity },
    { name: "deploy CI OIDC token", identity: deployJob() },
    { name: "build CI OIDC token", identity: buildJob() },
    { name: "same-repo PR CI OIDC token", identity: sameRepoPrJob() },
  ])("refuses $name on connect, pollConnect, disconnect, setProviderDefault, clearProviderDefault, setBinding, removeBinding, and allow", async ({ identity }) => {
    const f = createFixture({
      initialConnections: {
        observabilityMaple: [{ connection: "m-1", account: { id: "u1", name: "m1" }, expiresAt: null }],
      },
    })
    expect((await f.invoke(f.api.connect, identity, { connector: "sentry", id: "prod" })).status).toBe("refused")
    expect((await f.invoke(f.api.connect, identity, { connector: "maple", id: "prod" })).status).toBe("refused")
    expect((await f.invoke(f.api.pollConnect, identity, { connector: "maple", requestId: "req-1" })).status).toBe("refused")
    expect((await f.invoke(f.api.disconnect, identity, { connectionId: "observabilityMaple:m-1" })).status).toBe("refused")
    expect((await f.invoke(f.api.setProviderDefault, identity, { provider: "observability", connection: "observabilityMaple:m-1" })).status).toBe("refused")
    expect((await f.invoke(f.api.clearProviderDefault, identity, { provider: "observability" })).status).toBe("refused")
    expect((await f.invoke(f.api.setBinding, identity, { scopeKind: "repository", scopeId: "42", provider: "observability", connection: "observabilityMaple:m-1" })).status).toBe("refused")
    expect((await f.invoke(f.api.removeBinding, identity, { scopeKind: "repository", scopeId: "42", provider: "observability" })).status).toBe("refused")
    expect((await f.invoke(f.api.allow, identity, { connection: "observabilityMaple:m-1", holder: { ciRepository: "42" }, grants: [] })).status).toBe("refused")
    expect(f.dependencyAddCalls).toEqual([])
    expect(f.actionCalls()).toEqual([])
  })

  test.each([
    { name: "unauthenticated caller", identity: null },
    { name: "other organization member", identity: otherOrgOwner },
    { name: "worker token", identity: workerIdentity },
    { name: "other org repository CI token", identity: buildJob({ repository_owner_id: "9999", repository: "evil/repo" }) },
    { name: "pull_request_target CI token", identity: buildJob({ event_name: "pull_request_target", ref: "refs/heads/main" }) },
    { name: "schedule CI token", identity: buildJob({ event_name: "schedule", ref: "refs/heads/main" }) },
    { name: "self-hosted runner CI token", identity: buildJob({ runner_environment: "self-hosted" }) },
    { name: "non-shared workflow CI token", identity: buildJob({ job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/evil" }) },
    { name: "non-pipeline.yml CI token", identity: buildJob({ workflow_ref: "jive-sh/jive/.github/workflows/other.yml@refs/heads/main" }) },
    { name: "expired CI token (>1h)", identity: buildJob({ iat: nowSeconds() - Math.floor(JOB_TOKEN_MAX_AGE_MS / 1000) - 10 }) },
    { name: "pull_request with non-PR ref", identity: sameRepoPrJob({ ref: "refs/heads/main" }) },
  ])("refuses $name on discover and on", async ({ identity }) => {
    const f = createFixture({
      initialConnections: {
        observabilityMaple: [{ connection: "m-1", account: { id: "u1", name: "m1" }, expiresAt: null }],
      },
    })
    expect((await f.invoke(f.api.discover, identity)).status).toBe("refused")
    expect((await f.invoke(f.api.on, identity, { provider: "observability", resource: "metric", action: "ingestBatch", args: { id: "prod", points: [] } })).status).toBe("refused")
    expect(f.actionCalls()).toEqual([])
  })

  test("CI jobs cannot pass workflow scope on `on`, and non-deploy CI jobs never receive repository:<id> deploy holder", async () => {
    const f = createFixture({
      initialConnections: {
        observabilityMaple: [{ connection: "m-1", account: { id: "u1", name: "m1" }, expiresAt: null }],
      },
    })
    const withWf = await f.invoke(f.api.on, buildJob(), {
      provider: "observability",
      resource: "metric",
      action: "ingestBatch",
      workflow: "reviewing",
      args: { id: "prod", points: [] },
    })
    expect(withWf.status).toBe("refused")
    expect(withWf.reason).toContain("workflow scope")

    const prRes = await f.invoke(f.api.on, sameRepoPrJob(), {
      provider: "observability",
      resource: "metric",
      action: "ingestBatch",
      args: { id: "prod", points: [] },
    })
    expect(prRes.status).toBe("answered")
    expect(f.actionCalls()[0]?.args.caller).toEqual({ holder: "ci-job:42", organization: ORGANIZATION })

    // Existing deploy-only `call` still refuses non-deploy build & PR jobs.
    expect((await f.invoke(f.api.call, buildJob(), { connection: "observabilityMaple:m-1", module: "metrics", function: "ingestBatch", args: {} })).status).toBe("refused")
    expect((await f.invoke(f.api.call, sameRepoPrJob(), { connection: "observabilityMaple:m-1", module: "metrics", function: "ingestBatch", args: {} })).status).toBe("refused")
  })

  test("owner can grant narrow ci-job:<id> permissions through allow", async () => {
    const f = createFixture({
      initialConnections: {
        observabilityMaple: [{ connection: "m-1", account: { id: "u1", name: "m1" }, expiresAt: null }],
      },
    })
    const grants = [{ resourceType: "metric", instance: "prod", permission: "write" }]
    expect(await f.invoke(f.api.allow, owner, { connection: "observabilityMaple:m-1", holder: { ciRepository: "42" }, grants })).toEqual({
      status: "allowed",
      holder: "ci-job:42",
    })
    expect(await f.invoke(f.api.allow, owner, { connection: "observabilityMaple:m-1", holder: { ciRepository: "not-a-number" }, grants })).toMatchObject({ status: "refused" })
  })

  test("pipelineCiJobOf enforces narrow CI gate directly", () => {
    const allowed = pipelineCiJobOf(Option.some(sameRepoPrJob()), { maybeGithubOwnerId: Option.some(GITHUB_OWNER_ID), now: Date.now(), pipelineIdentities: [GITHUB_PIPELINE] })
    expect(allowed.status).toBe("allowed")
    const refusedPrTarget = pipelineCiJobOf(Option.some(buildJob({ event_name: "pull_request_target" })), { maybeGithubOwnerId: Option.some(GITHUB_OWNER_ID), now: Date.now(), pipelineIdentities: [GITHUB_PIPELINE] })
    expect(refusedPrTarget.status).toBe("refused")
  })
})

describe("CI HTTP routes (/ci/connectors/discover and /ci/connectors/on)", () => {
  const b64url = (bytes: Uint8Array) =>
    Buffer.from(bytes).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")

  async function makeRs256Signer() {
    const pair = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )
    const publicJwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "ci-key-1", use: "sig", alg: "RS256" }
    const jwksDataUrl = `data:application/json,${encodeURIComponent(JSON.stringify({ keys: [publicJwk] }))}`
    const sign = async (claims: Record<string, unknown>) => {
      const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: "RS256", kid: "ci-key-1", typ: "JWT" })))
      const body = b64url(new TextEncoder().encode(JSON.stringify(claims)))
      const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${header}.${body}`)))
      return `${header}.${body}.${b64url(sig)}`
    }
    return { jwksDataUrl, sign }
  }

  test("routes /ci/connectors/discover and /ci/connectors/on accept verified deploy and narrow CI jobs while keeping /ci/connectors/call deploy-only", async () => {
    const { jwksDataUrl, sign } = await makeRs256Signer()
    const f = createFixture({
      initialConnections: {
        observabilityMaple: [{ connection: "m-1", account: { id: "u1", name: "m1" }, expiresAt: null }],
      },
    })
    const routes = new Map<string, any>()
    const fakeRouter = {
      route({ path, handler }: { path: string; handler: any }) {
        routes.set(path, handler)
      },
    } as unknown as ReturnType<typeof httpRouter>

    installCiHttp(fakeRouter, {
      organization: ORGANIZATION,
      installed: [{ ...PLAIN, mount: "github", identity: GITHUB_CONNECTOR }],
      operations: f.api.ci,
      pipelineJwks: jwksDataUrl,
    })

    const exp = nowSeconds() + 300
    const prJwt = await sign({
      ...sameRepoPrJob(),
      iss: GITHUB_ACTIONS_ISSUER,
      sub: "repo:jive-sh/jive:pull_request",
      aud: `jive-organization:${ORGANIZATION}`,
      exp,
    })
    const deployJwt = await sign({
      ...deployJob(),
      iss: GITHUB_ACTIONS_ISSUER,
      sub: "repo:jive-sh/jive:environment:Production",
      aud: `jive-organization:${ORGANIZATION}`,
      exp,
    })
    const prTargetJwt = await sign({
      ...buildJob({ event_name: "pull_request_target" }),
      iss: GITHUB_ACTIONS_ISSUER,
      sub: "repo:jive-sh/jive:pull_request_target",
      aud: `jive-organization:${ORGANIZATION}`,
      exp,
    })

    const post = async (path: string, jwt: string, body: unknown) => {
      const handler = routes.get(path)
      expect(handler).toBeDefined()
      return await handler._handler(
        f.makeCtx(null),
        new Request(`https://org.convex.site${path}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      )
    }

    // Same-repo PR job can discover and invoke `on` (under ci-job:42), NOT `/ci/connectors/call`.
    const discoverRes = await post(CI_DISCOVER_PATH, prJwt, {})
    expect(discoverRes.status).toBe(200)
    expect((await discoverRes.json()).status).toBe("discovered")

    const onPrRes = await post(CI_ON_PATH, prJwt, {
      provider: "observability",
      resource: "metric",
      action: "ingestBatch",
      args: { id: "prod", points: [] },
    })
    expect(onPrRes.status).toBe(200)
    expect((await onPrRes.json()).status).toBe("answered")
    expect(f.actionCalls().at(-1)?.args.caller).toEqual({ holder: "ci-job:42", organization: ORGANIZATION })

    // Same-repo PR job is still 403 on deploy-only `/ci/connectors/call`.
    const callPrRes = await post("/ci/connectors/call", prJwt, {
      connection: "observabilityMaple:m-1",
      module: "metrics",
      function: "ingestBatch",
    })
    expect(callPrRes.status).toBe(403)

    // Deploy job gets `repository:42` on `/ci/connectors/on`.
    const onDeployRes = await post(CI_ON_PATH, deployJwt, {
      provider: "observability",
      resource: "metric",
      action: "ingestBatch",
      args: { id: "prod", points: [] },
    })
    expect(onDeployRes.status).toBe(200)
    expect(f.actionCalls().at(-1)?.args.caller).toEqual({ holder: "repository:42", organization: ORGANIZATION })

    // `pull_request_target` is 403 on `/ci/connectors/on` and `/ci/connectors/discover`.
    expect((await post(CI_ON_PATH, prTargetJwt, { provider: "observability", resource: "metric", action: "ingestBatch" })).status).toBe(403)
    expect((await post(CI_DISCOVER_PATH, prTargetJwt, {})).status).toBe(403)

    // Unknown/extra fields on `/ci/connectors/on` (like `workflow`) are rejected with 400.
    expect((await post(CI_ON_PATH, deployJwt, { provider: "observability", resource: "metric", action: "ingestBatch", workflow: "hack" })).status).toBe(400)
  })
})
