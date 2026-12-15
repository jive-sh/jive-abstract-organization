import { expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { gitHost } from "jive-abstract-resource-provider-git-host"
import { gitSetupFunctions, issuerMembership, type GitSetupInput } from "../app/index"
import { WORKER_ISSUER } from "../app/worker-access/claims"

const repository = { host: "github.com", id: "team/site", immutableId: "42", ownerImmutableId: "9" }
const selection = { repository, connectionId: "github:first" }
const gitIdentity = { name: "Connected Author", email: "connected@example.com" }
const commit = "a".repeat(40)
const gitlinks = [{ id: "outside/sub", commit: "b".repeat(40) }, { id: "outside/sub", commit: "c".repeat(40) }]
const account = "account-7"
const person = { issuer: WORKER_ISSUER, subject: account, role: "member" as const }
const denied = { status: "refused", code: "accessDenied", reason: "private diagnostic" }
const unavailable = "GitSetupUnavailable"
const repositories = makeFunctionReference<"action">("gitSetup:repositories")
const access = makeFunctionReference<"action">("gitSetup:access")
const identity = makeFunctionReference<"action">("gitSetup:identity")
const tree = makeFunctionReference<"action">("gitSetup:tree")
const getArgs = {
  connection: v.string(), caller: v.object({ organization: v.string(), holder: v.string() }), id: v.string(),
}
const host = { mount: "github", identity: { system: "example", name: "Host", connect: null } }
const pin = { repositoryImmutableId: repository.immutableId, ownerImmutableId: repository.ownerImmutableId }

function fixture(input: { organization?: string; issuer?: GitSetupInput["authority"]; legacyHooks?: boolean } = {}) {
  const { organization = "acme", issuer } = input
  const organizationId = "tenant-" + organization
  const expiresAt = Date.now() + 60_000
  const configuration = { name: organization, repositories: [{ ...repository }] }
  const installed = [host]
  const environment = { JIVE_ORGANIZATION_ID: organizationId }
  const state = {
    member: { account, role: person.role, organization, organizationId, expiresAt },
    current: true, memberReads: 0, inventoryReads: 0,
    connections: ["first", "second"], enabled: true, legacy: false, permissions: ["read"],
    providerAccount: "user-1", expiresAt: null as number | null,
    granted: new Set(["first", "second"]), reads: [] as object[], hooks: [] as object[],
    resource: {
      id: repository.id, immutableId: repository.immutableId, ownerImmutableId: repository.ownerImmutableId,
      organization: "Team", name: "Site", url: "https://github.com/Team/Site",
      visibility: "private", protected: true, defaultBranch: "main",
    },
    result: undefined as object | undefined,
    author: { status: "found", gitIdentity } as object,
    tree: { status: "complete", commit, gitlinks } as object,
    afterGet: () => {}, afterHook: () => {},
  }
  const authority: GitSetupInput["authority"] = {
    async currentMember() {
      state.memberReads++
      return state.current ? { ...state.member } : null
    },
  }
  const functions = gitSetupFunctions({
    configuration, installed, components: componentsGeneric(), environment, authority: issuer ?? authority,
  })
  const app = convexTest(defineSchema({}), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/gitSetup.ts": async () => functions,
  })
  // No grants or generic connector dispatch are installed. A read must use the person's own holder.
  app.registerComponent(host.mount, defineSchema({}), {
    "./host/_generated/api.ts": async () => ({}),
    "./host/connection.ts": async () => ({
      types: queryGeneric({
        args: {},
        handler: () => {
          state.inventoryReads++
          return [{ provider: "git-host", type: "repository", permissions: state.permissions }]
        },
      }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: (_ctx, args) => args.organization !== organization ? [] : state.connections.map((connection) => ({
          connection, expiresAt: state.expiresAt, account: { id: state.providerAccount, name: "private account" },
          ...(state.legacy ? {} : { resources: state.enabled ? [{ provider: "git-host", resourceType: "repository" }] : [] }),
        })),
      }),
      ...(input.legacyHooks ? {} : {
        commitIdentity: actionGeneric({
          args: gitHost.connectionHooks.commitIdentity.args.fields,
          handler: (_ctx, args) => {
            state.hooks.push({ name: "commitIdentity", args })
            state.afterHook()
            return state.author
          },
        }),
        checkoutTree: actionGeneric({
          args: gitHost.connectionHooks.checkoutTree.args.fields,
          handler: (_ctx, args) => {
            state.hooks.push({ name: "checkoutTree", args })
            state.afterHook()
            return state.tree
          },
        }),
      }),
    }),
    "./host/repositories.ts": async () => ({
      get: actionGeneric({
        args: getArgs,
        handler: (_ctx, args) => {
          state.reads.push(args)
          const granted = state.granted.has(args.connection) && args.caller.organization === organization &&
            args.caller.holder === "account:" + account && args.id === repository.id
          const result = granted ? { status: "found", resource: { ...state.resource } } : denied
          state.afterGet()
          return state.result ?? result
        },
      }),
    }),
  })
  const member = app.withIdentity({ ...person, organization })
  const scope = { organization, organizationId, accountId: account, expiresAt }
  return { app, member, scope, state, configuration, environment, installed }
}

test("two organizations declare the same repository independently and enumerate only the member's current grants", async () => {
  for (const organization of ["acme", "other"]) {
    const { member, state, scope, configuration } = fixture({ organization })
    configuration.repositories.push({ ...repository, id: "team/private", immutableId: "44" })
    if (organization === "other") state.granted.delete("first")
    const connections = organization === "other" ? ["github:second"] : ["github:first", "github:second"]
    expect(await member.action(repositories, {})).toEqual({
      ...scope, complete: true, repositories: [{ ...repository, connections }],
    })
    expect(state.memberReads).toBe(2)
    expect(state.hooks).toEqual([])
    state.granted.clear()
    expect(await member.action(repositories, {})).toEqual({ ...scope, complete: true, repositories: [] })
    await expect(member.action(access, selection)).rejects.toThrow(unavailable)
  }
})

test("a verified connection supplies the author and every gitlink at HEAD or the requested commit", async () => {
  const { member, state, scope } = fixture()
  state.expiresAt = scope.expiresAt - 5000
  const expected = { ...scope, ...selection, expiresAt: state.expiresAt }
  expect(await member.action(access, selection)).toEqual(expected)
  expect(await member.action(identity, selection)).toEqual({ ...expected, gitIdentity })
  const links = gitlinks.map((link) => ({ ...link, host: repository.host }))
  expect(await member.action(tree, selection)).toEqual({ ...expected, commit, gitlinks: links })
  expect(await member.action(tree, { ...selection, commit })).toEqual({ ...expected, commit, gitlinks: links })
  const get = { connection: "first", caller: { organization: "acme", holder: "account:" + account }, id: repository.id }
  expect(state.hooks).toEqual([
    { name: "commitIdentity", args: { ...get, pin } },
    { name: "checkoutTree", args: { ...get, pin } },
    { name: "checkoutTree", args: { ...get, pin, commit } },
  ])
  expect(state.memberReads).toBe(8)
  expect(state.reads).toEqual(Array(8).fill(get))
})

test("a worker, a different account or tenant, and a stale membership never reach a connector", async () => {
  const { app, member, state, environment } = fixture()
  await expect(app.action(repositories, {})).rejects.toThrow(unavailable)
  for (const change of [
    { organization: "other" }, { issuer: "https://token.actions.githubusercontent.com" }, { purpose: "work" },
    { device: "worker" }, { subject: "different" }, { role: "owner" },
  ]) {
    await expect(app.withIdentity({ ...person, organization: "acme", ...change }).action(identity, selection))
      .rejects.toThrow(unavailable)
  }
  const initial = { ...state.member }
  for (const change of [{ organizationId: "other" }, { organization: "other" }, { expiresAt: Date.now() - 1 }]) {
    state.member = { ...initial, ...change }
    await expect(member.action(tree, selection)).rejects.toThrow(unavailable)
  }
  state.member = initial
  state.current = false
  await expect(member.action(repositories, {})).rejects.toThrow(unavailable)
  state.current = true
  environment.JIVE_ORGANIZATION_ID = ""
  await expect(member.action(access, selection)).rejects.toThrow(unavailable)
  expect(state.inventoryReads).toBe(0)
})

test("the managed issuer rechecks the same session before and after a provider read without forwarding a bearer", async () => {
  const deployment = "https://fixture-123.convex.cloud"
  const membershipCheck = "A".repeat(43)
  const nonces = new Set<string>()
  let revoked = false
  const issuer = issuerMembership({
    readDeployment: () => deployment,
    request: async (url, init) => {
      const body = JSON.parse(String(init?.body))
      const { membershipCheck: reference, ...confirmed } = body.args[0]
      if (String(url) !== WORKER_ISSUER + "/api/mutation" || body.path !== "organizations:currentMember" ||
          new Headers(init?.headers).has("authorization") || reference !== membershipCheck || nonces.has(confirmed.nonce)) {
        throw new Error("unexpected membership check")
      }
      nonces.add(confirmed.nonce)
      return Response.json({ status: "success", value: revoked ? null : confirmed })
    },
  })
  const { app, state, scope } = fixture({ issuer })
  const reader = app.withIdentity({
    ...person, organization: scope.organization, organizationId: scope.organizationId,
    deployment, membershipCheck, membershipExpiresAt: scope.expiresAt,
  })
  expect(await reader.action(identity, selection)).toEqual({ ...scope, ...selection, gitIdentity })
  expect(nonces.size).toBe(2)
  state.afterHook = () => { revoked = true }
  await expect(reader.action(tree, selection)).rejects.toThrow(unavailable)
  expect(nonces.size).toBe(4)
  await expect(reader.action(repositories, {})).rejects.toThrow(unavailable)
  expect(state.hooks.length).toBe(2)
})

test("selections are exact and undeclared repositories cannot be probed", async () => {
  const { member, state, configuration, scope } = fixture()
  for (const change of [
    { host: "other.example.com" }, { id: "Team/Site" }, { id: "team/other" },
    { immutableId: "44" }, { ownerImmutableId: "77" },
  ]) {
    await expect(member.action(identity, { ...selection, repository: { ...repository, ...change } })).rejects.toThrow(unavailable)
  }
  for (const connectionId of ["other:first", "first", "github:", "github:missing", "github:first:extra"]) {
    await expect(member.action(tree, { ...selection, connectionId })).rejects.toThrow(unavailable)
  }
  configuration.repositories = []
  expect(await member.action(repositories, {})).toEqual({ ...scope, complete: true, repositories: [] })
  await expect(member.action(access, selection)).rejects.toThrow(unavailable)
  expect(state.reads).toEqual([])
  expect(state.hooks).toEqual([])
})

test("changed owner, name, IDs or host and incomplete answers invalidate the inventory", async () => {
  const { member, state } = fixture()
  const valid = state.resource
  for (const change of [
    { id: "team/reused" }, { name: "renamed" }, { organization: "new" }, { immutableId: "51" }, { ownerImmutableId: "19" },
    { url: "https://other.example.com/team/site" }, { url: "https://github.com@other.example.com/team/site" },
    { url: "https://github.com/team/other" }, { url: "https://github.com/team/site?extra" },
  ]) {
    state.resource = { ...valid, ...change }
    await expect(member.action(repositories, {})).rejects.toThrow(unavailable)
  }
  state.resource = valid
  for (const result of [
    { status: "missing" }, { status: "refused", reason: "private diagnostic" },
    { ...denied, code: "unavailable" }, { ...denied, token: "private diagnostic" },
  ]) {
    state.result = result
    await expect(member.action(repositories, {})).rejects.toThrow(unavailable)
  }
  expect(state.hooks).toEqual([])
})

test("a second granted connection never substitutes for a denied, expired, disabled or ambiguous selection", async () => {
  const { member, state, installed } = fixture()
  state.granted.delete("first")
  await expect(member.action(identity, selection)).rejects.toThrow(unavailable)
  state.granted.add("first")
  state.expiresAt = Date.now() - 1
  await expect(member.action(tree, selection)).rejects.toThrow(unavailable)
  state.expiresAt = null
  state.enabled = false
  await expect(member.action(access, selection)).rejects.toThrow(unavailable)
  state.enabled = true
  state.legacy = true
  await expect(member.action(repositories, {})).rejects.toThrow(unavailable)
  state.legacy = false
  state.permissions = []
  await expect(member.action(repositories, {})).rejects.toThrow(unavailable)
  state.permissions = ["read"]
  state.connections = ["first", "first"]
  await expect(member.action(access, selection)).rejects.toThrow(unavailable)
  state.connections = ["first"]
  installed.push(host)
  await expect(member.action(access, selection)).rejects.toThrow(unavailable)
  expect(state.hooks).toEqual([])
})

test("revocation, account substitution and declaration changes during a read discard the result", async () => {
  for (const operation of [identity, tree]) {
    for (const change of ["membership", "provider", "grant", "account", "declaration", "repository", "connection"]) {
      const { state, member, configuration } = fixture()
      state.afterHook = () => {
        if (change === "membership") state.current = false
        if (change === "provider") state.providerAccount = "replacement"
        if (change === "grant") state.granted.delete("first")
        if (change === "account") state.member.account = "different"
        if (change === "declaration") configuration.repositories[0]!.immutableId = "51"
        if (change === "repository") state.resource.ownerImmutableId = "71"
        if (change === "connection") state.connections = ["second"]
      }
      await expect(member.action(operation, selection)).rejects.toThrow(unavailable)
      expect(state.hooks.length).toBe(1)
    }
  }
  const { member, state } = fixture()
  state.afterGet = () => { state.granted.clear() }
  await expect(member.action(repositories, {})).rejects.toThrow(unavailable)
})

test("a connector without protected hooks cannot return a substitute author or an empty tree", async () => {
  const { member, state, scope } = fixture({ legacyHooks: true })
  expect(await member.action(access, selection)).toEqual({ ...scope, ...selection })
  await expect(member.action(identity, selection)).rejects.toThrow(unavailable)
  await expect(member.action(tree, selection)).rejects.toThrow(unavailable)
  expect(state.hooks).toEqual([])
})

test("refusals, diagnostics and invalid author data never become an identity or partial tree", async () => {
  const { member, state } = fixture()
  for (const status of ["missing", "accountMismatch", "authorizationRequired", "refused", "identityUnavailable"]) {
    state.author = state.tree = { status, reason: "private diagnostic" }
    await expect(member.action(identity, selection)).rejects.toThrow(unavailable)
    await expect(member.action(tree, selection)).rejects.toThrow(unavailable)
  }
  for (const author of [
    { ...gitIdentity, name: "new\nline" }, { ...gitIdentity, email: "not-an-email" }, { ...gitIdentity, token: "private" },
  ]) {
    state.author = { status: "found", gitIdentity: author }
    await expect(member.action(identity, selection)).rejects.toThrow(unavailable)
  }
  for (const change of [
    { status: "partial" }, { commit: "HEAD" }, { commit: "d".repeat(40) },
    { gitlinks: [{ id: "team/..", commit }] }, { gitlinks: [{ id: "team/docs", commit: "main" }] },
    { gitlinks: [{ host: "other.example.com", id: "team/docs", commit }] }, { token: "private" },
  ]) {
    state.tree = { status: "complete", commit, gitlinks, ...change }
    await expect(member.action(tree, { ...selection, commit })).rejects.toThrow(unavailable)
  }
  const before = state.hooks.length
  await expect(member.action(tree, { ...selection, commit: "HEAD" })).rejects.toThrow(unavailable)
  expect(state.hooks.length).toBe(before)
  state.afterHook = () => { throw new Error("private diagnostic") }
  const failed = member.action(identity, selection)
  await expect(failed).rejects.toThrow(unavailable)
  await expect(failed).rejects.not.toThrow("private diagnostic")
})
