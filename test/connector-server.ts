import { actionGeneric, componentsGeneric, defineSchema, httpRouter, makeFunctionReference, mutationGeneric, queryGeneric, type GenericSchema } from "convex/server"
import { convexTest } from "convex-test"
import { Array, Option, Predicate, Record, Struct } from "effect"
import type { ConnectorConnectDeclaration } from "jive-abstract-connector"
import { githubIdentity } from "jive-connector-github"
import { JOB_TOKEN_MAX_AGE_MS } from "../app/ci-gate/claims"
import { installCiHttp } from "../app/ci-gate/http"
import { connectorCliTables } from "../app/connectors/cli-tables"
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions"
import type { InstalledConnector } from "../app/connectors/inventory"
import { resourceTables } from "../app/workflows/resources"
import { GITHUB_ACTIONS_ISSUER, PLAIN } from "./github-pipeline"

/**
 * An organization's server as the command line and CI jobs reach it: the organization's own functions over its tables,
 * and connectors that are components made here, which answer what a test says and record what they are asked to change.
 */
export const ORGANIZATION = "jive-sh"
export const GITHUB_OWNER_ID = "1001"
export const NULL = Option.getOrNull(Option.none())

export const owner = { issuer: "https://api.jive.sh", subject: "account-owner", organization: ORGANIZATION, role: "owner" }
export const otherOwner = { ...owner, subject: "account-owner-2" }
export const member = { ...owner, subject: "account-member", role: "member" }
const worker = { issuer: owner.issuer, subject: "device-1", organization: ORGANIZATION, purpose: "work", device: "device-1", deviceName: "laptop", workflows: ["reviewing"] }

const nowInSeconds = () => Math.floor(Date.now() / 1000)
export const deployJob = {
  issuer: GITHUB_ACTIONS_ISSUER, subject: "repo:jive-sh/jive:environment:Production", repository_id: "42", repository_owner_id: GITHUB_OWNER_ID, repository: "jive-sh/jive",
  workflow_ref: "jive-sh/jive/.github/workflows/pipeline.yml@refs/heads/main", job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/heads/main", event_name: "push", runner_environment: "github-hosted", environment: "Production", iat: nowInSeconds() - 30,
}
/** A job of the shared pipeline that deploys nothing. */
export const buildJob = Struct.omit(deployJob, ["environment"])
export const pullRequestJob = {
  ...buildJob, event_name: "pull_request", ref: "refs/pull/12/merge", workflow_ref: "jive-sh/jive/.github/workflows/pipeline.yml@refs/pull/12/merge",
}
/** The jobs of the shared pipeline: none of them manages anything. */
export const JOBS: ReadonlyArray<{ readonly name: string; readonly maybeIdentity: Option.Option<object> }> = [
  { name: "a deploy job", maybeIdentity: Option.some(deployJob) }, { name: "a build job", maybeIdentity: Option.some(buildJob) }, { name: "a pull request's job", maybeIdentity: Option.some(pullRequestJob) },
]
/** Every caller that is neither a person of the organization nor a job of its shared pipeline, and the call with no token at all. */
export const STRANGERS: ReadonlyArray<{ readonly name: string; readonly maybeIdentity: Option.Option<object> }> = [
  { name: "a call with no token", maybeIdentity: Option.none() },
  ...[
    { name: "an owner of another organization", identity: { ...owner, organization: "other-org" } },
    { name: "a worker", identity: worker },
    { name: "a job of another owner's repository", identity: { ...buildJob, repository_owner_id: "9999", repository: "evil/repo" } },
    { name: "a pull_request_target job", identity: { ...buildJob, event_name: "pull_request_target" } },
    { name: "a scheduled job", identity: { ...buildJob, event_name: "schedule" } },
    { name: "a job on a runner of its own", identity: { ...buildJob, runner_environment: "self-hosted" } },
    { name: "a job of another shared workflow", identity: { ...buildJob, job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/evil" } },
    { name: "a job of another workflow file", identity: { ...buildJob, workflow_ref: "jive-sh/jive/.github/workflows/other.yml@refs/heads/main" } },
    { name: "a job whose token is over an hour old", identity: { ...buildJob, iat: nowInSeconds() - JOB_TOKEN_MAX_AGE_MS / 1000 - 10 } },
    { name: "a pull request's job on a branch", identity: { ...pullRequestJob, ref: "refs/heads/main" } },
  ].map(({ name, identity }) => ({ name, maybeIdentity: Option.some(identity) })),
]

const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }
const keys = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"])
const KEY = { alg: "RS256", kid: "ci-key-1" }
const PIPELINE_KEYS = `data:application/json,${encodeURIComponent(JSON.stringify({ keys: [{ ...await crypto.subtle.exportKey("jwk", keys.publicKey), ...KEY, use: "sig" }] }))}`
const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
/** A job's token as GitHub Actions signs it for this organization. */
export const tokenOf = async ({ issuer, subject, ...claims }: typeof buildJob): Promise<string> => {
  const unsigned = `${encoded({ ...KEY, typ: "JWT" })}.${encoded({ ...claims, iss: issuer, sub: subject, aud: `jive-organization:${ORGANIZATION}`, exp: nowInSeconds() + 300 })}`
  return `${unsigned}.${Buffer.from(await crypto.subtle.sign(RSA.name, keys.privateKey, new TextEncoder().encode(unsigned))).toString("base64url")}`
}

export const DEVICE_CODE: ConnectorConnectDeclaration = { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] }
export const CREDENTIAL: ConnectorConnectDeclaration = { inputs: [], steps: [{ kind: "done" }] }
export const REDIRECT: ConnectorConnectDeclaration = { inputs: [], steps: [{ kind: "oauth-pkce" }, { kind: "done" }] }
const accountConnector = (mount: string, system: string, name: string, declaration: ConnectorConnectDeclaration): InstalledConnector => ({
  ...PLAIN, mount, identity: { system, name, reach: "account", passkeySites: [], signIn: { _tag: "Offered", declaration } },
})
export const GITHUB: InstalledConnector = { ...PLAIN, mount: "github", identity: githubIdentity, requestedResources: true }
export const MAPLE: InstalledConnector = { ...accountConnector("observabilityMaple", "maple", "Maple", DEVICE_CODE), requestedResources: true }
export const DATADOG = accountConnector("observabilityDatadog", "datadog", "Datadog", CREDENTIAL)
export const JIRA = accountConnector("taskBoardJira", "jira", "Jira", REDIRECT)

export const resourceType = (name: string, module: string, operations: ReadonlyArray<object> = []) => ({
  name, module, label: `${name}s`, description: `Every ${name}`, permissions: ["read", "write"],
  requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
  spec: { type: "object", value: {} }, resource: { type: "object", value: {} }, changes: { type: "object", value: {} }, parent: { type: "object", value: {} },
  operations: [...operations],
})
const INGEST = {
  name: "ingestBatch", requires: "write", authorizeAt: "createdIn", idArguments: [],
  args: { id: { fieldType: { type: "string" }, optional: false } }, returns: { type: "object", value: {} },
}
const offered = (provider: string, resourceTypes: ReadonlyArray<ReturnType<typeof resourceType>>): Connector => ({
  types: resourceTypes.map(({ name }) => ({ provider, type: name })),
  maybeOffers: Option.some(() => resourceTypes.map(({ name, label, description, permissions }) => ({ provider, resourceType: name, label, description, permissions }))),
  maybeSchema: Option.some(() => [{ provider, resourceTypes }]),
  accounts: [],
  answer: { status: "done" },
  signIn: SIGN_IN,
  disconnect: { status: "disconnected" },
})

export interface Connector {
  readonly types: ReadonlyArray<{ readonly provider: string; readonly type: string }>
  /** What it answers to `connection.offers` and `connection.schema`: none for a connector that has no such function. */
  readonly maybeOffers: Option.Option<() => unknown>
  readonly maybeSchema: Option.Option<() => unknown>
  /** The organization's accounts, as `connection.forOrganization` lists them. */
  readonly accounts: ReadonlyArray<object>
  /** What every function of its resource types answers. */
  readonly answer: unknown
  readonly signIn: SignIn
  /** What it answers when an account is disconnected. */
  readonly disconnect: object
}
/** What a connector answers while a person signs in to it. An account that connects is listed from then on. */
interface SignIn {
  readonly connect: object
  readonly start: object
  readonly poll: object
  readonly present: object
  /** Lets it take another account: none for a connector that has no such function. */
  readonly maybeActivate: Option.Option<() => unknown>
}
export const STARTED = { status: "started", requestId: "req-1", verificationUrl: "https://auth.example.test/device", userCode: "ABCD", expiresAt: 1_900_000_000_000, pollAfterMs: 5000 }
const SIGN_IN: SignIn = {
  connect: { status: "connected", connection: "new", account: { id: "id-new", name: "name-new" } },
  start: STARTED,
  poll: { status: "connected", account: "approved", connectionId: "new" },
  present: STARTED,
  maybeActivate: Option.none(),
}
const OBSERVABILITY = offered("observability", [resourceType("monitor", "monitors"), resourceType("metric", "metrics", [INGEST])])
/** An account as its connector lists it. */
export const account = (connection: string) => ({ connection, account: { id: `id-${connection}`, name: `name-${connection}` }, expiresAt: NULL })

type Settings = Omit<Parameters<typeof connectorFunctions>[0], "organization" | "installed" | "components">
export interface Server {
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly settings: Settings
  readonly connectors: Readonly<Record<"github" | "observabilityMaple" | "observabilityDatadog" | "taskBoardJira", Connector>>
  /** The organization's `dependencies` functions, which add a package: none for an organization without them. */
  readonly maybeDependencies: Option.Option<{ readonly additions: unknown; readonly add: unknown }>
  /** The rows the organization's tables hold to begin with, or none for a schema without those tables. */
  readonly maybeRows: Option.Option<Rows>
}
interface Rows {
  readonly connectorConnectionAliases: ReadonlyArray<object>
  readonly connectorProviderDefaults: ReadonlyArray<object>
  readonly connectorRepositoryBindings: ReadonlyArray<object>
  /** What each resource a workflow declares is bound to. */
  readonly resourceBindings: ReadonlyArray<object>
  /** The device sign-ins that haven't ended. */
  readonly connectorPendingConnects: ReadonlyArray<object>
}
export const NO_ROWS: Rows = { connectorConnectionAliases: [], connectorProviderDefaults: [], connectorRepositoryBindings: [], resourceBindings: [], connectorPendingConnects: [] }
export const SERVER: Server = {
  installed: [GITHUB, MAPLE, DATADOG],
  settings: CONNECTOR_DEFAULTS,
  connectors: {
    github: { ...offered("git-host", [resourceType("repository", "repositories")]), accounts: [account("gh-1")] },
    observabilityMaple: { ...OBSERVABILITY, accounts: [account("m-1"), account("m-2")] },
    observabilityDatadog: { ...OBSERVABILITY, accounts: [account("dd-1")] },
    taskBoardJira: offered("task-board", [resourceType("board", "boards")]),
  },
  maybeDependencies: Option.none(),
  maybeRows: Option.some(NO_ROWS),
}
/** The name the organization gave a connection when it was connected. */
export const alias = (connector: InstalledConnector, name: string, connection: string) => ({
  organization: ORGANIZATION, connector: connector.identity.system, mount: connector.mount, alias: name, connectionId: `${connector.mount}:${connection}`, createdAt: 0,
})
export const chosenDefault = (provider: string, connectionId: string) => ({ organization: ORGANIZATION, provider, connectionId, updatedAt: 0 })

export interface Call {
  readonly mount: string
  readonly name: string
  readonly args: unknown
}
const RESOURCE_MODULES = ["repositories", "monitors", "metrics", "boards"]
const isTable = (name: string): name is keyof Rows => Predicate.hasProperty(NO_ROWS, name)

export const start = async (server: Server) => {
  const calls: Array<Call> = []
  const functions = connectorFunctions({ ...server.settings, organization: ORGANIZATION, installed: server.installed, components: componentsGeneric() })
  const routes = httpRouter()
  installCiHttp(routes, { organization: ORGANIZATION, installed: server.installed, operations: functions.ci, pipelineJwks: PIPELINE_KEYS })
  const tables: GenericSchema = Option.isSome(server.maybeRows) ? { ...connectorCliTables, ...resourceTables } : {}
  const app = convexTest(defineSchema(tables), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/connectors.ts": () => Promise.resolve(functions),
    "./convex/http.ts": () => Promise.resolve({ default: routes }),
    ...Record.getSomes({ "./convex/dependencies.ts": Option.map(server.maybeDependencies, ({ additions, add }) => () => Promise.resolve({
      additions: queryGeneric({ args: {}, handler: () => additions }),
      add: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => { calls.push({ mount: "dependencies", name: "add", args }); return add }),
    })) }),
  })
  for (const [mount, connector] of Object.entries(server.connectors)) {
    if (!server.installed.some((one) => one.mount === mount)) continue
    const ended = new Set<unknown>()
    const added: Array<object> = []
    const { signIn } = connector
    const recording = (name: string, answer: (args: Readonly<Record<string, unknown>>) => unknown) => (_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
      calls.push({ mount, name, args })
      return answer(args)
    }
    const answering = (name: string, maybeAnswer: Option.Option<() => unknown>) =>
      Object.fromEntries(Array.fromOption(maybeAnswer).map((handler) => [name, queryGeneric({ args: {}, handler })]))
    app.registerComponent(mount, defineSchema({}), {
      [`./${mount}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${mount}/connection.ts`]: () => Promise.resolve({
        types: queryGeneric({ args: {}, handler: () => [...connector.types] }),
        ...answering("offers", connector.maybeOffers),
        ...answering("schema", connector.maybeSchema),
        forOrganization: queryGeneric((_ctx, { organization }: { readonly organization: string }) =>
          organization === ORGANIZATION ? [...connector.accounts, ...added].filter((one) => Predicate.hasProperty(one, "connection") && !ended.has(one.connection)) : []),
        allow: mutationGeneric(recording("allow", () => NULL)),
        ...Object.fromEntries(Array.fromOption(signIn.maybeActivate).map((activate) => ["activateAdditionalAccounts", mutationGeneric(recording("activateAdditionalAccounts", activate))])),
        connect: actionGeneric(recording("connect", () => {
          if (Predicate.hasProperty(signIn.connect, "connection")) added.push(account("new"))
          return signIn.connect
        })),
        disconnect: actionGeneric(recording("disconnect", ({ connection }) => {
          if (Predicate.hasProperty(connector.disconnect, "status") && connector.disconnect.status === "disconnected") ended.add(connection)
          return connector.disconnect
        })),
        issue: actionGeneric(recording("issue", () => ({ status: "issued", credential: "one-use" }))),
      }),
      [`./${mount}/deviceSignIn.ts`]: () => Promise.resolve({
        start: actionGeneric(recording("start", () => signIn.start)),
        poll: actionGeneric(recording("poll", () => {
          if (Predicate.hasProperty(signIn.poll, "connectionId") && signIn.poll.connectionId === "new") added.push(account("new"))
          return signIn.poll
        })),
        present: queryGeneric(recording("present", () => signIn.present)),
        diagnostics: queryGeneric(recording("diagnostics", () => ["one attempt"])),
      }),
      ...Object.fromEntries(RESOURCE_MODULES.map((module) => [`./${mount}/${module}.ts`, () => Promise.resolve(
        Object.fromEntries(["create", "get", "list", "update", "remove", "ingestBatch"].map((name) => [name, actionGeneric(recording(`${module}.${name}`, () => connector.answer))])),
      )])),
    })
  }
  if (Option.isSome(server.maybeRows)) {
    const rows = server.maybeRows.value
    await app.run(async ({ db }) => {
      for (const table of Object.keys(rows).filter(isTable)) for (const row of rows[table]) await db.insert(table, { ...row })
    })
  }
  /** The functions as one caller reaches them: with their token, or with none. */
  const as = (maybeIdentity: Option.Option<object>) => {
    const caller = Option.match(maybeIdentity, { onNone: () => app, onSome: (identity) => app.withIdentity(identity) })
    return {
      discover: (): Promise<unknown> => caller.query(makeFunctionReference<"query">("connectors:discover"), {}),
      change: (name: "setProviderDefault" | "clearProviderDefault" | "setBinding" | "removeBinding", args: object): Promise<unknown> =>
        caller.mutation(makeFunctionReference<"mutation">(`connectors:${name}`), { ...args }),
      act: (name: "connect" | "pollConnect" | "disconnect" | "allow" | "on", args: object): Promise<unknown> =>
        caller.action(makeFunctionReference<"action">(`connectors:${name}`), { ...args }),
    }
  }
  /** The rows of one table, without what Convex adds and when they were written. */
  const rowsOf = async (table: keyof Rows): Promise<ReadonlyArray<unknown>> =>
    (await app.run(({ db }) => db.query(table).collect())).map((row: Readonly<Record<string, unknown>>) => Object.fromEntries(Object.entries(row).filter(([name]) => !["_id", "_creationTime", "createdAt", "updatedAt"].includes(name))))
  return { functions, app, calls, rowsOf, as, owner: as(Option.some(owner)), member: as(Option.some(member)) }
}
export const refusal = (reason: string) => ({ status: "refused", reason })
