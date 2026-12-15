import { afterEach, beforeEach, expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { componentsGeneric, defineSchema, makeFunctionReference } from "convex/server"
import { Effect, Redacted } from "effect"
import { connectionTables, defineConnector, defineProvider, type ConnectorSystem, type ProviderDefinition } from "jive-abstract-connector"
import { gitHost, type GitHostComponentApi } from "jive-abstract-resource-provider-git-host"
import { GITHUB_OWNER_ID_VARIABLE, SHARED_PIPELINE_WORKFLOW_REF } from "../app/ci-gate/claims"
import { repositoryAccountFunctions, repositoryAccountTables } from "../app/connectors/repository-accounts"
import { SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE } from "../app/dependencies/source-repository"
import type { NamedResourceRegistration } from "../app/named-resources/directory"
import { namedResourceFunctions, type NamedResourceAuthority } from "../app/named-resources/functions"
import { resourceOperatorFunctions } from "../app/named-resources/operator"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { workflowFunctions } from "../app/workflows/functions"
import { resourceTables } from "../app/workflows/resources"
import { newConnectionKey } from "../src/deploy/convex-deployer"
import { GITHUB_ACTIONS_ISSUER, WITH_GITHUB } from "./github-pipeline"
import { timedWithResource } from "./sub-workflows/definitions"

const organization = "acme"
const organizationId = "organization-1"
const member = { issuer: WORKER_ISSUER, subject: "person", role: "member" as const, organization }
const pin = { immutableId: "42", ownerImmutableId: "17" }
const target = { provider: gitHost.kind, name: "site" }
const get = { ...target, operation: "get" }
const source = { workflow: timedWithResource.name, resource: "source" }
const registration = { ...target, type: "repository", source, repository: pin }
const instance = "team/web"
const read = { resourceType: "repository", instance, permission: "read" }
const identity = { id: instance, organization: "Team", name: "Web", ...pin }
const found = { status: "found", resource: identity }
const refused = { status: "refused", reason: "The named resource operation is unavailable." }
const index = makeFunctionReference<"action">("named:index")
const call = makeFunctionReference<"action">("named:call")
const authority: NamedResourceAuthority = {
  currentMember: async () => ({ organization, organizationId, role: member.role, account: member.subject, expiresAt: Date.now() + 60_000 }),
}
const variables = ["CONNECTION_KEY", GITHUB_OWNER_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE, SOURCE_REPOSITORY_ID_VARIABLE]
let before: Record<string, string | undefined>

beforeEach(() => {
  before = Object.fromEntries(variables.map((key) => [key, process.env[key]]))
  // An inherited source repository would be checked against this fixture's owner ID.
  delete process.env[SOURCE_REPOSITORY_VARIABLE]
  delete process.env[SOURCE_REPOSITORY_ID_VARIABLE]
  process.env.CONNECTION_KEY = Redacted.value(newConnectionKey())
  process.env[GITHUB_OWNER_ID_VARIABLE] = pin.ownerImmutableId
})
afterEach(() => {
  for (const [key, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

// The real binding query and connector gate run in convex-test. Only the external host and session issuer are fakes.
async function fixture(options: {
  registrations?: ReadonlyArray<NamedResourceRegistration>
  providers?: ReadonlyArray<ProviderDefinition>
  authority?: NamedResourceAuthority | null
  reach?: string[]
  onRead?: () => void
} = {}) {
  const state = {
    resource: { ...identity, protected: true, visibility: "private" as const, defaultBranch: "main", url: "https://example.test/private" },
    reads: [] as Array<{ holder: string; organization: string; id: string }>,
    pinnedRefusals: [] as Array<{ holder: string; id: string; immutableIds: readonly string[] }>,
    unexpectedCalls: 0,
  }
  const providers = [defineProvider({
    kind: gitHost.kind, resourceTypes: { repository: { ...gitHost.resourceTypes.repository, operations: {} } },
  })] as const
  const unused = () => {
    state.unexpectedCalls++
    return Effect.die("Unexpected system call")
  }
  const system: ConnectorSystem<typeof providers, string> = {
    system: "github", legacyResources: [{ provider: target.provider, resourceType: registration.type }], refusals: {},
    tokenOf: (blob) => blob, secretsOf: (secret) => [secret],
    credentialFor: () => ({ request: { scopes: [], parameters: {} }, warning: "" }),
    exchange: ({ requested }) => Effect.succeed({
      credential: { blob: "sealed-fixture-only", refreshable: false, expiresAt: null },
      account: { id: "account", name: "private-label" }, covers: requested,
    }),
    end: unused, refresh: unused, issue: unused,
    resources: {
      repository: {
        // Model a host that can only read by name and cannot verify a pinned grant.
        get: ({ id, caller, immutableIds }) => Effect.gen(function* () {
          if (immutableIds !== null) {
            state.pinnedRefusals.push({ id, holder: caller.holder, immutableIds })
            return yield* Effect.fail({ _tag: "SystemFailure" as const, message: "The fixture cannot use pinned grants for by-name reads" })
          }
          state.reads.push({ id, ...caller })
          options.onRead?.()
          return { status: "found" as const, resource: state.resource }
        }),
        create: unused, list: unused, update: unused, remove: unused,
      },
    },
  }
  const connector = defineConnector({ providers, system })
  const components: Readonly<Record<string, object>> = componentsGeneric()
  const config = { components, organization, installed: WITH_GITHUB }
  const repositoryAccounts = repositoryAccountFunctions({ ...config, module: "connectors", additionalAccountMounts: ["github"] })
  const named = namedResourceFunctions({
    ...config, module: "named", organizationId, repositoryAccounts,
    providers: options.providers ?? [gitHost], registrations: options.registrations ?? [registration],
    authority: options.authority === null ? undefined : options.authority ?? authority,
  })
  const workflows = workflowFunctions({
    workflowNames: [source.workflow], workflows: [timedWithResource], components, connectors: config,
  })
  const registrations: NamedResourceRegistration[] = []
  const configuration = { name: organization, repositories: [{ host: "github.com", id: instance, ...pin }] }
  const mounted = resourceOperatorFunctions({
    ...config, module: "namedResources", organizationId, registrations, configuration, providers: [gitHost],
    authority: options.authority === null ? undefined : options.authority ?? authority,
  })
  const app = convexTest(defineSchema({ ...resourceTables, ...repositoryAccountTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/workflows.ts": async () => workflows,
    "./convex/named.ts": async () => named,
    "./convex/namedResources.ts": async () => mounted,
  })
  app.registerComponent("github", defineSchema(connectionTables), {
    "./github/_generated/api.ts": async () => ({}),
    "./github/connection.ts": async () => connector.connection,
    "./github/repositories.ts": async () => connector.resourceType("repository"),
  })
  const host = components.github as GitHostComponentApi
  const connected = await app.action(host.connection.connect, {
    organization, reach: options.reach ?? ["team"], blob: "fixture-sign-in",
    requested: [{ provider: target.provider, resourceType: registration.type }],
  })
  if (connected.status !== "connected") throw new Error("The fixture connection failed")
  const connection = `github:${connected.connection}`
  const row = { ...source, provider: target.provider, type: registration.type, connection, instance }
  const rowId = await app.run((ctx) => ctx.db.insert("resourceBindings", row))
  const person = app.withIdentity(member)
  const setFixtureGrants = (grants: Array<typeof read & { immutableId?: string }>, holder = "account:person") =>
    app.mutation(host.connection.allow, { connection: connected.connection, holder, organization, grants })
  return { app, person, state, connection, row, rowId, setFixtureGrants, registrations, configuration }
}

const operatorIndex = makeFunctionReference<"action">("namedResources:index")
const operatorCall = makeFunctionReference<"action">("namedResources:call")
const indexRequest = { request: { _tag: "Index" } }
const getRequest = { request: { _tag: "GetRepository", ...target } }
const denied = { status: "refused" }
const empty = { status: "ok", value: { organization, bindings: [], groups: { categories: [] } } }

test("the mounted index refuses conflicting owner names even without published bindings", async () => {
  const { person, state } = await fixture()
  process.env[SOURCE_REPOSITORY_ID_VARIABLE] = "1000"
  process.env[SOURCE_REPOSITORY_VARIABLE] = "acme/infra"
  expect(await person.action(operatorIndex, indexRequest)).toEqual(denied)
  process.env[SOURCE_REPOSITORY_VARIABLE] = "team/infra"
  expect(await person.action(operatorIndex, indexRequest)).toEqual(empty)
  expect(state.reads).toEqual([])
})

test("only explicitly published connections appear, and the mounted read checks the caller's grant and both host IDs", async () => {
  const { person, connection, registrations, configuration, state, setFixtureGrants, app, rowId } = await fixture()
  await setFixtureGrants([read], "workflow:" + source.workflow)
  expect(await person.action(operatorIndex, indexRequest)).toEqual(empty)
  expect(await person.action(operatorCall, getRequest)).toEqual(denied)
  await app.run((ctx) => ctx.db.delete(rowId))
  const declared = { ...target, type: "repository", instance, connection, host: "github.com" }
  registrations.push(declared)
  expect(await person.action(operatorIndex, indexRequest)).toMatchObject({
    status: "ok", value: { bindings: [{ ...target, type: "repository", instance, connection, repository: pin }] },
  })
  expect(await person.action(operatorCall, getRequest)).toEqual(denied)
  expect(state.reads).toEqual([])
  await setFixtureGrants([read])
  state.resource.url = "https://github.com/Team/Web"
  expect(await person.action(operatorCall, getRequest)).toEqual({ status: "ok", value: identity })
  const valid = state.resource
  for (const change of [{ immutableId: "43" }, { ownerImmutableId: "18" }, { url: "https://elsewhere.test/team/web" }]) {
    state.resource = { ...valid, ...change }
    expect(await person.action(operatorCall, getRequest)).toEqual(denied)
  }
  state.resource = valid
  await setFixtureGrants([])
  expect(await person.action(operatorCall, getRequest)).toEqual(denied)
  await setFixtureGrants([read])
  registrations[0] = { ...declared, connection: "github:missing" }
  expect(await person.action(operatorCall, getRequest)).toEqual(denied)
  registrations[0] = declared
  configuration.repositories.length = 0
  expect(await person.action(operatorIndex, indexRequest)).toEqual(empty)
  expect(await person.action(operatorCall, getRequest)).toEqual(denied)
  expect(state.reads).toHaveLength(4)
})

test("probes check current membership twice without executing a resource or accepting an impersonated caller", async () => {
  let checks = 0
  const { app, person, state } = await fixture({
    authority: { currentMember: async (request) => ++checks === 4 ? null : authority.currentMember(request) },
  })
  const probe = { request: { _tag: "Support", operation: "GetRepository" } }
  expect(await person.action(operatorCall, probe)).toEqual({ status: "supported", version: 1, operation: "GetRepository" })
  expect(await person.action(operatorCall, probe)).toEqual(denied)
  expect(checks).toBe(4)
  expect(await person.action(operatorIndex, probe)).toEqual({ status: "unsupported" })
  expect(await person.action(operatorCall, { request: { ...getRequest.request, connection: "github:other" } })).toEqual(denied)
  expect(await person.action(operatorCall, { request: { ...probe.request, caller: "owner" } })).toEqual(denied)
  for (const change of [{ organization: "other" }, { role: "owner" }, { device: "worker" }, { organizationId: "other" }]) {
    expect(await app.withIdentity({ ...member, ...change }).action(operatorCall, probe)).toEqual(denied)
  }
  const absent = await fixture({ authority: null })
  expect(await absent.person.action(operatorCall, probe)).toEqual({ status: "unsupported" })
  expect(state.reads).toEqual([])
})

test("only an explicit organization name appears, with the CLI's strict binding and enabled-connection projection", async () => {
  const { person, state, connection } = await fixture()
  expect(await person.action(index, {})).toEqual({
    organization,
    bindings: [{ ...target, type: "repository", connection, instance, repository: pin }],
    groups: { categories: [{ kind: target.provider, connectors: [{
      mount: "github", resourceTypes: ["repository"],
      connections: [{ connectionId: connection, enabled: [{ provider: target.provider, resourceType: "repository" }] }],
    }] }] },
  })
  expect(await person.action(call, { ...get, name: source.resource })).toEqual(refused)
  expect(state.reads).toEqual([])
})

test("reach, workflow permissions and grants for another instance or operation never authorize the member", async () => {
  const { person, setFixtureGrants, state } = await fixture({ reach: ["*"] })
  await setFixtureGrants([read], `workflow:${source.workflow}`)
  for (const grants of [[], [{ ...read, instance: "team/other" }], [{ ...read, permission: "administer" }]]) {
    await setFixtureGrants(grants)
    expect(await person.action(call, get)).toEqual(refused)
  }
  expect(state.reads).toEqual([])
  await setFixtureGrants([read])
  expect(await person.action(call, get)).toEqual(found)
  await setFixtureGrants([])
  expect(await person.action(call, get)).toEqual(refused)
  expect(state.reads).toEqual([{ organization, holder: "account:person", id: instance }])
})

test("a grant across instances cannot reach a different owner", async () => {
  const { person, setFixtureGrants, state } = await fixture({ reach: ["elsewhere"] })
  await setFixtureGrants([{ ...read, instance: "*" }])
  expect(await person.action(call, get)).toEqual(refused)
  expect(state.reads).toEqual([])
})

test("a by-name refusal for an immutable-id-only grant never triggers a different grant or holder", async () => {
  const { person, state, setFixtureGrants } = await fixture()
  await setFixtureGrants([read], `workflow:${source.workflow}`)
  await setFixtureGrants([{ ...read, immutableId: pin.immutableId }])
  expect(await person.action(call, get)).toEqual(refused)
  expect(state.pinnedRefusals).toEqual([{ id: instance, holder: "account:person", immutableIds: [pin.immutableId] }])
  expect(state.reads).toEqual([])
})

test("only a live Git host read can verify the bound repository and owner", async () => {
  const { person, state, setFixtureGrants } = await fixture()
  await setFixtureGrants([read, { ...read, permission: "administer" }])
  for (const request of [
    { operation: "remove" }, { operation: "update", input: { changes: { visibility: "public" } } },
    { operation: "archiveLink", input: { ref: "main" } }, { operation: "provision" },
  ]) {
    expect(await person.action(call, { ...target, ...request })).toEqual(refused)
  }
  expect(state.reads).toEqual([])
  expect(state.unexpectedCalls).toBe(0)
})

test("legacy Git spelling resolves to the same repository and still requires both immutable IDs", async () => {
  const { app, person, rowId, row, setFixtureGrants, state } = await fixture()
  await setFixtureGrants([read])
  await app.run((ctx) => ctx.db.replace(rowId, { ...row, instance: "Team/Web" }))
  expect(await person.action(call, get)).toEqual(found)
  expect(state.reads).toEqual([{ organization, holder: "account:person", id: instance }])
  const original = state.resource
  for (const change of [{ immutableId: "43" }, { ownerImmutableId: "18" }]) {
    state.resource = { ...original, ...change }
    expect(await person.action(call, get)).toEqual(refused)
  }
})

test("the current binding is required on each use, even with only one connection", async () => {
  const { app, person, rowId, row, setFixtureGrants, state } = await fixture()
  await setFixtureGrants([read])
  expect(await person.action(call, get)).toEqual(found)
  for (const change of [{ instance: "*" }, { instance: "Team/Other" }, { connection: "github:gone" }, { type: "organization" }]) {
    await app.run((ctx) => ctx.db.replace(rowId, { ...row, ...change }))
    expect(await person.action(call, get)).toEqual(refused)
  }
  await app.run((ctx) => ctx.db.delete(rowId))
  expect(await person.action(call, get)).toEqual(refused)
  expect(state.reads).toHaveLength(1)
})

test("duplicate authoritative rows never pick one binding by insertion order", async () => {
  const { app, person, state, row, setFixtureGrants } = await fixture()
  await setFixtureGrants([read])
  await app.run((ctx) => ctx.db.insert("resourceBindings", { ...row, instance: "team/second" }))
  expect(await person.action(call, get)).toEqual(refused)
  expect(state.reads).toEqual([])
})

test.each([
  { name: "missing registration", registrations: [] },
  { name: "alias collision", registrations: [registration, { ...registration, source: { ...source, resource: "different" } }] },
  { name: "missing repository pins", registrations: [{ ...registration, repository: undefined }] },
  { name: "provider collision", providers: [gitHost, gitHost] },
  { name: "missing live membership authority", authority: null },
  { name: "revoked membership", authority: { currentMember: async () => null } },
  { name: "expired session", authority: { currentMember: async () => ({
    organization, organizationId, role: member.role, account: member.subject, expiresAt: Date.now() - 1,
  }) } },
  { name: "different organization with a reused name", authority: { currentMember: async () => ({
    organization, organizationId: "other-id", role: member.role, account: member.subject, expiresAt: Date.now() + 60_000,
  }) } },
])("fails closed for $name", async (options) => {
  const { person, state, setFixtureGrants } = await fixture(options)
  await setFixtureGrants([read])
  expect(await person.action(call, get)).toEqual(refused)
  expect(state.reads).toEqual([])
})

test("foreign identities, workers, role changes and membership loss during a read cannot retrieve results", async () => {
  let active = true
  const { app, person, state, setFixtureGrants } = await fixture({
    authority: { currentMember: async (request) => active ? authority.currentMember(request) : null },
    onRead: () => { active = false },
  })
  await setFixtureGrants([read])
  for (const change of [{ subject: "another" }, { organization: "another" }, { role: "owner" }, { purpose: "work" }, { device: "computer" }]) {
    expect(await app.withIdentity({ ...member, ...change }).action(call, get)).toEqual(refused)
  }
  expect(state.reads).toEqual([])
  expect(await person.action(call, get)).toEqual(refused)
  expect(state.reads).toHaveLength(1)
  expect(await person.action(index, {})).toEqual(refused)
})

test("a reused repository name, transferred owner or inconsistent provider identity never returns an observation", async () => {
  const { person, state, setFixtureGrants } = await fixture()
  await setFixtureGrants([read])
  const resource = state.resource
  for (const change of [{ immutableId: "43" }, { ownerImmutableId: "18" }, { name: "private-label" }, { id: "team/other" }]) {
    state.resource = { ...resource, ...change }
    expect(await person.action(call, get)).toEqual(refused)
  }
  expect(state.reads).toHaveLength(4)
})

test("CI retains its repository holder and must already be pinned to the named connection", async () => {
  const { app, state, connection, setFixtureGrants } = await fixture()
  const job = {
    issuer: GITHUB_ACTIONS_ISSUER, repository_id: "55", repository_owner_id: pin.ownerImmutableId, repository: "team/publisher",
    workflow_ref: "team/publisher/.github/workflows/pipeline.yml@refs/heads/main", job_workflow_ref: SHARED_PIPELINE_WORKFLOW_REF,
    ref: "refs/heads/main", event_name: "push", runner_environment: "github-hosted", environment: "Production", iat: Math.floor(Date.now() / 1000),
  }
  const ci = app.withIdentity(job)
  expect(await ci.action(operatorIndex, indexRequest)).toEqual(denied)
  expect(await ci.action(operatorCall, getRequest)).toEqual(denied)
  await setFixtureGrants([read], "repository:55")
  expect(await ci.action(index, {})).toEqual(refused)
  expect(await ci.action(call, get)).toEqual(refused)
  const pins = () => app.run((ctx) => ctx.db.query("repositoryConnectorAccounts").collect())
  expect(await pins()).toEqual([])
  const pinId = await app.run(async (ctx) => {
    await ctx.db.insert("automationRepositories", { id: job.repository_id, name: job.repository })
    return ctx.db.insert("repositoryConnectorAccounts", { repositoryId: job.repository_id, mount: "github", connection: "other" })
  })
  expect(await ci.action(call, get)).toEqual(refused)
  expect((await pins())[0]?.connection).toBe("other")
  await app.run((ctx) => ctx.db.patch(pinId, { connection: connection.slice("github:".length) }))
  expect(await app.withIdentity({ ...job, ref: "refs/heads/topic" }).action(call, get)).toEqual(refused)
  expect(await ci.action(call, get)).toEqual(found)
  expect(state.reads).toEqual([{ organization, holder: "repository:55", id: instance }])
})
