import { afterEach, beforeEach, expect, test } from "bun:test"
import { convexTest } from "convex-test"
import {
  actionGeneric, componentsGeneric, defineSchema, internalQueryGeneric, makeFunctionReference, queryGeneric,
  type FunctionHandle,
} from "convex/server"
import { v, type Infer } from "convex/values"
import { githubGitHost, githubIdentity, gitHubConnectionHooks } from "jive-connector-github"
import type { GitHostKeyAuthority } from "jive-abstract-resource-provider-git-host"
import { connectorFunctions } from "../app/connectors/functions"
import { approvalArgs } from "../app/connectors/git-host-approval"
import { publicKeyLine } from "../app/ssh/wire"
import { WORKER_ISSUER } from "../app/worker-access/claims"

const mount = "github"
const organization = "acme"
const organizationId = "tenant-1"
const account = "owner-7"
const requestId = "device-request"
const attempt = "device-attempt"
const key = publicKeyLine(new Uint8Array(32).fill(7))
const repository = { provider: "git-host", resourceType: "repository" }
const requested = [repository]
const inputs = { registerOrganizationSshKey: githubGitHost.consent }
const connected = { status: "completed", step: { kind: "done", connectionId: "github:first" } }
const expires = () => Date.now() + 60_000
const owner = () => ({
  issuer: WORKER_ISSUER, subject: account, role: "owner", organization, organizationId,
  deployment: "https://fixture.convex.cloud", membershipCheck: "a".repeat(43), membershipExpiresAt: expires(),
})
const original = process.env["CONNECTION_KEY"]
beforeEach(() => { process.env["CONNECTION_KEY"] = "1:" + btoa("k".repeat(32)) })
afterEach(() => {
  if (original === undefined) delete process.env["CONNECTION_KEY"]
  else process.env["CONNECTION_KEY"] = original
})

type Check = Infer<typeof approvalArgs>
type Approval = Awaited<ReturnType<GitHostKeyAuthority["organizationSshKey"]>>
type Callback = FunctionHandle<"action", Check, Approval>
type Failure = "conflict" | "unconfirmed" | "authorizationRequired"
const action = (name: string) => makeFunctionReference<"action">("connectors:" + name)
const query = (name: string) => makeFunctionReference<"query">("connectors:" + name)

// Exercise both sides of the component boundary. The companion connector suite runs the real
// GitHub device exchange and key endpoints. This host records only the server's callback results.
function fixture() {
  const state = {
    publicKey: key, accountId: "42", attached: true, current: true, authorized: false,
    starts: 0, polls: 0, binding: undefined as string | undefined, checks: [] as Approval[],
    outcome: undefined as Failure | undefined, replay: undefined as Check | undefined,
    duringCheck: () => {}, changeTarget: (target: Check) => target,
  }
  const functions = connectorFunctions({
    organization, installed: [{ mount, identity: githubIdentity, gitHost: githubGitHost, requestedResources: true }],
    components: componentsGeneric(),
    gitHostSignIn: {
      module: "connectors",
      authority: {
        async currentMember(input) {
          if (!state.current || input.identity.subject !== account || input.identity.membershipCheck !== "a".repeat(43) ||
              input.organizationId !== organizationId || input.organization !== organization) return null
          return { organizationId, organization, role: "owner", account, expiresAt: expires() }
        },
      },
    },
  })
  const app = convexTest(defineSchema({}), {
    "./app/_generated/api.ts": async () => ({}),
    "./app/connectors.ts": async () => functions,
    "./app/ssh.ts": async () => ({
      lookup: internalQueryGeneric({ args: {}, handler: () => state.publicKey ? { organizationId, publicKey: state.publicKey } : null }),
    }),
  })
  const resource = v.object({ provider: v.string(), resourceType: v.string() })
  const device = { owner: v.string(), organization: v.string() }
  app.registerComponent(mount, defineSchema({}), {
    "./host/_generated/api.ts": async () => ({}),
    "./host/deviceSignIn.ts": async () => ({
      start: actionGeneric({
        args: { ...device, requested: v.array(resource), organizationSshKeyBinding: v.optional(v.string()) },
        handler: (_ctx, args) => {
          state.starts++
          state.binding = args.organizationSshKeyBinding
          return {
            status: "started", requestId, verificationUrl: "https://github.com/login/device",
            userCode: "ABCD-1234", expiresAt: expires(), pollAfterMs: 5000,
          }
        },
      }),
      registration: queryGeneric({
        args: { ...device, requestId: v.string() },
        handler: (_ctx, args) => {
          if (args.owner !== account || args.organization !== organization || args.requestId !== requestId) return { status: "denied" }
          return state.binding ? { status: "requested", binding: state.binding, attempt, expiresAt: expires() } : { status: "ordinary" }
        },
      }),
      poll: actionGeneric({
        args: { ...device, requestId: v.string(), uses: v.array(v.object({ organization: v.string(), reach: v.array(v.string()) })) },
        handler: () => {
          state.polls++
          return { status: "connected", account: "Different GitHub display name", connectionId: "first" }
        },
      }),
    }),
    "./host/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => [{ provider: repository.provider, type: repository.resourceType }] }),
      offers: queryGeneric({ args: {}, handler: () => [{ ...repository, label: "Repositories", description: "Code", permissions: ["read"] }] }),
      request: queryGeneric({ args: { requested: v.array(resource) }, handler: () => ({ status: "ready", warning: "Repository access." }) }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: (_ctx, args) => !state.attached || args.organization !== organization ? [] : [
          { connection: "first", resources: requested, expiresAt: null, account: { id: state.accountId, name: "Different GitHub display name" } },
          { connection: "second", resources: requested, expiresAt: null, account: { id: "99", name: "Another account" } },
        ],
      }),
      ensureOrganizationSshKey: actionGeneric({
        args: { ...approvalArgs.fields, authority: v.string() },
        handler: async (ctx, { authority, ...target }) => {
          state.replay = target
          for (const check of [() => {}, state.duringCheck]) {
            check()
            const result = await ctx.runAction(authority as Callback, state.changeTarget(target))
            state.checks.push(result)
            if (result.status !== "authorized") return result
          }
          if (state.outcome) return { status: state.outcome, purpose: "signing" }
          state.authorized = true
          return { status: "ready" }
        },
      }),
    }),
  })
  const person = app.withIdentity(owner())
  const start = (values: Record<string, string> = inputs) => person.action(action("startSignIn"), { mount, inputs: values, requested })
  const poll = () => person.action(action("pollSignIn"), { mount, requestId })
  return { app, person, state, start, poll }
}

test("the installed connector advertises a separate consent choice and verifies the signed-in owner through completion", async () => {
  expect(typeof gitHubConnectionHooks).toBe("function")
  const { app, person, start, poll, state } = fixture()
  const groups = await person.query(query("groups"), {})
  expect(groups.categories[0].connectors[0].connect.inputs).toEqual([githubGitHost.registration])
  expect(await person.query(query("request"), { mount, requested })).toEqual({ warning: "Repository access." })
  expect(await start()).toMatchObject({ status: "waiting", requestId })
  expect(state.binding).toMatch(/^[a-f0-9]{64}$/)
  expect(await poll()).toEqual(connected)
  expect(state.checks).toEqual(Array.from({ length: 2 }, () => ({ status: "authorized", accountId: "42", publicKey: key })))
  expect(state.replay?.caller).toEqual({ holder: "account:" + account, organization })
  expect(state.replay?.connection).toBe("first")
  expect(JSON.stringify(state.replay)).not.toContain("a".repeat(43))
  // The same proof in a different Convex request is no longer valid.
  expect(await app.action(action("organizationSshKey"), state.replay!)).toEqual({ status: "authorizationRequired" })
})

test("ordinary resource selection and an explicit No preserve the old device flow without enrolling a key", async () => {
  const choices: Array<Record<string, string>> = [{}, { registerOrganizationSshKey: "No" }]
  for (const values of choices) {
    const { start, poll, state } = fixture()
    state.publicKey = ""
    expect(await start(values)).toMatchObject({ status: "waiting" })
    expect(state.binding).toBeUndefined()
    expect(await poll()).toEqual(connected)
    expect(state.checks).toEqual([])
  }
})

test("neither clients nor generic connector calls can select a key, a principal, or a privileged operation", async () => {
  const { person, start, state } = fixture()
  for (const field of ["publicKey", "caller", "organizationSshKeyBinding", "authority"]) {
    expect(await start({ ...inputs, [field]: "forged" })).toMatchObject({ status: "refused" })
  }
  expect(await start({ registerOrganizationSshKey: "yes" })).toMatchObject({ status: "refused" })
  expect(await person.action(action("startSignIn"), { mount, inputs, requested: [{ ...repository, resourceType: "organization" }] }))
    .toMatchObject({ status: "refused" })
  for (const target of [
    { module: "deviceSignIn", function: "begin" }, { module: "deviceSignIn", function: "registration" },
    { module: "connection", function: "ensureOrganizationSshKey" }, { module: "connection", function: "organizationSshRegistration" },
    { module: "connection", function: "commitIdentity" },
  ]) {
    expect(await person.action(action("call"), { ...target, connection: "github:first", args: {} })).toMatchObject({ status: "refused" })
  }
  expect(state.starts).toBe(0)
  expect(state.checks).toEqual([])
})

test("a stale owner, changed organization ID or absent key cannot request GitHub key permissions", async () => {
  const { app, state, start } = fixture()
  for (const change of [{ role: "member" }, { subject: "different" }, { organizationId: "tenant-2" }, { organization: "other" }]) {
    expect(await app.withIdentity({ ...owner(), ...change }).action(action("startSignIn"), { mount, inputs, requested }))
      .toMatchObject({ status: "refused" })
  }
  state.current = false
  expect(await start()).toMatchObject({ status: "refused" })
  state.current = true
  state.publicKey = ""
  expect(await start()).toMatchObject({ status: "refused" })
  expect(state.starts).toBe(0)
})

test("a key rotation between consent and polling cannot authorize a different key", async () => {
  const { state, start, poll } = fixture()
  expect(await start()).toMatchObject({ status: "waiting" })
  state.publicKey = publicKeyLine(new Uint8Array(32).fill(8))
  expect(await poll()).toMatchObject({ status: "refused" })
  expect(state.polls).toBe(0)
})

test.each(["revocation", "detach", "account change", "key change"])("the provider callback refuses a mid-registration %s", async (change) => {
  const { state, start, poll } = fixture()
  state.duringCheck = () => {
    if (change === "revocation") state.current = false
    if (change === "detach") state.attached = false
    if (change === "account change") state.accountId = "43"
    if (change === "key change") state.publicKey = publicKeyLine(new Uint8Array(32).fill(9))
  }
  expect(await start()).toMatchObject({ status: "waiting" })
  expect(await poll()).toMatchObject({ status: "refused" })
  expect(state.checks.map(({ status }) => status)).toEqual(["authorized", "authorizationRequired"])
  expect(state.authorized).toBe(false)
})

test("a second connection on the same mount cannot redeem the owner's approval", async () => {
  const { state, start, poll } = fixture()
  state.changeTarget = (target) => ({ ...target, connection: "second" })
  expect(await start()).toMatchObject({ status: "waiting" })
  expect(await poll()).toMatchObject({ status: "refused" })
  expect(state.checks).toEqual([{ status: "authorizationRequired" }])
})

test.each(["conflict", "unconfirmed", "authorizationRequired"] as const)("a connected account with a %s result never reports completion", async (outcome) => {
  const { state, start, poll } = fixture()
  state.outcome = outcome
  expect(await start()).toMatchObject({ status: "waiting" })
  const result = await poll()
  expect(result.status).toBe("refused")
  expect(result.reason).toContain("Connected, but")
  expect(state.authorized).toBe(false)
})
