import { convexTest } from "convex-test"
import { componentsGeneric, defineSchema, makeFunctionReference } from "convex/server"
import { Equal, Option, Redacted, Schema } from "effect"
import { gitHost } from "jive-abstract-resource-provider-git-host"
import { staticSiteHost } from "jive-abstract-resource-provider-static-site-host"
import { githubGitHost, githubIdentity } from "jive-connector-github"
import type { ComponentApi as GitHub } from "jive-connector-github/_generated/component.js"
import { CODE, FakeGitHub, REDIRECT, VERIFIER } from "../../github/test/fake-github"
import type { NamedResourceRegistration } from "../app/named-resources/directory"
import { resourceOperatorFunctions } from "../app/named-resources/operator"
import { issuerMembership } from "../app/ssh/membership"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import schema from "../node_modules/jive-connector-github/dist/component/schema"
import { newConnectionKey } from "../src/deploy/convex-deployer"

interface SiteBackend {
  dispatch(path: string, request: unknown): Promise<unknown>
  setGrant(enabled: boolean): Promise<void>
  history(): string[]
  close(): void
}

// The connector exports its component types publicly. Load the functions from the same installed archive.
const modules = {
  "./github/_generated/api.js": () => import("../node_modules/jive-connector-github/dist/component/_generated/api"),
  "./github/connection.js": () => import("../node_modules/jive-connector-github/dist/component/connection"),
  "./github/deviceSignIn.js": () => import("../node_modules/jive-connector-github/dist/component/deviceSignIn"),
  "./github/organizations.js": () => import("../node_modules/jive-connector-github/dist/component/organizations"),
  "./github/repositories.js": () => import("../node_modules/jive-connector-github/dist/component/repositories"),
  "./github/sites.js": () => import("../node_modules/jive-connector-github/dist/component/sites"),
}
const organization = "acme"
const organizationId = "organization-1"
const deployment = "https://acme.convex.cloud"
const repository = { owner: "team", name: "handbook" }
const instance = `${repository.owner}/${repository.name}`
const site = { provider: staticSiteHost.kind, resourceType: "site" }
const mount = "github"

const membershipRequest = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  path: Schema.Literal("organizations:currentMember"),
  format: Schema.Literal("convex_encoded_json"),
  args: Schema.Array(Schema.JsonObject),
})), { onExcessProperty: "error" })
const validNonce = Schema.is(Schema.String.check(Schema.isUUID(4)))

function syntheticMember() {
  const member = {
    organization, organizationId, deployment, account: "account-1", role: "member" as const, expiresAt: Date.now() + 600_000,
  }
  const membershipCheck = "M".repeat(43)
  const identity = {
    issuer: WORKER_ISSUER, subject: member.account, role: member.role, organization, organizationId, deployment,
    membershipCheck, membershipExpiresAt: member.expiresAt,
  }
  const nonces = new Set<string>()
  const authority = issuerMembership({
    readDeployment: () => deployment,
    request: async (url, init) => {
      if (String(url) !== WORKER_ISSUER + "/api/mutation" || init?.method !== "POST" ||
          new Headers(init.headers).has("authorization")) return Response.error()
      const decoded = membershipRequest(init.body)
      if (Option.isNone(decoded) || decoded.value.args.length !== 1) return Response.error()
      const { nonce, ...claim } = decoded.value.args[0]!
      if (!validNonce(nonce) || nonces.has(nonce) || !Equal.equals(claim, { ...member, membershipCheck })) return Response.error()
      nonces.add(nonce)
      return Response.json({ status: "success", value: { ...member, nonce } })
    },
  })
  return { identity, authority }
}

export async function openSite(): Promise<SiteBackend> {
  const previous = {
    CONNECTION_KEY: process.env.CONNECTION_KEY,
    GITHUB_API_URL: process.env.GITHUB_API_URL,
    GITHUB_WEB_URL: process.env.GITHUB_WEB_URL,
  }
  const github = new FakeGitHub()
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    try {
      github.stop()
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  }

  try {
    const address = github.address
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(address)) throw new Error("Expected loopback GitHub")
    process.env.CONNECTION_KEY = Redacted.value(newConnectionKey())
    process.env.GITHUB_API_URL = address
    process.env.GITHUB_WEB_URL = address
    github.grantedScope = "repo"
    github.add(repository)

    const { identity, authority } = syntheticMember()
    const registrations: NamedResourceRegistration[] = []
    const actions = resourceOperatorFunctions({
      module: "namedResources", organization, organizationId, authority, registrations,
      configuration: { name: organization }, components: componentsGeneric(),
      installed: [{ mount, identity: githubIdentity, gitHost: githubGitHost, requestedResources: true }],
      // The directory checks all types advertised by this connector, including its disabled Git types.
      providers: [gitHost, staticSiteHost],
    })
    const app = convexTest(defineSchema({}), {
      "./convex/_generated/api.ts": async () => ({}),
      "./convex/namedResources.ts": async () => actions,
    })
    const { connection } = app.registerComponent<GitHub<typeof mount>>(mount, schema, modules)
    const connected = await app.action(connection.connect, {
      organization, reach: [repository.owner], requested: [site],
      blob: JSON.stringify({ code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT }),
    })
    if (connected.status !== "connected") throw new Error("GitHub fixture connection refused")
    github.seen = []
    registrations.push({
      provider: site.provider, type: site.resourceType, name: "docs", instance, connection: `${mount}:${connected.connection}`,
    })
    const person = app.withIdentity(identity)
    return {
      async dispatch(path, request) {
        if (closed || process.env.GITHUB_API_URL !== address || process.env.GITHUB_WEB_URL !== address ||
            (path !== "namedResources:index" && path !== "namedResources:call")) throw new Error("Invalid site fixture dispatch")
        try {
          return await person.action(makeFunctionReference<"action", { request: unknown }, unknown>(path), { request })
        } catch {
          throw new Error("Organization site action failed")
        }
      },
      async setGrant(enabled) {
        if (closed) throw new Error("Site fixture is closed")
        try {
          await app.mutation(connection.allow, {
            connection: connected.connection, organization, holder: `account:${identity.subject}`,
            grants: enabled ? [{ resourceType: site.resourceType, instance, permission: "administer" }] : [],
          })
        } catch {
          throw new Error("Site fixture grant replacement failed")
        }
      },
      history: () => github.seen.map(({ method, path }) => `${method} ${path}`),
      close,
    }
  } catch {
    close()
    throw new Error("Could not open the GitHub site fixture")
  }
}
