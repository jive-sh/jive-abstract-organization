import { afterEach, beforeEach, expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { componentsGeneric, defineSchema, makeFunctionReference } from "convex/server"
import type { Infer } from "convex/values"
import { Effect, Option, Redacted } from "effect"
import { connectionTables, defineConnector, type ConnectorSystem, type grant } from "jive-abstract-connector"
import { staticSiteHost, type StaticSiteHostComponentApi } from "jive-abstract-resource-provider-static-site-host"
import type { NamedResourceRegistration } from "../app/named-resources/directory"
import { resourceOperatorFunctions } from "../app/named-resources/operator"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { newConnectionKey } from "../src/deploy/convex-deployer"

const organization = "acme"
const organizationId = "org-1"
const member = { issuer: WORKER_ISSUER, subject: "person", role: "member" as const, organization, organizationId }
const caller = { organization, holder: "account:person" }
const providers = [staticSiteHost] as const
const site = staticSiteHost.resourceTypes.site
const enabled = { provider: staticSiteHost.kind, resourceType: "site" }
const repository = { owner: "team", name: "handbook" }
const instance = "team/handbook"
const other = "team/other"
const administer = { resourceType: enabled.resourceType, instance, permission: "administer" }
const publish = { ...administer, permission: "publish" }
const probe = { _tag: "Support", operation: "Provision" }
const denied = { status: "refused" }
const ready = { status: "ok", value: { status: "ready", resource: { id: instance } } }
const call = makeFunctionReference<"action">("namedResources:call")
const index = makeFunctionReference<"action">("namedResources:index")

let maybePreviousKey = Option.none<string>()
beforeEach(() => {
  maybePreviousKey = Option.fromNullishOr(process.env.CONNECTION_KEY)
  process.env.CONNECTION_KEY = Redacted.value(newConnectionKey())
})
afterEach(() => {
  if (Option.isNone(maybePreviousKey)) delete process.env.CONNECTION_KEY
  else process.env.CONNECTION_KEY = maybePreviousKey.value
})

async function fixture({ reach = [repository.owner], exposesProvision = true } = {}) {
  const registrations: NamedResourceRegistration[] = []
  const sites = new Map<string, Infer<typeof site.resource>>()
  const calls: object[] = []
  const state = { active: true, revokeDuringProvision: false, wrongId: false, unsupported: false }
  // The connector turns failures into refusals, so record unexpected dispatches before failing.
  const unexpected = (operation: string) => () => {
    calls.push({ operation })
    return Effect.die("Unexpected site operation " + operation)
  }
  const system: ConnectorSystem<typeof providers, string> = {
    system: "hosting", legacyResources: [enabled], refusals: {},
    tokenOf: (blob) => blob, secretsOf: (secret) => [secret],
    credentialFor: () => ({ request: { scopes: [], parameters: {} }, warning: "" }),
    exchange: () => Effect.succeed({
      credential: { blob: "sealed-fixture-only", refreshable: false, expiresAt: null },
      account: { id: "hosting-account", name: "private-label" }, covers: [enabled],
    }),
    end: unexpected("end"), refresh: unexpected("refresh"), issue: unexpected("issue"),
    resources: { site: {
      create: unexpected("create"), get: unexpected("get"), list: unexpected("list"),
      update: unexpected("update"), remove: unexpected("remove"),
      publish: unexpected("publish"), publication: unexpected("publication"),
      provision: ({ id, parts, connection, caller }) => Effect.gen(function* () {
        calls.push({ id, parts, connection, caller })
        if (state.unsupported) return yield* Effect.fail({ _tag: "SystemFailure" as const, message: "Unsupported site" })
        let resource = sites.get(id)
        if (!resource) {
          resource = { id, url: "https://private.test/handbook", domain: "docs.private.test", revision: "private-revision" }
          sites.set(id, resource)
        }
        if (state.revokeDuringProvision) state.active = false
        return { status: "ready" as const, resource: state.wrongId ? { ...resource, id: other } : resource }
      }),
    } },
  }
  const connector = defineConnector({ providers, system })
  const components: Readonly<Record<string, object>> = componentsGeneric()
  const mounted = resourceOperatorFunctions({
    module: "namedResources", organization, organizationId, components, providers, registrations,
    configuration: { name: organization },
    installed: [{ mount: "host", identity: { system: system.system, name: "Hosting", connect: null } }],
    authority: { currentMember: async () => state.active ? {
      organization, organizationId, account: member.subject, role: member.role, expiresAt: Date.now() + 60_000,
    } : null },
  })
  const app = convexTest(defineSchema({}), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/namedResources.ts": async () => mounted,
  })
  const actions = connector.resourceType("site")
  const { provision: _provision, ...withoutProvision } = actions
  app.registerComponent("host", defineSchema(connectionTables), {
    "./host/_generated/api.ts": async () => ({}),
    "./host/connection.ts": async () => connector.connection,
    "./host/sites.ts": async () => exposesProvision ? actions : withoutProvision,
  })
  const { connection } = components.host as StaticSiteHostComponentApi<"host">
  const connected = await app.action(connection.connect, { organization, reach, requested: [enabled], blob: "fixture" })
  if (connected.status !== "connected") throw new Error("Fixture site connection missing")
  const binding = {
    provider: enabled.provider, name: "docs", type: enabled.resourceType, instance, connection: "host:" + connected.connection,
  }
  const register = () => registrations.push({ ...binding })
  const allow = ({ grants, holder = caller.holder }: { grants: Array<Infer<typeof grant>>; holder?: string }) =>
    app.mutation(connection.allow, { connection: connected.connection, organization, holder, grants })
  const person = app.withIdentity(member)
  const list = () => person.action(index, { request: { _tag: "Index" } })
  const invoke = (request: object) => person.action(call, { request })
  const request = { _tag: "Provision", binding, input: {} }
  const expectedCall = { id: instance, parts: repository, connection: connected.connection, caller }
  return { register, allow, list, invoke, request, expectedCall, calls, sites, state }
}

test("static-site-host.docs requires an explicit binding and replays provisioning as the same member", async () => {
  const { provision } = site.operations
  expect(staticSiteHost.kind).toBe("static-site-host")
  expect(provision.args).toEqual({})
  expect(provision.requires).toBe("administer")
  expect(provision.idempotent).toBe(true)
  expect(provision.returns.fields.status.value).toBe("ready")
  expect(provision.returns.fields.resource).toBe(site.resource)

  const { register, allow, list, invoke, request, calls, expectedCall, sites } = await fixture()
  await allow({ grants: [administer] })
  expect(await list()).toEqual({ status: "ok", value: { organization, bindings: [], groups: { categories: [] } } })
  expect(await invoke(probe)).toEqual({ status: "unsupported" })
  expect(await invoke(request)).toEqual(denied)
  register()
  expect(await list()).toMatchObject({ status: "ok", value: { bindings: [request.binding] } })
  expect(await invoke(probe)).toEqual({ status: "supported", version: 1, operation: "Provision" })
  expect(calls).toEqual([])
  expect(await invoke(request)).toEqual(ready)
  const original = sites.get(instance)
  expect(original).toBeDefined()
  expect(await invoke(request)).toEqual(ready)
  expect([...sites.keys()]).toEqual([instance])
  expect(sites.get(instance)).toBe(original)
  expect(calls).toEqual([expectedCall, expectedCall])
})

test("only the member's current administer grant on the bound site permits provisioning", async () => {
  const { register, allow, invoke, request, calls, expectedCall } = await fixture()
  register()
  expect(await invoke(request)).toEqual(denied)
  await allow({ holder: "workflow:deploy", grants: [administer] })
  expect(await invoke(request)).toEqual(denied)
  await allow({ grants: [publish, { ...administer, instance: other }] })
  expect(await invoke(request)).toEqual(denied)
  expect(calls).toEqual([])
  await allow({ grants: [administer] })
  expect(await invoke(request)).toEqual(ready)
  await allow({ grants: [] })
  expect(await invoke(request)).toEqual(denied)
  expect(calls).toEqual([expectedCall])
})

test("a site grant cannot extend the connection's reach", async () => {
  const { register, allow, invoke, request, calls } = await fixture({ reach: ["elsewhere"] })
  register()
  await allow({ grants: [administer] })
  expect(await invoke(request)).toEqual(denied)
  expect(calls).toEqual([])
})

test("provisioning refuses redirected bindings, injected arguments and alternate operation routes", async () => {
  const { register, allow, invoke, request, calls } = await fixture()
  register()
  await allow({ grants: [administer, publish, { ...administer, instance: other }] })
  const { binding } = request
  const archive = { archiveUrl: "https://private.test/archive", message: "release" }
  for (const invalid of [
    { ...request, binding: { ...binding, name: "other" } },
    { ...request, binding: { ...binding, connection: "host:other" } },
    { ...request, binding: { ...binding, instance: other } },
    { ...request, binding: { ...binding, instance: instance.toUpperCase() } },
    { ...request, input: { id: other } },
    { ...request, input: { caller: { organization, holder: "workflow:deploy" } } },
    { ...request, input: { connection: "other" } },
    { ...request, input: { spec: { repository } } },
    { ...request, input: { domain: "other.test" } },
    { ...request, input: archive },
    { ...request, operation: "create" },
    { ...request, _tag: "Operation", operation: "provision" },
    { _tag: "Operation", binding, operation: "publish", input: archive },
    { _tag: "Operation", binding, operation: "publication", input: { revision: "private-revision" } },
  ]) expect(await invoke(invalid)).toEqual(denied)
  expect(calls).toEqual([])
})

test("a connector without provision never falls back to create or publish", async () => {
  const { register, allow, invoke, request, calls } = await fixture({ exposesProvision: false })
  register()
  await allow({ grants: [administer, publish] })
  expect(await invoke(request)).toEqual(denied)
  expect(calls).toEqual([])
})

test("an unsupported site or a different returned id is refused without fallback", async () => {
  const { register, allow, invoke, request, calls, expectedCall, state, sites } = await fixture()
  register()
  await allow({ grants: [administer, publish] })
  state.unsupported = true
  expect(await invoke(request)).toEqual(denied)
  expect(sites.size).toBe(0)
  expect(calls).toEqual([expectedCall])
  state.unsupported = false
  state.wrongId = true
  expect(await invoke(request)).toEqual(denied)
  expect(calls).toEqual([expectedCall, expectedCall])
})

test("revoking membership during provisioning suppresses the result and blocks replay", async () => {
  const { register, allow, invoke, request, calls, expectedCall, state, sites } = await fixture()
  register()
  await allow({ grants: [administer] })
  state.revokeDuringProvision = true
  expect(await invoke(request)).toEqual(denied)
  expect([...sites.keys()]).toEqual([instance])
  expect(await invoke(request)).toEqual(denied)
  expect(calls).toEqual([expectedCall])
})
