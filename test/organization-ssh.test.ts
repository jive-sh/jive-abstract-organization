import { expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { gitHost } from "jive-abstract-resource-provider-git-host"
import type { FunctionHandle } from "convex/server"
import { Bytes, Redacted } from "effect"
import { organizationSshFunctions, organizationSshTables, type OrganizationSshAuthority } from "../app/index"
import type { SignRequest } from "../app/ssh/authority"
import { issuerMembership } from "../app/ssh/membership"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { newConnectionKey } from "../src/deploy/convex-deployer"

const organization = "acme"
const organizationId = "tenant-1"
const account = "account-7"
const member = { organization, issuer: WORKER_ISSUER, subject: account, role: "member" as const }
const repository = { id: "acme/site", immutableId: "42", ownerImmutableId: "9" }
const git = { operation: "sign" as const, connectionId: "host:first", repository }
const file = { operation: "file" as const, namespace: "release" }
const ssh = { operation: "ssh" as const, user: "operator" }
const unavailable = "Organization SSH access is unavailable."
const expiresAt = () => Date.now() + 60_000
const currentMember: OrganizationSshAuthority["currentMember"] = async () =>
  ({ account, organization, organizationId, role: member.role, expiresAt: expiresAt() })
const currentOwner: OrganizationSshAuthority["currentMember"] = async () =>
  ({ account, organization, organizationId, role: "owner", expiresAt: expiresAt() })

// This proof is specific to the Git fixture. Real repository reads cannot replace it.
const permissions: OrganizationSshAuthority = {
  currentMember,
  authorizeRepositoryUse: async ({ use }) => ({ ...use, expiresAt: expiresAt() }),
}

type Published = { organizationId: string; publicKey: string }
const ensure = makeFunctionReference<"action", {}, Published>("ssh:ensure")
const publicKeyOf = makeFunctionReference<"action", {}, (Published & { organization: string }) | null>("ssh:publicKey")
const sign = makeFunctionReference<"action", SignRequest, { signature: ArrayBuffer }>("ssh:sign")

function fixture(options: { authority?: OrganizationSshAuthority | null; organization?: string; owner?: boolean } = {}) {
  const state = {
    connectionKey: Redacted.value(newConnectionKey()) as string | undefined,
    enabled: true, attached: true, canRead: true, providerAccountId: "host-1",
    connectionExpiresAt: null as number | null,
    unregistered: new Set<string>(),
    resource: {
      ...repository, organization, name: "site", visibility: "private", defaultBranch: "main",
      protected: true, url: "https://example.test/acme/site",
    },
    reads: [] as Array<{ connection: string; caller: { organization: string; holder: string }; id: string }>,
  }
  const config = {
    organization: options.organization ?? organization, organizationId,
    configuration: { name: options.organization ?? organization, repositories: [{ host: "example.test", ...repository }] },
    environment: {},
    installed: [{ mount: "host", identity: { system: "example", name: "Host", connect: null } }],
    components: componentsGeneric(), readConnectionKey: () => state.connectionKey,
    authority: options.authority === null ? undefined : options.authority ?? (options.owner ? { currentMember: currentOwner } : permissions),
  }
  const functions = organizationSshFunctions({ ...config, module: "ssh" })
  const app = convexTest(defineSchema(organizationSshTables), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/ssh.ts": async () => functions,
    "./convex/other.ts": async () => organizationSshFunctions({ ...config, module: "other", organizationId: "tenant-2" }),
    "./convex/renamed.ts": async () => organizationSshFunctions({ ...config, module: "renamed", organization: "renamed" }),
  })
  app.registerComponent("host", defineSchema({}), {
    "./host/_generated/api.ts": async () => ({}),
    "./host/connection.ts": async () => ({
      commitIdentity: actionGeneric({
        args: gitHost.connectionHooks.commitIdentity.args.fields,
        handler: () => ({ status: "found", gitIdentity: { name: "Example", email: "author@example.test" } }),
      }),
      organizationSshRegistration: actionGeneric({
        args: { ...gitHost.connectionHooks.commitIdentity.args.fields, lookup: v.string() },
        handler: async (ctx, { lookup, connection }) => {
          if (state.unregistered.has(connection)) return { status: "authorizationRequired" }
          const key = await ctx.runQuery(lookup as FunctionHandle<"query", {}, Published>, {})
          return { ...key, status: "registered", accountId: connection === "first" ? state.providerAccountId : "host-2" }
        },
      }),
      types: queryGeneric({ args: {}, handler: () => [{ provider: "git-host", type: "repository", permissions: ["read"] }] }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: (_ctx, args) => args.organization !== organization || !state.attached ? [] :
          ["first", "second"].map((connection) => ({
            connection, account: { name: "display", id: connection === "first" ? state.providerAccountId : "host-2" },
            expiresAt: state.connectionExpiresAt, resources: state.enabled ? [{ provider: "git-host", resourceType: "repository" }] : [],
          })),
      }),
    }),
    "./host/repositories.ts": async () => ({
      get: actionGeneric({
        args: { connection: v.string(), caller: v.object({ organization: v.string(), holder: v.string() }), id: v.string() },
        handler: (_ctx, args) => {
          state.reads.push(args)
          return state.canRead ? { status: "found", resource: state.resource }
            : { status: "refused", code: "accessDenied", reason: "private diagnostic" }
        },
      }),
    }),
  })
  const person = app.withIdentity({ ...member, organization: config.organization, role: options.owner ? "owner" : member.role })
  const rows = () => app.run((ctx) => ctx.db.query("organizationSshKeys").collect())
  return { app, person, state, functions, rows, provision: () => app.action(ensure, {}) }
}

const text = (value: string) => new TextEncoder().encode(value)
function field(value: string | Uint8Array) {
  const bytes = typeof value === "string" ? text(value) : value
  const length = Buffer.alloc(4)
  length.writeUInt32BE(bytes.length)
  return Bytes.concat([length, bytes])
}
const blob = (line: string) => Uint8Array.from(Buffer.from(line.split(" ")[1]!, "base64"))
const signedFile = (namespace: string) => Bytes.concat([
  text("SSHSIG"), field(namespace), field(""), field("sha512"), field(new Uint8Array(64).fill(17)),
]).buffer
const authentication = (input: { publicKey: string; user: string; method?: string; suffix?: Uint8Array }) => Bytes.concat([
  field(new Uint8Array(32).fill(29)), Uint8Array.of(50), field(input.user), field("ssh-connection"),
  field(input.method ?? "publickey"), Uint8Array.of(1), field("ssh-ed25519"), field(blob(input.publicKey)),
  ...(input.suffix ? [input.suffix] : []),
]).buffer
const hostBound = {
  method: "publickey-hostbound-v00@openssh.com",
  suffix: field(Bytes.concat([field("ssh-ed25519"), field(new Uint8Array(32).fill(41))])),
}

async function verify(input: { request: SignRequest; signature: ArrayBuffer }) {
  const { publicKey, data } = input.request
  const bytes = new Uint8Array(input.signature)
  const raw = bytes.slice(-64)
  expect(bytes).toEqual(Bytes.concat([field("ssh-ed25519"), field(raw)]))
  const key = await crypto.subtle.importKey("raw", blob(publicKey).slice(-32), "Ed25519", false, ["verify"])
  expect(await crypto.subtle.verify("Ed25519", key, raw, data)).toBe(true)
  expect(await crypto.subtle.verify("Ed25519", key, raw, new Uint8Array(1))).toBe(false)
}

test("only internal provisioning creates a key, concurrent callers get the stored winner and login reads only public fields", async () => {
  const { app, person, rows, functions, provision } = fixture()
  for (const fn of [functions.ensure, functions.store, functions.lookup, functions.sealedKey]) expect(fn.isInternal).toBe(true)
  expect(await person.action(publicKeyOf, {})).toBeNull()
  expect(await rows()).toHaveLength(0)
  const results = await Promise.all([provision(), provision(), provision()])
  const first = results[0]!
  expect(first.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]{68} jive\.sh$/)
  expect(results).toEqual([first, first, first])
  expect(await provision()).toEqual(first)
  expect(await person.action(publicKeyOf, {})).toEqual({ organization, organizationId, publicKey: first.publicKey })
  const stored = await rows()
  expect(stored).toHaveLength(1)
  expect(stored[0]!.keyVersion).toBe(1)
  expect(stored[0]!.sealed).toMatch(/^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/)
  expect(Object.keys(stored[0]!).sort()).toEqual(["_creationTime", "_id", "keyVersion", "organizationId", "publicKey", "sealed"])
  expect(await app.action(makeFunctionReference<"action">("renamed:ensure"), {})).toEqual(first)
  const other = await app.action(makeFunctionReference<"action", {}, Published>("other:ensure"), {})
  expect(other.publicKey).not.toBe(first.publicKey)
  expect(await rows()).toHaveLength(2)
  await expect(person.action(makeFunctionReference<"action">("other:publicKey"), {})).rejects.toThrow(unavailable)
})

test("an unusable deployment key cannot create or replace an organization key", async () => {
  const { state, provision, rows, person } = fixture({ owner: true })
  const saved = state.connectionKey
  state.connectionKey = undefined
  await expect(provision()).rejects.toThrow(unavailable)
  expect(await rows()).toHaveLength(0)
  state.connectionKey = saved
  const original = await provision()
  const request = { publicKey: original.publicKey, use: file, data: signedFile(file.namespace) }
  for (const replacement of [undefined, saved!.replace(/^1:/, "2:"), Redacted.value(newConnectionKey())]) {
    state.connectionKey = replacement
    await expect(person.action(sign, request)).rejects.toThrow(unavailable)
    expect(await provision()).toEqual(original)
  }
  state.connectionKey = saved
  await verify({ request, ...await person.action(sign, request) })
})

test("a sealed key cannot move to a different tenant or a different public key", async () => {
  const { app, provision, rows, person } = fixture({ owner: true })
  const foreign = await app.action(makeFunctionReference<"action", {}, Published>("other:ensure"), {})
  const source = (await rows())[0]!
  await expect(app.mutation(makeFunctionReference<"mutation">("ssh:store"), {
    ...foreign, sealed: source.sealed, keyVersion: source.keyVersion,
  })).rejects.toThrow(unavailable)
  expect(await rows()).toHaveLength(1)
  const own = await provision()
  const target = (await rows()).find((row) => row.organizationId === own.organizationId)!
  for (const sealed of [source.sealed, target.sealed]) {
    await app.run((ctx) => ctx.db.patch(target._id, { sealed, publicKey: foreign.publicKey }))
    await expect(person.action(sign, { publicKey: foreign.publicKey, use: file, data: signedFile(file.namespace) })).rejects.toThrow(unavailable)
  }
})

test("a rename changes the login name without replacing the key or accepting the old identity", async () => {
  let currentName = organization
  const { app, person, provision } = fixture({ authority: {
    currentMember: async () => ({ organization: currentName, organizationId, account, role: member.role, expiresAt: expiresAt() }),
  } })
  const published = await provision()
  expect(await person.action(publicKeyOf, {})).toEqual({ ...published, organization })
  currentName = "renamed"
  await expect(person.action(publicKeyOf, {})).rejects.toThrow(unavailable)
  const renamed = makeFunctionReference<"action">("renamed:publicKey")
  await expect(person.action(renamed, {})).rejects.toThrow(unavailable)
  expect(await app.withIdentity({ ...member, organization: currentName }).action(renamed, {}))
    .toEqual({ ...published, organization: currentName })
})

test("a live session must match the exact organization, role and account even with a cached key", async () => {
  const { app, provision, state } = fixture()
  const { publicKey } = await provision()
  const request = { publicKey, data: signedFile("git"), use: git }
  const identities = [
    { ...member, issuer: "untrusted" }, { ...member, organization: "ACME" }, { ...member, organization: "../acme" },
    { ...member, organization: "old-name" }, { ...member, subject: "other" }, { ...member, role: "owner" },
    { ...member, device: "machine" }, { ...member, purpose: "work" }, { ...member, issuer: "https://token.actions.githubusercontent.com" },
  ]
  for (const actor of [app, ...identities.map((identity) => app.withIdentity(identity))]) {
    await expect(actor.action(publicKeyOf, {})).rejects.toThrow(unavailable)
    await expect(actor.action(sign, request)).rejects.toThrow(unavailable)
  }
  expect(state.reads).toHaveLength(0)
})

test("no authority, revoked membership and expired sessions deny reads and signing without revealing a diagnostic", async () => {
  for (const authority of [null, { currentMember: async () => null },
    { currentMember: async () => ({ account, organization, organizationId, role: member.role, expiresAt: Date.now() - 1 }) },
    { currentMember: async () => { throw new Error("private diagnostic") } }]) {
    const { person, provision } = fixture({ authority })
    const { publicKey } = await provision()
    await expect(person.action(publicKeyOf, {})).rejects.toThrow(unavailable)
    await expect(person.action(sign, { publicKey, use: file, data: signedFile(file.namespace) })).rejects.toThrow(unavailable)
  }
})

test("login withholds a public key when membership ends during the read", async () => {
  let checked = false
  const { person, provision } = fixture({ authority: {
    currentMember(input) {
      if (checked) return Promise.resolve(null)
      checked = true
      return currentMember(input)
    },
  } })
  await provision()
  await expect(person.action(publicKeyOf, {})).rejects.toThrow(unavailable)
})

test("an organization named account uses its stable ID, never a local key filename as identity", async () => {
  const { person, provision } = fixture({ organization: "account", owner: true, authority: {
    currentMember: async () => ({ organization: "account", organizationId, account, role: "owner", expiresAt: expiresAt() }),
  } })
  const published = await provision()
  expect(await person.action(publicKeyOf, {})).toEqual({ ...published, organization: "account" })
  const request = { publicKey: published.publicKey, use: file, data: signedFile(file.namespace) }
  await verify({ request, ...await person.action(sign, request) })
  await expect(person.action(sign, { ...request, publicKey: "~/.jive/ssh/account.pub" })).rejects.toThrow(unavailable)
})

test("the same organization key signs Git and authenticates transport with a live read and separate operation proof", async () => {
  const { person, provision, state } = fixture()
  const { publicKey } = await provision()
  for (const operation of ["sign", "fetch", "push"] as const) {
    const connection = operation === "sign" ? "first" : "second"
    const request = {
      publicKey, use: { ...git, operation, connectionId: `host:${connection}` },
      data: operation === "sign" ? signedFile("git") :
        authentication({ publicKey, user: "git", ...(operation === "push" ? hostBound : {}) }),
    }
    const response = await person.action(sign, request)
    expect(Object.keys(response)).toEqual(["signature"])
    await verify({ request, ...response })
    const expected = { connection, caller: { organization, holder: `account:${account}` }, id: repository.id }
    expect(state.reads.splice(0)).toEqual(Array(4).fill(expected))
  }
})

test("a registration conflict or partial registration excludes only that connection and is checked again before releasing a signature", async () => {
  const { person, provision, state } = fixture({ authority: { currentMember,
    authorizeRepositoryUse: async ({ use }) => {
      state.unregistered.add("first")
      return { ...use, expiresAt: expiresAt() }
    },
  } })
  const { publicKey } = await provision()
  const request = { publicKey, use: git, data: signedFile("git") }
  await expect(person.action(sign, request)).rejects.toThrow(unavailable)
  expect(state.reads).toHaveLength(2)
  await expect(person.action(sign, request)).rejects.toThrow(unavailable)
  const other = { ...request, use: { ...git, connectionId: "host:second" } }
  await verify({ request: other, ...await person.action(sign, other) })
})

test("repository reads cannot substitute for an operation grant, even for a matching repository", async () => {
  const { person, provision, state } = fixture({ authority: { currentMember } })
  const { publicKey } = await provision()
  await expect(person.action(sign, { publicKey, use: git, data: signedFile("git") })).rejects.toThrow(unavailable)
  expect(state.reads).toHaveLength(0)
})

test("a detached or disabled connection, denied read, rename, transfer or replacement prevents signing", async () => {
  const { person, provision, state } = fixture()
  const { publicKey } = await provision()
  const request = { publicKey, use: git, data: signedFile("git") }
  for (const connectionId of ["missing:first", "host:foreign", "host:"]) {
    await expect(person.action(sign, { ...request, use: { ...git, connectionId } })).rejects.toThrow(unavailable)
  }
  for (const flag of ["attached", "enabled", "canRead"] as const) {
    state[flag] = false
    await expect(person.action(sign, request)).rejects.toThrow(unavailable)
    state[flag] = true
  }
  state.connectionExpiresAt = Date.now() - 1
  await expect(person.action(sign, request)).rejects.toThrow(unavailable)
  state.connectionExpiresAt = null
  const original = state.resource
  for (const change of [{ id: "acme/other" }, { name: "other" }, { organization: "foreign" },
    { immutableId: "123" }, { ownerImmutableId: "987" }]) {
    state.resource = { ...original, ...change }
    await expect(person.action(sign, request)).rejects.toThrow(unavailable)
  }
})

test("an authority decision for different bytes, operation, caller, key or repository cannot be replayed", async () => {
  for (const change of [
    { account: "other" }, { organizationId: "tenant-2" }, { organization: "other" }, { role: "owner" as const },
    { connectionId: "host:second" }, { providerAccountId: "host-2" }, { operation: "push" as const },
    { repository: { ...repository, immutableId: "71" } }, { repository: { ...repository, ownerImmutableId: "2" } },
    { repository: { ...repository, id: "acme/other" } }, { publicKey: "different" }, { data: signedFile("another") },
    { expiresAt: Date.now() - 1 },
  ]) {
    const { person, provision } = fixture({ authority: { currentMember,
      authorizeRepositoryUse: async ({ use }) => ({ ...use, expiresAt: expiresAt(), ...change }),
    } })
    const { publicKey } = await provision()
    await expect(person.action(sign, { publicKey, use: git, data: signedFile("git") })).rejects.toThrow(unavailable)
  }
})

test("changes while signing withhold the signature and the next call must reauthorize", async () => {
  for (const change of ["membership", "grant", "repository", "read", "connection", "deployment"]) {
    let revoked = false
    const { person, provision, state } = fixture({ authority: {
      currentMember: (input) => revoked && change === "membership" ? Promise.resolve(null) : currentMember(input),
      authorizeRepositoryUse: async ({ use }) => {
        if (revoked && change === "grant") return null
        revoked = true
        if (change === "repository") state.resource.immutableId = "replacement"
        if (change === "read") state.canRead = false
        if (change === "connection") state.providerAccountId = "replacement"
        if (change === "deployment" && use.providerAccountId === "host-1") state.connectionKey = Redacted.value(newConnectionKey())
        return { ...use, expiresAt: expiresAt() }
      },
    } })
    const { publicKey } = await provision()
    const request = { publicKey, use: git, data: signedFile("git") }
    await expect(person.action(sign, request)).rejects.toThrow(unavailable)
    if (change === "membership" || change === "grant") await expect(person.action(sign, request)).rejects.toThrow(unavailable)
  }
})

test("owners can use SSH and sign files without a repository, but ownership alone cannot authorize Git", async () => {
  const { person, provision, state } = fixture({ owner: true })
  state.attached = state.enabled = state.canRead = false
  const { publicKey } = await provision()
  const hostRequest = { publicKey, use: ssh, data: authentication({ publicKey, user: ssh.user }) }
  const boundRequest = { publicKey, use: ssh, data: authentication({ publicKey, user: ssh.user, ...hostBound }) }
  const fileRequest = { publicKey, use: file, data: signedFile(file.namespace) }
  const sha256 = { ...fileRequest, data: Bytes.concat([
    text("SSHSIG"), field(file.namespace), field(""), field("sha256"), field(new Uint8Array(32).fill(23)),
  ]).buffer }
  for (const request of [hostRequest, boundRequest, fileRequest, sha256]) await verify({ request, ...await person.action(sign, request) })
  await expect(person.action(sign, { publicKey, use: git, data: signedFile("git") })).rejects.toThrow(unavailable)
  for (const operation of ["fetch", "push"] as const) {
    await expect(person.action(sign, { publicKey, use: { ...git, operation }, data: authentication({ publicKey, user: "git" }) }))
      .rejects.toThrow(unavailable)
  }
  expect(state.reads).toHaveLength(0)
})

test("host-bound authentication requires the exact method and one complete Ed25519 host key, without changing grants", async () => {
  const { person, provision } = fixture({ owner: true })
  const { publicKey } = await provision()
  const fields = { publicKey, user: ssh.user, ...hostBound }
  const { suffix } = hostBound
  for (const invalid of [
    { method: "publickey" }, { method: "publickey-hostbound-v01@openssh.com" },
    { suffix: new Uint8Array() }, { suffix: suffix.slice(0, -1) },
    { suffix: Bytes.concat([suffix, suffix]) }, { suffix: Bytes.concat([suffix, Uint8Array.of(0)]) },
    { suffix: field(Bytes.concat([field("ssh-ed25519"), field(new Uint8Array(31))])) },
    { suffix: field(Bytes.concat([field("ssh-unknown"), field(new Uint8Array(32))])) },
    { user: "other" },
  ]) {
    await expect(person.action(sign, { publicKey, use: ssh, data: authentication({ ...fields, ...invalid }) }))
      .rejects.toThrow(unavailable)
  }
  const data = authentication({ ...fields, user: "git" })
  await expect(person.action(sign, { publicKey, use: { ...ssh, user: "git" }, data })).rejects.toThrow(unavailable)
  await expect(person.action(sign, { publicKey, use: { ...git, operation: "fetch" }, data })).rejects.toThrow(unavailable)
  const member = fixture()
  const key = await member.provision()
  await expect(member.person.action(sign, {
    publicKey: key.publicKey, use: ssh, data: authentication({ ...fields, publicKey: key.publicKey }),
  })).rejects.toThrow(unavailable)
})

test("Git authority alone cannot sign files or authenticate to a server, including the git user", async () => {
  const { person, provision, state } = fixture({ authority: { currentMember, authorizeRepositoryUse: permissions.authorizeRepositoryUse } })
  const { publicKey } = await provision()
  for (const user of ["git", ssh.user]) {
    await expect(person.action(sign, { publicKey, use: { ...ssh, user }, data: authentication({ publicKey, user }) })).rejects.toThrow(unavailable)
  }
  await expect(person.action(sign, { publicKey, use: file, data: signedFile(file.namespace) })).rejects.toThrow(unavailable)
  expect(state.reads).toHaveLength(0)
})

test("even a permissive fixture cannot sign arbitrary data, switch keys or cross the SSH and Git namespaces", async () => {
  const { app, person, provision } = fixture({ owner: true, authority: { ...permissions, currentMember: currentOwner } })
  const { publicKey } = await provision()
  const other = await app.action(makeFunctionReference<"action", {}, Published>("other:ensure"), {})
  const transport = authentication({ publicKey, user: "git" })
  const requests: SignRequest[] = [
    { publicKey, use: git, data: text("anything").buffer },
    { publicKey, use: git, data: transport },
    { publicKey, use: git, data: signedFile("file") },
    { publicKey, use: git, data: Bytes.concat([new Uint8Array(signedFile("git")), Uint8Array.of(1)]).buffer },
    { publicKey, use: { ...git, operation: "fetch" }, data: signedFile("git") },
    { publicKey, use: { ...git, operation: "push" }, data: authentication({ publicKey: other.publicKey, user: "git" }) },
    { publicKey: other.publicKey, use: git, data: signedFile("git") },
    { publicKey, use: ssh, data: authentication({ publicKey, user: "root" }) },
    { publicKey, use: ssh, data: signedFile("release") },
    { publicKey, use: { operation: "ssh", user: "git" }, data: transport },
    { publicKey, use: { operation: "ssh", user: "GIT" }, data: authentication({ publicKey, user: "GIT" }) },
    { publicKey, use: ssh, data: authentication({ publicKey: other.publicKey, user: ssh.user }) },
    { publicKey, use: ssh, data: Bytes.concat([new Uint8Array(authentication({ publicKey, user: ssh.user })), Uint8Array.of(1)]).buffer },
    { publicKey, use: file, data: signedFile("other") },
    { publicKey, use: file, data: text("arbitrary").buffer },
    { publicKey, use: file, data: signedFile("git") },
    { publicKey, use: { operation: "file", namespace: "git" }, data: signedFile("git") },
  ]
  for (const request of requests) await expect(person.action(sign, request)).rejects.toThrow(unavailable)
  await expect(person.action(makeFunctionReference<"action">("ssh:sign"), {
    ...requests[0], data: signedFile("git"), caller: { holder: "account:other" },
  })).rejects.toThrow()
})

const deployment = "https://acme-123.convex.cloud"
const membershipCheck = "A".repeat(43)

function managedFixture() {
  const identity = {
    ...member, role: "owner", organizationId, deployment, membershipCheck, membershipExpiresAt: expiresAt(),
  }
  const state = {
    deployment,
    calls: [] as Array<{ url: string; authorization: string | null; redirect?: string; body: string }>,
    change: {} as Record<string, unknown>,
    revokeAt: Infinity,
    status: 200,
    offline: false,
  }
  const authority = issuerMembership({
    readDeployment: () => state.deployment,
    request: async (url, init) => {
      state.calls.push({
        url: String(url), authorization: new Headers(init?.headers).get("authorization"),
        redirect: init?.redirect, body: String(init?.body),
      })
      if (state.offline) throw new Error("private issuer diagnostic")
      const { membershipCheck: reference, ...confirmed } = JSON.parse(String(init?.body)).args[0]
      const revoked = state.calls.length >= state.revokeAt || reference !== membershipCheck
      return Response.json({ status: "success", value: revoked ? null : { ...confirmed, ...state.change } }, { status: state.status })
    },
  })
  const { app, provision, rows } = fixture({ authority })
  return { app, provision, rows, identity, state, owner: app.withIdentity(identity) }
}

test("the issuer confirms every key read and owner signature twice with a fresh nonce and no bearer credential", async () => {
  const { app, owner, identity, state, provision } = managedFixture()
  const published = await provision()
  expect(state.calls).toHaveLength(0)
  const reader = app.withIdentity({ ...identity, role: "member" })
  expect(await reader.action(publicKeyOf, {})).toEqual({ ...published, organization })
  const { publicKey } = published
  const host = { publicKey, use: ssh, data: authentication({ publicKey, user: ssh.user }) }
  const release = { publicKey, use: file, data: signedFile(file.namespace) }
  for (const request of [host, release]) await verify({ request, ...await owner.action(sign, request) })
  expect(state.calls).toHaveLength(6)
  const nonces = new Set<string>()
  for (const [index, call] of state.calls.entries()) {
    expect(call.url).toBe(WORKER_ISSUER + "/api/mutation")
    expect(call.authorization).toBeNull()
    expect(call.redirect).toBe("error")
    const body = JSON.parse(call.body)
    const nonce = body.args[0].nonce
    expect(nonce).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
    nonces.add(nonce)
    expect(body).toEqual({
      path: "organizations:currentMember", format: "convex_encoded_json",
      args: [{ organization, organizationId, deployment, account, role: index < 2 ? "member" : "owner",
        membershipCheck, expiresAt: identity.membershipExpiresAt, nonce }],
    })
  }
  expect(nonces.size).toBe(6)
  for (const request of [host, release]) await expect(reader.action(sign, request)).rejects.toThrow(unavailable)
  await expect(owner.action(sign, { publicKey, use: git, data: signedFile("git") })).rejects.toThrow(unavailable)
})

test("unbound, expired, misdirected and non-person identities never reach the issuer or create a key", async () => {
  const { app, identity, state, rows } = managedFixture()
  for (const invalid of [
    member, { ...identity, issuer: "https://foreign.test" }, { ...identity, organizationId: "other" },
    { ...identity, deployment: "https://foreign-123.convex.cloud" }, { ...identity, organization: "other" },
    { ...identity, membershipCheck: "invalid" }, { ...identity, membershipExpiresAt: Date.now() - 1 },
    { ...identity, purpose: "work" }, { ...identity, device: "device" },
  ]) await expect(app.withIdentity(invalid).action(publicKeyOf, {})).rejects.toThrow(unavailable)
  state.deployment = "https://untrusted.test"
  await expect(app.withIdentity({ ...identity, deployment: state.deployment }).action(publicKeyOf, {})).rejects.toThrow(unavailable)
  expect(state.calls).toHaveLength(0)
  expect(await rows()).toHaveLength(0)
})

test("a changed issuer response, replayed nonce or failed membership check discloses neither the public key nor issuer diagnostics", async () => {
  const { owner, state, provision } = managedFixture()
  const published = await provision()
  expect(await owner.action(publicKeyOf, {})).toEqual({ ...published, organization })
  const previous = JSON.parse(state.calls[0]!.body).args[0]
  for (const change of [
    { role: "member" }, { account: "other" }, { organizationId: "other" }, { organization: "other" },
    { deployment: "https://other-123.convex.cloud" }, { expiresAt: Date.now() - 1 }, { nonce: previous.nonce },
    { membershipCheck }, { role: null },
  ]) {
    state.change = change
    await expect(owner.action(publicKeyOf, {})).rejects.toThrow(unavailable)
  }
  state.change = {}
  state.status = 560
  await expect(owner.action(publicKeyOf, {})).rejects.toThrow(unavailable)
  state.status = 200
  state.offline = true
  await expect(owner.action(publicKeyOf, {})).rejects.toThrow(unavailable)
})

test("revocation during a key read, SSH authentication or file signing withholds the result and blocks reuse", async () => {
  for (const operation of ["read", "ssh", "file"]) {
    const { owner, state, provision } = managedFixture()
    const { publicKey } = await provision()
    state.revokeAt = 2
    const call = () => operation === "read" ? owner.action(publicKeyOf, {})
      : owner.action(sign, operation === "ssh"
        ? { publicKey, use: ssh, data: authentication({ publicKey, user: ssh.user }) }
        : { publicKey, use: file, data: signedFile(file.namespace) })
    await expect(call()).rejects.toThrow(unavailable)
    expect(state.calls).toHaveLength(2)
    await expect(call()).rejects.toThrow(unavailable)
    expect(state.calls).toHaveLength(3)
  }
})
