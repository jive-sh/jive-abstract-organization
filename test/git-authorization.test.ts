import { expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, queryGeneric, type FunctionHandle } from "convex/server"
import { v } from "convex/values"
import { Bytes, Option, Redacted } from "effect"
import { gitHost } from "jive-abstract-resource-provider-git-host"
import { organizationSshFunctions, organizationSshTables, type OrganizationSshAuthority } from "../app/index"
import type { SignRequest } from "../app/ssh/authority"
import { validSshMessage } from "../app/ssh/wire"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { newConnectionKey } from "../src/deploy/convex-deployer"

const organization = "acme"
const organizationId = "tenant-acme"
const account = "member-7"
const host = "github.com"
const repository = { id: "team/site", immutableId: "42", ownerImmutableId: "9" }
const other = { ...repository, id: "team/library", immutableId: "43" }
const gitIdentity = { name: "Connected Author", email: "author@example.test" }
const unavailable = "Organization SSH access is unavailable."
type Published = { organizationId: string; publicKey: string }
type Proof = NonNullable<Awaited<ReturnType<NonNullable<OrganizationSshAuthority["authorizeRepositoryUse"]>>>>
const ensure = makeFunctionReference<"action", {}, Published>("ssh:ensure")
const sign = makeFunctionReference<"action", SignRequest, { signature: ArrayBuffer }>("ssh:sign")
const field = (value: string | Uint8Array) => {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value
  const size = Buffer.alloc(4)
  size.writeUInt32BE(bytes.length)
  return Bytes.concat([size, bytes])
}
const digest = (byte: number) => Bytes.concat([
  new TextEncoder().encode("SSHSIG"), field("git"), field(""), field("sha512"), field(new Uint8Array(64).fill(byte)),
]).buffer
const userauth = (publicKey: string) => Bytes.concat([
  field(new Uint8Array(32).fill(5)), Uint8Array.of(50), field("git"), field("ssh-connection"),
  field("publickey"), Uint8Array.of(1), field("ssh-ed25519"), field(Buffer.from(publicKey.split(" ")[1]!, "base64")),
]).buffer

/** Both connections have a read grant. Only the first account holds the key. No registration writer is installed. */
async function fixture(options: { owner?: boolean; withoutVerifier?: boolean } = {}) {
  const member = {
    account, organization, organizationId, role: options.owner ? "owner" as const : "member" as const,
    expiresAt: Date.now() + 60_000,
  }
  const configuration = { name: organization, repositories: [{ host, ...repository }, { host, ...other }] }
  const environment: Record<string, string> = {}
  const state = {
    maybeProof: Option.none<Proof>(), proofs: 0, keyReads: 0, afterProof: () => {},
    registeredAccount: "provider-1", registeredTenant: organizationId, replaceKey: false,
    registered: true, granted: true, currentMember: true, providerHost: host,
    author: { ...gitIdentity }, secondAccount: "provider-2",
    reads: [] as object[], registrations: [] as object[], authors: [] as object[],
  }
  const authority: OrganizationSshAuthority = {
    currentMember: async () => state.currentMember ? member : null,
  }
  if (!options.withoutVerifier) {
    // This fixture knows a single approved operation ahead of time. Never derive the answer from the request.
    authority.authorizeRepositoryUse = async () => {
      state.proofs++
      state.afterProof()
      return Option.getOrNull(state.maybeProof)
    }
  }
  const connectionKey = Redacted.value(newConnectionKey())
  const functions = organizationSshFunctions({
    module: "ssh", organization, organizationId, configuration, environment, authority,
    installed: [{ mount: "host", identity: { system: "example", name: "Host", connect: null } }],
    components: componentsGeneric(), readConnectionKey: () => {
      state.keyReads++
      return connectionKey
    },
  })
  const app = convexTest(defineSchema(organizationSshTables), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/ssh.ts": async () => functions,
  })
  app.registerComponent("host", defineSchema({}), {
    "./host/_generated/api.ts": async () => ({}),
    "./host/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => [{ provider: "git-host", type: "repository", permissions: ["read"] }] }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: (_ctx, args) => args.organization === organization ? ["first", "second"].map((connection) => ({
          connection, account: { id: connection === "first" ? "provider-1" : state.secondAccount, name: "same display name" },
          expiresAt: null, resources: [{ provider: "git-host", resourceType: "repository" }],
        })) : [],
      }),
      organizationSshRegistration: actionGeneric({
        args: { ...gitHost.connectionHooks.commitIdentity.args.fields, lookup: v.string() },
        handler: async (ctx, { lookup, ...read }) => {
          state.registrations.push(read)
          const key = await ctx.runQuery(lookup as FunctionHandle<"query", {}, Published | null>, {})
          if (!key || !state.registered) return { status: "authorizationRequired" }
          return {
            status: "registered", accountId: state.registeredAccount, organizationId: state.registeredTenant,
            publicKey: state.replaceKey ? "other-key" : key.publicKey,
          }
        },
      }),
      commitIdentity: actionGeneric({
        args: gitHost.connectionHooks.commitIdentity.args.fields,
        handler: (_ctx, read) => {
          state.authors.push(read)
          return { status: "found", gitIdentity: state.author }
        },
      }),
    }),
    "./host/repositories.ts": async () => ({
      get: actionGeneric({
        args: { connection: v.string(), caller: v.object({ organization: v.string(), holder: v.string() }), id: v.string() },
        handler: (_ctx, read) => {
          state.reads.push(read)
          const resource = [repository, other].find(({ id }) => id === read.id)
          if (!state.granted || !resource) return { status: "refused", code: "accessDenied", reason: "private diagnostic" }
          return { status: "found", resource: {
            ...resource, organization: "team", name: resource.id.split("/")[1]!, url: "https://" + state.providerHost + "/" + read.id,
            defaultBranch: "main", protected: true, visibility: "private",
          } }
        },
      }),
    }),
  })
  const { publicKey } = await app.action(ensure, {})
  state.keyReads = 0
  const person = app.withIdentity({ issuer: WORKER_ISSUER, subject: account, role: member.role, organization })
  const send = (request: SignRequest) => person.action(sign, request)
  const use = { operation: "fetch" as const, connectionId: "host:first", repository }
  const fetch = { publicKey, use, data: userauth(publicKey) }
  const signing = { publicKey, use: { ...use, operation: "sign" as const }, data: digest(7) }
  const target = { ...member, host, providerAccountId: "provider-1", publicKey, ...use }
  const transportProof = { ...target, data: userauth(publicKey) }
  const signingProof = { ...target, operation: "sign" as const, gitIdentity, data: digest(7) }
  return { configuration, environment, state, send, fetch, signing, transportProof, signingProof }
}

const pinned = {
  caller: { organization, holder: "account:" + account }, id: repository.id,
  pin: { repositoryImmutableId: repository.immutableId, ownerImmutableId: repository.ownerImmutableId },
}

test("a live registration for a different account cannot authorize the selected connection, even with its own proof", async () => {
  const { state, send, fetch, signing, transportProof, signingProof } = await fixture()
  const connectionId = "host:second"
  for (const { request, proof } of [{ request: fetch, proof: transportProof }, { request: signing, proof: signingProof }]) {
    state.maybeProof = Option.some({ ...proof, connectionId, providerAccountId: "provider-2" })
    await expect(send({ ...request, use: { ...request.use, connectionId } })).rejects.toThrow(unavailable)
    expect(state.registrations.splice(0)).toEqual([{ ...pinned, connection: "second" }])
  }
  expect(state.proofs).toBe(0)
  expect(state.keyReads).toBe(0)
  // An independent connection to the same host account is eligible only under its own current proof.
  state.secondAccount = "provider-1"
  const second = { ...fetch, use: { ...fetch.use, connectionId } }
  state.maybeProof = Option.some(transportProof)
  await expect(send(second)).rejects.toThrow(unavailable)
  state.maybeProof = Option.some({ ...transportProof, connectionId })
  expect((await send(second)).signature.byteLength).toBeGreaterThan(0)
})

test("a deployment pin cannot declare a repository and a hostless request must identify exactly one declaration", async () => {
  const { configuration, environment, state, send, fetch, transportProof } = await fixture()
  state.maybeProof = Option.some(transportProof)
  environment.ORGANIZATION_SOURCE_REPOSITORY = repository.id
  environment.ORGANIZATION_SOURCE_REPOSITORY_ID = repository.immutableId
  environment.ORGANIZATION_GITHUB_OWNER_ID = repository.ownerImmutableId
  const declared = { host, ...repository }
  for (const declarations of [
    [], [{ host, ...other }], [{ ...declared, immutableId: "777" }], [{ ...declared, ownerImmutableId: "99" }],
    [declared, { ...declared, host: "mirror.example" }], [declared, declared],
  ]) {
    configuration.repositories = declarations
    await expect(send(fetch)).rejects.toThrow(unavailable)
  }
  configuration.repositories = [declared]
  environment.ORGANIZATION_SOURCE_REPOSITORY_ID = "777"
  await expect(send(fetch)).rejects.toThrow(unavailable)
  expect(state.reads).toHaveLength(0)
  environment.ORGANIZATION_SOURCE_REPOSITORY_ID = repository.immutableId
  state.providerHost = "mirror.example"
  await expect(send(fetch)).rejects.toThrow(unavailable)
  expect(state.registrations).toHaveLength(0)
  expect(state.keyReads).toBe(0)
})

test("identical userauth bytes fit fetch, push and another declared repository but cannot transfer an approved operation", async () => {
  const { state, send, fetch, transportProof } = await fixture()
  state.maybeProof = Option.some(transportProof)
  for (const use of [{ ...fetch.use, operation: "push" as const }, { ...fetch.use, repository: other }]) {
    const request = { ...fetch, use }
    expect(validSshMessage(request)).toBe(true)
    await expect(send(request)).rejects.toThrow(unavailable)
  }
  expect(state.proofs).toBe(2)
  expect(state.keyReads).toBe(0)
  expect((await send(fetch)).signature.byteLength).toBeGreaterThan(0)
  expect(state.authors).toHaveLength(0)
})

test("a Git SSHSIG digest cannot prove its repository, author, host or original content", async () => {
  const { state, send, signing, signingProof } = await fixture()
  const request = { ...signing, use: { ...signing.use, repository: other } }
  expect(validSshMessage(request)).toBe(true)
  state.maybeProof = Option.some(signingProof)
  await expect(send(request)).rejects.toThrow(unavailable)
  await expect(send({ ...signing, data: digest(8) })).rejects.toThrow(unavailable)
  state.maybeProof = Option.some({ ...signingProof, host: "mirror.example" })
  await expect(send(signing)).rejects.toThrow(unavailable)
  state.maybeProof = Option.some(signingProof)
  state.author.email = "someone-else@example.test"
  await expect(send(signing)).rejects.toThrow(unavailable)
  expect(state.keyReads).toBe(0)
  state.author = { ...gitIdentity }
  expect((await send(signing)).signature.byteLength).toBeGreaterThan(0)
  expect(state.authors.at(-1)).toEqual({ ...pinned, connection: "first" })
  expect(state.registrations.at(-1)).toEqual({ ...pinned, connection: "first" })
})

test("membership and ownership both fail closed without independent evidence of the actual Git operation", async () => {
  for (const owner of [false, true]) {
    const { state, send, fetch, signing } = await fixture({ owner, withoutVerifier: true })
    for (const request of [fetch, { ...fetch, use: { ...fetch.use, operation: "push" as const } }, signing]) {
      await expect(send(request)).rejects.toThrow(unavailable)
    }
    expect(state.keyReads).toBe(0)
  }
})

test("revocation during the final proof withholds the signature and prevents reuse", async () => {
  for (const change of ["registration", "account", "organization", "key", "member", "read", "declaration", "author"]) {
    const { configuration, state, send, signing, signingProof } = await fixture()
    state.maybeProof = Option.some(signingProof)
    state.afterProof = () => {
      if (state.proofs !== 2) return
      if (change === "registration") state.registered = false
      if (change === "account") state.registeredAccount = "provider-2"
      if (change === "organization") state.registeredTenant = "tenant-2"
      if (change === "key") state.replaceKey = true
      if (change === "member") state.currentMember = false
      if (change === "read") state.granted = false
      if (change === "declaration") configuration.repositories = []
      if (change === "author") state.author.name = "Different Author"
    }
    await expect(send(signing)).rejects.toThrow(unavailable)
    expect(state.proofs).toBe(2)
    expect(state.keyReads).toBe(1)
    await expect(send(signing)).rejects.toThrow(unavailable)
    expect(state.keyReads).toBe(1)
  }
})
