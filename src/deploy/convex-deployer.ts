import { isComputeNamedResource, type DeploySetupResource, type NamedResource } from "./named-resources"
import { SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE, sourceRepositoryOf } from "../shared/source-repository"
import { ConvexHttpClient } from "convex/browser"
import { makeFunctionReference } from "convex/server"
import { Context, Data, Effect, Option, pipe, Redacted, Result, Schema } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../shared/organization-ci"
import { newWorkerSigningKey, WORKER_SIGNING_KEY_VARIABLE } from "../shared/worker-signing-key"
import { WORKFLOW_FUNCTIONS_MODULE } from "../shared/organization-workflows"
import { runCommand } from "./command"
import { type DeploymentAccess, moveConnections } from "./connection-moves"
import type { ResourceBinding } from "./manifest"

export class DeployFailed extends Data.TaggedError("DeployFailed")<{ readonly url: string; readonly cause: unknown }> {
  override get message() {
    return `deploying to ${this.url} failed: ${String(this.cause)}`
  }
}

/** A deploy that failed while applying two or more bindings, which leaves compute starts off. */
export class ComputeStartsHeld extends Data.TaggedError("ComputeStartsHeld")<{ readonly cause: unknown }> {
  override get message() {
    return `Compute launches stay off because this deploy failed while applying its resource bindings: some may be applied and others not, and a machine started now could hold a mix of old and new ones. The next deploy that completes switches launches back on. ${String(this.cause)}`
  }
}

/** The organization's Convex server, and the key the push proves it may with. */
export type DeploymentTarget =
  | { readonly hosting: "managed"; readonly url: string; readonly deployKey: Redacted.Redacted<string> }
  | { readonly hosting: "selfHosted"; readonly url: string; readonly adminKey: Redacted.Redacted<string> }

/** What a deploy sets up on the server besides pushing it. */
export interface DeploySetup {
  /** The organization, the name its connectors keep its connections under. */
  readonly organization: string
  /**
   * The GitHub account whose repositories are the organization's: the CI gate lets only their jobs in, by its id, and a
   * shared GitHub sign-in reaches it, by its login.
   */
  readonly githubOwner: { readonly id: string; readonly login: string }
  /** The immutable source repository that Add connector and Add workflow operate on. */
  readonly source?: { readonly name: string; readonly id: string } | undefined
  /** The workflow resources the manifest binds, applied after the push. */
  readonly namedResources?: ReadonlyArray<NamedResource> | undefined
  /** Topologically ordered generic named resources declaring deploy-time `setup`, invoked via `connectors:runDeploySetup`. */
  readonly setupResources?: ReadonlyArray<DeploySetupResource> | undefined
  readonly bindings: ReadonlyArray<ResourceBinding>
  /** The connectors connected from the job's pipeline variables, each with the variable's value, after the push. */
  readonly connect?: ReadonlyArray<{ readonly mount: string; readonly reach: ReadonlyArray<string>; readonly value: Redacted.Redacted<string> }>
}

export interface IConvexDeployer {
  deploy(target: DeploymentTarget, setup: DeploySetup): Effect.fn.Return<void, DeployFailed>
}

export class ConvexDeployer extends Context.Service<ConvexDeployer, IConvexDeployer>()("ConvexDeployer") {}

/** The key every connector seals its connections under: a server's own, made once and never printed. */
export const CONNECTION_KEY_VARIABLE = "CONNECTION_KEY"

/** A new `CONNECTION_KEY`: version 1 and 32 random bytes, `<version>:<base64>`, the form every connector reads. */
export const newConnectionKey = (): Redacted.Redacted<string> => Redacted.make(`1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`)

/** What `connectors:serverEnvironment` answers: each variable the connectors need from this server's own address. */
const ServerEnvironment = Schema.fromJsonString(Schema.Array(Schema.Struct({ name: Schema.NonEmptyString, value: Schema.NonEmptyString })))

/** What `connectors:connectFromVariable` answers. */
const Connected = Schema.Union([
  Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
])

/** What `connectors:runDeploySetup` answers on stdout. */
const DeploySetupItemResultSchema = Schema.Union([
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("ready"),
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("inProgress"),
    retryAfterSeconds: Schema.Number,
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("personNeeded"),
    reason: Schema.String,
    url: Schema.String,
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("passkeyApproval"),
    reason: Schema.String,
    url: Schema.String,
    rpId: Schema.String,
    passkeyId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("refused"),
    reason: Schema.String,
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("skipped"),
    reason: Schema.String,
  }),
])

const DeploySetupReportSchema = Schema.fromJsonString(Schema.Struct({
  status: Schema.Literals(["ready", "attention", "refused"]),
  results: Schema.Array(DeploySetupItemResultSchema),
}))

/** The root functions listed by the deployment's `convex function-spec`. HTTP actions have no function identifier. */
const FunctionSpec = Schema.fromJsonString(Schema.Struct({
  functions: Schema.Array(Schema.Union([
    Schema.Struct({ functionType: Schema.Literal("HttpAction") }),
    Schema.Struct({
      identifier: Schema.String,
      functionType: Schema.Literals(["Query", "Mutation", "Action"]),
      visibility: Schema.Struct({ kind: Schema.Literals(["public", "internal"]) }),
    }),
  ])),
}))

const computeExports = [
  ["prepare", "Mutation"], ["wake", "Mutation"], ["launch", "Action"], ["worker", "Action"],
  ["claim", "Mutation"], ["settle", "Mutation"], ["launched", "Query"],
] as const

const requiredMoveExports = [
  { identifier: "connectors.js:connectionMovePlan", functionType: "Query" },
  { identifier: "connectors.js:recordConnectionMove", functionType: "Mutation" },
  { identifier: "connectors.js:importMovedConnection", functionType: "Action" },
  { identifier: "connectors.js:allowMovedConnection", functionType: "Mutation" },
  { identifier: `${WORKFLOW_FUNCTIONS_MODULE}.js:moveBindings`, functionType: "Mutation" },
]

// Convex's CLI requests one extra document and silently truncates JSONL output at this limit.
const migrationTableReadLimit = 1_000

/** A Convex HTTP client acting as the deployment's admin, which may run any function, a component's internal ones included. */
export const adminClient = (input: { readonly url: string; readonly key: Redacted.Redacted<string> }) => {
  const client = new ConvexHttpClient(input.url, {
    logger: false,
    fetch: Object.assign(
      (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => fetch(url, { ...init, redirect: "error" }),
      { preconnect: fetch.preconnect },
    ),
  })
  // Both are the admin half of ConvexHttpClient, marked internal: `convex run --component` calls `function` the same way.
  const admin = client as unknown as ConvexHttpClient & {
    setAdminAuth(key: string): void
    function(name: string, componentPath: string | undefined, args: Record<string, unknown>): Promise<unknown>
  }
  admin.setAdminAuth(Redacted.value(input.key))
  return admin
}

/** A deployment without the plan export cannot opt in to connector migration. */
const confirmMigrationPlanAbsent = (input: { readonly url: string; readonly key: Redacted.Redacted<string> }) =>
  Effect.tryPromise({
    try: async () => {
      try {
        await adminClient(input).function("connectors:connectionMovePlan", undefined, {})
      } catch (error) {
        if (error instanceof Error && /(?:^|\n)Could not find function for 'connectors:connectionMovePlan'\./.test(error.message)) return false
        throw error
      }
      throw new Error("The migration plan exists")
    },
    catch: () => new Error("Could not read the deployed Convex function spec"),
  })

/**
 * Connects one connector from a pipeline variable's value through the server's internal `connectors:connectFromVariable`,
 * over HTTP with the deployment's key, so the value never reaches a command line, which a failure would repeat.
 */
const connectFromVariable = (input: { readonly url: string; readonly key: Redacted.Redacted<string>; readonly mount: string; readonly reach: ReadonlyArray<string>; readonly value: Redacted.Redacted<string> }) =>
  pipe(
    Effect.tryPromise({
      try: () => {
        const client = adminClient(input)
        return client.action(makeFunctionReference<"action">("connectors:connectFromVariable"), { mount: input.mount, reach: [...input.reach], value: Redacted.value(input.value) })
      },
      catch: () => new Error(`connecting ${input.mount} failed`),
    }),
    Effect.flatMap((answer) => pipe(Schema.decodeUnknownEffect(Connected)(answer), Effect.mapError(() => new Error(`connecting ${input.mount} gave an answer this deploy can't read`)))),
    // A provider's refusal can contain the submitted credential, just like a thrown backend error can.
    Effect.flatMap((answer) => answer.status === "connected" ? Effect.void : Effect.fail(new Error(`${input.mount} refused the sign-in`))),
  )

interface ConvexCli {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]
  readonly convex: string
  readonly cwd: string
  readonly base: { readonly PATH: string; readonly HOME: string }
}

export const convexCommand = (input: ConvexCli, target: DeploymentTarget) => {
  // An empty CONVEX_DEPLOYMENT keeps a checkout's `.env.local` (which `convex dev` writes) from choosing the
  // deployment: the CLI loads that file without overriding variables already set.
  const env: Record<string, string> =
    target.hosting === "managed"
      ? { ...input.base, CONVEX_DEPLOYMENT: "", CONVEX_DEPLOY_KEY: Redacted.value(target.deployKey) }
      : { ...input.base, CONVEX_DEPLOYMENT: "", CONVEX_SELF_HOSTED_URL: target.url, CONVEX_SELF_HOSTED_ADMIN_KEY: Redacted.value(target.adminKey) }
  return (args: ReadonlyArray<string>, maybeStdin: Option.Option<Redacted.Redacted<string>> = Option.none()) =>
    runCommand({ spawner: input.spawner, command: input.convex, args, cwd: input.cwd, env, stdoutMayBeShown: false, maybeStdin })
}

export const pushConvex = (convex: ReturnType<typeof convexCommand>) =>
  convex(["deploy", "--yes", "--typecheck", "disable"])

/**
 * Deploys with the package's own `convex` CLI. The CLI gets only the variables naming the target, plus `PATH` and
 * `HOME`, so a `CONVEX_*` variable of the job never redirects it. Before the push it gives the server its own
 * `CONNECTION_KEY` and `WORKER_SIGNING_KEY` when it has none (piped in, so no log or failure repeats it) and the organization's GitHub owner;
 * after it, the variables the connectors need from the server's own address, the manifest's bindings, then the
 * workflows' registration.
 */
export class ConvexCliDeployer implements IConvexDeployer {
  constructor(private readonly input: ConvexCli) {}

  *deploy(target: DeploymentTarget, setup: DeploySetup) {
    const convex = convexCommand(this.input, target)
    const key = target.hosting === "managed" ? target.deployKey : target.adminKey
    // A component's tables and internal functions, as the deployment's admin. Neither a table's rows nor a function's error
    // reaches a log: the rows hold sealed credentials, and Convex repeats the arguments a validator refused.
    const deploymentAccess: DeploymentAccess = {
      *readTable({ component, table }) {
        const { stdout } = yield* pipe(
          convex(["data", table, "--component", component, "--format", "jsonl", "--limit", String(migrationTableReadLimit)]),
          Effect.mapError(() => new Error(`Could not read ${component}'s ${table}`)),
        )
        const lines = stdout.split("\n").filter((line) => line.trim() !== "")
        if (lines.length >= migrationTableReadLimit) {
          return yield* Effect.fail(new Error(`${component}'s ${table} reaches the migration read limit of ${migrationTableReadLimit} rows`))
        }
        return yield* Effect.try({ try: () => lines.map((line): unknown => JSON.parse(line)), catch: () => new Error(`${component}'s ${table} isn't JSON lines`) })
      },
      *call({ component, name, args }) {
        return yield* Effect.tryPromise({ try: () => adminClient({ url: target.url, key }).function(name, component === "" ? undefined : component, args), catch: () => new Error(`${component === "" ? "" : `${component}'s `}${name} failed`) })
      },
    }
    // Convex errors can echo a value even when it was passed through stdin.
    const readVariableNames = () => convex(["env", "list", "--names-only"]).pipe(
      Effect.mapError(() => new Error("Could not list Convex environment variable names")),
    )
    const setVariable = (name: string, value: Redacted.Redacted<string>) => convex(["env", "set", name], Option.some(value)).pipe(
      Effect.mapError(() => new Error(`Could not set Convex environment variable ${name}`)),
    )
    const deploy = Effect.gen(function* () {
      if (!/^[0-9]+$/.test(setup.githubOwner.id)) return yield* Effect.fail(new Error("the organization's GitHub owner id is not a number"))
      if (!/^[A-Za-z0-9-]{1,39}$/.test(setup.githubOwner.login)) return yield* Effect.fail(new Error("the organization's GitHub owner login is not a GitHub login"))
      const names = (yield* readVariableNames()).stdout.split(/\s+/)
      if (!names.includes(CONNECTION_KEY_VARIABLE)) yield* setVariable(CONNECTION_KEY_VARIABLE, newConnectionKey())
      // The key the server signs its compute workers' tokens with: made once, never replaced, so workers running keep theirs.
      if (!names.includes(WORKER_SIGNING_KEY_VARIABLE)) yield* setVariable(WORKER_SIGNING_KEY_VARIABLE, Redacted.make(yield* Effect.promise(newWorkerSigningKey)))
      yield* setVariable(GITHUB_OWNER_ID_VARIABLE, Redacted.make(setup.githubOwner.id))
      yield* setVariable(GITHUB_OWNER_LOGIN_VARIABLE, Redacted.make(setup.githubOwner.login))
      if (setup.source !== undefined) {
        const source = sourceRepositoryOf({
          [SOURCE_REPOSITORY_VARIABLE]: setup.source.name,
          [SOURCE_REPOSITORY_ID_VARIABLE]: setup.source.id,
          [GITHUB_OWNER_ID_VARIABLE]: setup.githubOwner.id,
        })
        if (Result.isFailure(source)) return yield* Effect.fail(new Error(source.failure))
        if (source.success.id.split("/")[0] !== setup.githubOwner.login.toLowerCase()) {
          return yield* Effect.fail(new Error("The source repository does not belong to the deploy's GitHub owner."))
        }
        yield* setVariable(SOURCE_REPOSITORY_VARIABLE, Redacted.make(source.success.id))
        yield* setVariable(SOURCE_REPOSITORY_ID_VARIABLE, Redacted.make(source.success.immutableId))
      }
      yield* pushConvex(convex)
      const { stdout } = yield* convex(["run", "connectors:serverEnvironment", "{}"])
      const variables = yield* Schema.decodeUnknownEffect(ServerEnvironment)(stdout.trim())
      for (const variable of variables) yield* setVariable(variable.name, Redacted.make(variable.value))
      for (const one of setup.connect ?? []) yield* connectFromVariable({ url: target.url, key: target.hosting === "managed" ? target.deployKey : target.adminKey, ...one })
      const functions = yield* pipe(
        convex(["function-spec"]),
        Effect.flatMap(({ stdout }) => Schema.decodeUnknownEffect(FunctionSpec)(stdout)),
        Effect.map((spec) => spec.functions),
        Effect.catch(() => pipe(confirmMigrationPlanAbsent({ url: target.url, key }), Effect.as([]))),
      )
      const prepare = functions.find((fn) => "identifier" in fn && fn.identifier === "computeLauncher.js:prepare")
      const initializesKeys = functions.some((fn) =>
        "identifier" in fn && fn.identifier === "keys.js:initialize" && fn.functionType === "Action" && fn.visibility.kind === "internal",
      )
      if (initializesKeys) yield* convex(["run", "keys:initialize", "{}"])
      const configuresPasskeySigners = functions.some((fn) =>
        "identifier" in fn && fn.identifier === "connectors.js:configurePasskeySigners" && fn.functionType === "Action" && fn.visibility.kind === "internal",
      )
      if (configuresPasskeySigners) yield* convex(["run", "connectors:configurePasskeySigners", "{}"])
      const setupResources = setup.setupResources ?? []
      if (setupResources.length > 0) {
        const supportsDeploySetup = functions.some((fn) =>
          "identifier" in fn && fn.identifier === "connectors.js:runDeploySetup" && fn.functionType === "Action" && fn.visibility.kind === "internal",
        )
        if (!supportsDeploySetup) {
          return yield* Effect.fail(new Error("Export connectors:runDeploySetup as an internal Action before declaring manifest resource setup."))
        }
        const setupReply = yield* convex(["run", "connectors:runDeploySetup", JSON.stringify({ resources: setupResources })])
        const report = yield* pipe(
          Schema.decodeUnknownEffect(DeploySetupReportSchema)(setupReply.stdout.trim()),
          Effect.mapError(() => new Error("connectors:runDeploySetup returned an unreadable deploy setup report.")),
        )
        for (const item of report.results) {
          if (item.status === "inProgress") {
            yield* Effect.logWarning(`Deploy setup for ${item.name} (${item.provider}.${item.resourceType} "${item.id}") is in progress; retry after ${item.retryAfterSeconds}s.`)
          } else if (item.status === "personNeeded") {
            yield* Effect.logWarning(`Deploy setup for ${item.name} (${item.provider}.${item.resourceType} "${item.id}") requires person action: ${item.reason} (${item.url})`)
          } else if (item.status === "passkeyApproval") {
            yield* Effect.logWarning(`Deploy setup for ${item.name} (${item.provider}.${item.resourceType} "${item.id}") requires passkey approval on ${item.rpId}: ${item.reason} (${item.url})`)
          }
        }
        if (report.status === "refused") {
          const refusedDetails = report.results
            .filter((item) => item.status === "refused")
            .map((item) => `${item.name} (${item.provider}.${item.resourceType} "${item.id}"): ${item.reason}`)
            .join("; ")
          return yield* Effect.fail(new Error(`Deploy resource setup refused: ${refusedDetails}`))
        }
      }
      const computeNamedResources = (setup.namedResources ?? []).filter(isComputeNamedResource)
      const compute = computeNamedResources.length > 0 || setup.bindings.some((binding) => binding.provider === "compute" || binding.immutableId !== undefined)
      if (prepare || compute) {
        for (const [name, type] of computeExports) {
          if (!functions.some((fn) => "identifier" in fn && fn.identifier === `computeLauncher.js:${name}` &&
              fn.functionType === type && fn.visibility.kind === "internal")) {
            return yield* Effect.fail(new Error(`Export computeLauncher:${name} as an internal ${type} before binding compute.`))
          }
        }
      }
      if (prepare) {
        const provision = computeNamedResources.filter((entry) => entry.create).map(({ connection, instance }) => ({ connection, instance }))
        yield* convex(["run", "computeLauncher:prepare", JSON.stringify({
          organization: setup.organization, ...(provision.length > 0 ? { provision } : {}),
        })])
      }
      // A bind call that failed may still have committed, so while two or more are being applied the deploy cannot know
      // which applied: a machine started then could hold a mix of old and new bindings.
      let bindingsMayBeMixed = false
      const heldSteps = Effect.gen(function* () {
        for (const entry of computeNamedResources) {
          if (!entry.create) continue
          if (!setup.source) return yield* Effect.fail(new Error("Provisioning requires the deploy repository."))
          yield* convex(["run", `${WORKFLOW_FUNCTIONS_MODULE}:provisionResource`, JSON.stringify({
            organization: setup.organization, repository: setup.source.id, connection: entry.connection, instance: entry.instance, ...entry.create,
          })])
        }
        bindingsMayBeMixed = setup.bindings.length > 1
        for (const binding of setup.bindings) yield* convex(["run", `${WORKFLOW_FUNCTIONS_MODULE}:bindResource`, JSON.stringify(binding)])
        bindingsMayBeMixed = false
        // Organizations opt in by exporting the complete migration API. Older organizations still register normally.
        const supportsMoves = requiredMoveExports.every((required) => functions.some(
          (fn) => "identifier" in fn && fn.identifier === required.identifier && fn.functionType === required.functionType && fn.visibility.kind === "internal",
        ))
        // Apply the manifest's bindings first so the migration can move bindings that still name a replaced connector.
        if (supportsMoves) yield* moveConnections({ organization: setup.organization, access: deploymentAccess })
        yield* convex(["run", `${WORKFLOW_FUNCTIONS_MODULE}:register`, "{}"])
      })
      if (!prepare) return yield* heldSteps
      const activate = convex(["run", "computeLauncher:prepare", JSON.stringify({ organization: setup.organization, activate: true })])
      // A failure reopens starts unless the bindings may be mixed. Before the first bind and after the last one returns,
      // a machine can reach only what it could before this deploy or after it succeeds: the migration commits whole, each
      // bind grants in its own transaction, and the platform starts no machine for a workflow whose registration
      // differs from its code.
      yield* pipe(
        heldSteps,
        Effect.onError(() => bindingsMayBeMixed ? Effect.void : pipe(activate, Effect.catch(() =>
          Effect.logError("This deploy failed after holding compute starts, and switching them back on failed too; the next deploy that completes switches them on")))),
        Effect.mapError((cause) => bindingsMayBeMixed ? new ComputeStartsHeld({ cause }) : cause),
      )
      yield* activate
    })
    yield* pipe(deploy, Effect.mapError((cause) => new DeployFailed({ url: target.url, cause })))
  }
}
