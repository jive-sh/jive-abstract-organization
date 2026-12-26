import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { getFunctionName, httpRouter } from "convex/server"
import { Option } from "effect"
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE, JOB_TOKEN_MAX_AGE_MS, pipelineCiJobOf } from "../app/ci-gate/claims"
import { installCiHttp } from "../app/ci-gate/http"
import { CI_DISCOVER_PATH, CI_ON_PATH, type ConnectorProviderSchema } from "../app/connectors/cli-tables"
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

describe("connect with auto-install, multiple accounts, and disconnect", () => {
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
})
