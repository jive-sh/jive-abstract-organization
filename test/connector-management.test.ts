import { expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { Effect, Result } from "effect"
import { ConnectorManagement } from "../app/dependencies/connector-management"
import type { ConnectorAccess, ConnectorChange, ConnectorManagementAuthority } from "../app/dependencies/connector-management-contract"
import { withoutConnector } from "../app/dependencies/connector-management-removal"
import { DEPENDENCIES_HOLDER } from "../app/dependencies/functions"
import { CONVEX_CONFIG_FILE, INSTALLED_FILE } from "../app/dependencies/kinds"
import { preparationArtifacts } from "../app/dependencies/preparation-artifacts"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { publishedConnector, TEMPLATE_FILES } from "./connector-versions"

const organization = "acme"
const organizationId = "tenant-1"
const owner = { issuer: WORKER_ISSUER, organization, role: "owner", subject: "account-1" }
const repository = { id: "acme/infra", immutableId: "100", ownerImmutableId: "21", branch: "main" }
const writer = { mount: "github", connection: "pin", providerAccountId: "host-account" }
const jira = publishedConnector("jive-connector-jira")
const board = { provider: "task-board", resourceType: "board" }
const task = { provider: "task-board", resourceType: "task" }
const mount = "taskBoardJira"
const index = makeFunctionReference<"action">("management:index")
const change = makeFunctionReference<"action">("management:change")
const install = { _tag: "Install", name: organization } as const
const uninstall = { _tag: "Uninstall", name: organization } as const

function fixture(installed = false) {
  const access: ConnectorAccess = {
    organization, organizationId, repository, writer, account: owner.subject, role: "owner",
    holder: DEPENDENCIES_HOLDER, read: true, writeSource: true, head: "a".repeat(40),
    revision: "deployment-1", expiresAt: Date.now() + 60_000,
  }
  const state = {
    access, session: true, blocked: false, attached: true, writable: true,
    account: writer.providerAccountId, enabled: true, legacy: false, indexed: true, latest: jira, version: jira.version,
    offers: [board, task], offerRevision: "offers-1", unavailable: false,
    usage: { bindings: 0, connections: 0, storedData: 0, grants: 0, dependencies: 0, protectedUntilDeployment: true },
    used: false, evidence: true, changes: [] as ConnectorChange[], probes: [] as object[],
    beforeWrite: () => {}, afterOffers: () => {},
  }
  const authority: ConnectorManagementAuthority = {
    async currentAccess() { return state.session ? state.access : null },
    async offers() {
      if (state.unavailable) throw new Error("private diagnostic")
      state.afterOffers()
      return { revision: state.offerRevision, packages: [{ name: jira.name, version: state.version, offers: state.offers }] }
    },
    async removalEvidence(target) {
      return state.evidence ? { ...target, published: jira, ...state.usage } : null
    },
  }
  const tenant = {
    organization, management: { organizationId, authority }, components: componentsGeneric(),
    dependencies: installed ? { [jira.name]: jira.version } : {},
    connectors: installed ? [{ mount: writer.mount }, { mount }] : [{ mount: writer.mount }],
  }
  const endpoint = (operation: "index" | "change") => actionGeneric({
    args: { request: v.any() },
    handler: async (ctx, { request }) => {
      const service = new ConnectorManagement(tenant, {
        ctx, holder: DEPENDENCIES_HOLDER, source: () => Result.succeed(repository),
        installBlocked: () => state.blocked,
        catalog: {
          async listed({ name, kind }) { return Result.succeed(state.indexed && name === jira.name && kind.indexKind === "connector") },
          async latest() { return Result.succeed(state.latest) },
        },
        async commit(input) {
          state.beforeWrite()
          if (!await Effect.runPromise(input.recheck)) return false
          state.changes.push(input.change)
          return true
        },
      })
      const result = await Effect.runPromise(Effect.result(Effect.gen(function* () {
        if (operation === "index") return yield* service.index(request)
        return yield* service.change(request)
      })))
      return Result.isFailure(result) ? result.failure : result.success
    },
  })
  const app = convexTest(defineSchema({}), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/management.ts": async () => ({ index: endpoint("index"), change: endpoint("change") }),
  })
  app.registerComponent(writer.mount, defineSchema({}), {
    "./host/_generated/api.ts": async () => ({}),
    "./host/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => [{ provider: "git-host", type: "repository" }] }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: (_ctx, args) => args.organization !== organization || !state.attached ? [] : [{
          connection: writer.connection, account: { id: state.account, name: "private account" },
          ...(state.legacy ? {} : { resources: state.enabled ? [{ provider: "git-host", resourceType: "repository" }] : [] }),
        }],
      }),
    }),
    "./host/repositories.ts": async () => ({
      sourceWriteAccess: actionGeneric({
        args: { connection: v.string(), caller: v.object({ holder: v.string(), organization: v.string() }),
          id: v.string(), repositoryImmutableId: v.string(), ownerImmutableId: v.string() },
        handler: (_ctx, args) => {
          state.probes.push(args)
          return state.writable ? { writable: true } : { status: "refused", reason: "private diagnostic" }
        },
      }),
    }),
  })
  app.registerComponent(mount, defineSchema({}), {
    "./target/_generated/api.ts": async () => ({}),
    "./target/connection.ts": async () => ({
      forOrganization: queryGeneric({ args: { organization: v.string() }, handler: () => state.used ? [{ connection: "active" }] : [] }),
    }),
  })
  const person = app.withIdentity(owner)
  const read = (request: unknown) => person.action(index, { request })
  const write = (request: unknown) => person.action(change, { request })
  return { app, read, write, state, authority, tenant }
}

test("owner-only discovery returns exact offers, no selected defaults, account details or credentials", async () => {
  const { app, read, state } = fixture()
  for (const identity of [
    { ...owner, role: "member" }, { ...owner, organization: "other" }, { ...owner, device: "worker" },
    { ...owner, purpose: "feedback" }, { ...owner, issuer: "https://token.actions.githubusercontent.com" },
  ]) expect(await app.withIdentity(identity).action(index, { request: install })).toBe("refused")
  expect(await app.action(index, { request: install })).toBe("refused")
  expect(await read({ ...install, name: "other" })).toBe("refused")
  expect(await read({ ...install, account: owner.subject })).toBe("refused")
  expect(state.probes).toEqual([])
  const response = await read(install)
  expect(response).toEqual({ ...install, revision: expect.stringMatching(/^[0-9a-f]{64}$/), available: [{ connector: "jira", offers: [board, task] }] })
  expect(state.probes).toEqual([{
    caller: { organization, holder: DEPENDENCIES_HOLDER }, connection: writer.connection,
    id: repository.id, repositoryImmutableId: repository.immutableId, ownerImmutableId: repository.ownerImmutableId,
  }])
  expect(state.changes).toEqual([])
  state.unavailable = true
  expect(await read(install)).toBe("unavailable")
})

test("only a nonempty ordered subset of the exact package's pairs can be submitted", async () => {
  const { read, write, state } = fixture()
  const { revision } = await read(install)
  const request = { ...install, revision, package: jira.name, requested: [task] }
  for (const invalid of [
    { requested: [] }, { requested: [task, task] }, { requested: [task, board] },
    { requested: [{ ...board, provider: "other" }] }, { requested: [{ ...task, permission: "write" }] },
    { package: "jive-connector-unlisted" }, { package: "jive-agentic-workflow-review" }, { name: "other" },
    { revision: (await read(uninstall)).revision }, { grant: true }, { connection: "pin" },
  ]) expect(await write({ ...request, ...invalid })).toBe("refused")
  expect(state.changes).toEqual([])
  expect(await write(request)).toBe("accepted")
  expect(state.changes).toEqual([request])
})

test("changed offers, even unselected ones, invalidate the revision without trusting the catalog version alone", async () => {
  const { read, write, state } = fixture()
  const { revision } = await read(install)
  const request = { ...install, revision, package: jira.name, requested: [task] }
  state.offers = [task]
  expect(await write(request)).toBe("refused")
  state.offers = [task, board]
  expect(await write(request)).toBe("refused")
  state.offers = [board, task, { ...task }]
  expect(await read(install)).toBe("unavailable")
  state.offers = []
  expect(await read(install)).toBe("unavailable")
  state.offers = [board, task]
  state.offerRevision = "offers-2"
  expect(await write(request)).toBe("refused")
  expect(state.changes).toEqual([])
})

type State = ReturnType<typeof fixture>["state"]
const changes: ReadonlyArray<{ name: string; change(state: State): void }> = [
  { name: "a revoked session", change: (s) => { s.session = false } },
  { name: "a demotion", change: (s) => { s.access = { ...s.access, role: "member" } } },
  { name: "expired proof", change: (s) => { s.access = { ...s.access, expiresAt: 0 } } },
  { name: "another account", change: (s) => { s.access = { ...s.access, account: "other" } } },
  { name: "another tenant", change: (s) => { s.access = { ...s.access, organizationId: "other" } } },
  { name: "a different grant holder", change: (s) => { s.access = { ...s.access, holder: "other" } } },
  { name: "changed deployment", change: (s) => { s.access = { ...s.access, revision: "new" } } },
  { name: "moved head", change: (s) => { s.access = { ...s.access, head: "b".repeat(40) } } },
  { name: "reused repository name", change: (s) => { s.access = { ...s.access, repository: { ...repository, immutableId: "101" } } } },
  { name: "transferred repository", change: (s) => { s.access = { ...s.access, repository: { ...repository, ownerImmutableId: "22" } } } },
  { name: "lost read", change: (s) => { s.access = { ...s.access, read: false } } },
  { name: "lost write-source", change: (s) => { s.access = { ...s.access, writeSource: false } } },
  { name: "detached connection", change: (s) => { s.attached = false } },
  { name: "another provider account", change: (s) => { s.account = "replacement" } },
  { name: "disabled repositories", change: (s) => { s.enabled = false } },
  { name: "a connector without enabled resource metadata", change: (s) => { s.legacy = true } },
  { name: "host refusal", change: (s) => { s.writable = false } },
  { name: "unlisted package", change: (s) => { s.indexed = false } },
  { name: "moved latest tag", change: (s) => { s.latest = { ...jira, version: "9.0.0" } } },
  { name: "changed release", change: (s) => { s.version = "9.0.0"; s.latest = { ...jira, version: s.version } } },
  { name: "changed manifest", change: (s) => { s.latest = { ...jira, jive: {} } } },
  { name: "blocked installs", change: (s) => { s.blocked = true } },
  { name: "changed offer", change: (s) => { s.offers = [board] } },
]
test.each([...changes])("rechecks $name at the write boundary", async ({ change }) => {
  const { read, write, state } = fixture()
  const { revision } = await read(install)
  state.beforeWrite = () => change(state)
  expect(await write({ ...install, revision, package: jira.name, requested: [board] })).toBe("refused")
  expect(state.changes).toEqual([])
})

test("a revocation during the catalog read prevents both discovery and a commit", async () => {
  const { read, write, state } = fixture()
  const { revision } = await read(install)
  state.afterOffers = () => { state.session = false }
  expect(await read(install)).toBe("refused")
  state.session = true
  expect(await write({ ...install, revision, package: jira.name, requested: [board] })).toBe("refused")
  expect(state.changes).toEqual([])
})

test("removal requires complete, protected evidence for this version and no live use or migration", async () => {
  const { read, write, state, authority, tenant } = fixture(true)
  const listing = await read(uninstall)
  expect(listing).toEqual({ ...uninstall, revision: expect.any(String), mounts: [writer.mount, mount] })
  const request = { ...uninstall, revision: listing.revision, mount }
  for (const target of [writer.mount, "jira", "missing"]) expect(await write({ ...request, mount: target })).toBe("refused")
  expect(await write({ ...request, force: true })).toBe("refused")
  const empty = state.usage
  for (const change of [{ bindings: 1 }, { connections: 1 }, { storedData: 1 }, { grants: 1 }, { dependencies: 1 }, { protectedUntilDeployment: false }]) {
    state.usage = { ...empty, ...change }
    expect(await write(request)).toBe("refused")
  }
  state.usage = empty
  state.evidence = false
  expect(await write(request)).toBe("refused")
  state.evidence = true
  state.used = true
  expect(await write(request)).toBe("refused")
  state.used = false
  state.beforeWrite = () => { state.usage = { ...empty, bindings: 1 } }
  expect(await write(request)).toBe("refused")
  state.usage = empty
  state.beforeWrite = () => {}
  Object.assign(tenant.connectors[0]!, { movesFrom: [{ mount }] })
  expect(await write(request)).toBe("refused")
  Object.assign(tenant.connectors[0]!, { movesFrom: [] })
  const evidence = authority.removalEvidence!
  delete authority.removalEvidence
  expect(await write(request)).toBe("refused")
  authority.removalEvidence = async (target) => ({ ...target, ...empty, published: jira, head: "stale" })
  expect(await write(request)).toBe("refused")
  authority.removalEvidence = async (target) => ({ ...target, ...empty, published: { ...jira, version: "9.0.0" } })
  expect(await write(request)).toBe("refused")
  authority.removalEvidence = evidence
  expect(state.changes).toEqual([])
  expect(await write(request)).toBe("accepted")
  expect(state.changes).toEqual([request])
})

test("only a byte-exact inverse of the existing installer can remove a dependency", () => {
  const { manifest, config } = preparationArtifacts(TEMPLATE_FILES, jira)
  const input = { manifest, files: config, published: jira, mount }
  expect(withoutConnector(input)).toEqual(Result.succeed({
    manifest: TEMPLATE_FILES["package.json"], config: {
      [INSTALLED_FILE]: TEMPLATE_FILES[INSTALLED_FILE], [CONVEX_CONFIG_FILE]: TEMPLATE_FILES[CONVEX_CONFIG_FILE],
    },
  }))
  for (const changed of [
    { manifest: manifest.replace(jira.version, "9.0.0") }, { manifest: "{" }, { mount: "other" },
    { files: { ...config, [INSTALLED_FILE]: config[INSTALLED_FILE]!.replace("identity: jiraIdentity", "identity: custom") } },
    { files: { ...config, [CONVEX_CONFIG_FILE]: config[CONVEX_CONFIG_FILE]! + "\nuse(taskBoardJira)\n" } },
    { files: { ...config, [CONVEX_CONFIG_FILE]: config[CONVEX_CONFIG_FILE]!.replace("taskBoardJira: { component", "taskBoardJira: { custom: true, component") } },
  ]) expect(Result.isFailure(withoutConnector({ ...input, ...changed }))).toBe(true)
})
