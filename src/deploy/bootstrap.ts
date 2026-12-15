import { makeFunctionReference } from "convex/server"
import { Effect, FileSystem, Option, Path, Redacted, Schema } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../shared/organization-ci"
import { SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE } from "../shared/source-repository"
import { newWorkerSigningKey, WORKER_SIGNING_KEY_VARIABLE } from "../shared/worker-signing-key"
import { writeBootstrapTemplate } from "./bootstrap-template"
import { runCommand } from "./command"
import { adminClient, CONNECTION_KEY_VARIABLE, convexCommand, newConnectionKey, pushConvex, type DeploymentTarget } from "./convex-deployer"

const OrganizationIdVariable = "JIVE_ORGANIZATION_ID"
const SshPublicKey = Schema.fromJsonString(Schema.Struct({ organizationId: Schema.NonEmptyString, publicKey: Schema.NonEmptyString }))
const BootstrapIdentity = "jiveBootstrap:organization"
const BootstrapIdentifier = "jiveBootstrap.js:organization"
const FunctionSpec = Schema.fromJsonString(Schema.Struct({
  url: Schema.String,
  functions: Schema.Array(Schema.Struct({ identifier: Schema.optionalKey(Schema.String) })),
}))
const ComponentPaths = Schema.Array(Schema.Struct({ path: Schema.String }))

/** Accept only credentials for the single deployment the worker was asked to initialize. */
export const bootstrapTarget = (input: {
  readonly hosting: string | undefined
  readonly url: string | undefined
  readonly organization: string | undefined
  readonly deployKey: string | undefined
  readonly adminKey: string | undefined
}): Effect.Effect<{ readonly organization: string; readonly target: DeploymentTarget }, Error> => Effect.gen(function* () {
  if (input.organization === undefined || !/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(input.organization)) {
    return yield* Effect.fail(new Error("Expected an organization name of 3 to 64 lowercase letters, digits and inner hyphens."))
  }
  const url = yield* Effect.try({
    try: () => new URL(input.url ?? ""),
    catch: () => new Error("Expected a Convex deployment URL."),
  })
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    return yield* Effect.fail(new Error("Expected a Convex HTTPS origin or a loopback HTTP origin."))
  }
  const { deployKey, adminKey } = input
  if (input.hosting === "managed" && adminKey === undefined && deployKey !== undefined && /^(prod|dev):[a-z0-9-]+\|\S+$/.test(deployKey)) {
    return { organization: input.organization, target: { hosting: "managed", url: url.origin, deployKey: Redacted.make(deployKey) } }
  }
  if (input.hosting === "self-hosted" && input.deployKey === undefined && input.adminKey?.trim()) {
    return { organization: input.organization, target: { hosting: "selfHosted", url: url.origin, adminKey: Redacted.make(input.adminKey) } }
  }
  return yield* Effect.fail(new Error("Expected a deployment-scoped CONVEX_DEPLOY_KEY for managed hosting or CONVEX_SELF_HOSTED_ADMIN_KEY for self-hosted hosting."))
})

export const bootstrapOrganization = Effect.fn(function* (input: {
  readonly abstractDirectory: string
  readonly organizationId?: string | undefined
  readonly organization: string
  readonly target: DeploymentTarget
  readonly base: { readonly PATH: string; readonly HOME: string }
}) {
  const { organizationId } = input
  if (organizationId !== undefined && (input.target.hosting !== "managed" || !/^[A-Za-z0-9_-]+$/.test(organizationId))) {
    return yield* Effect.fail(new Error("Invalid managed organization identity."))
  }
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "jive-organization-bootstrap-" })
  yield* writeBootstrapTemplate({ abstractDirectory: input.abstractDirectory, destination: cwd, organization: input.organization })
  // This internal query is installed atomically with the app. A retry can tell whose app was pushed even when
  // the first worker lost its response. The regular repository deploy removes it along with the bootstrap source.
  yield* fs.writeFileString(path.join(cwd, "src", "convex", "jiveBootstrap.ts"), [
    'import { internalQueryGeneric } from "convex/server"',
    'import { organization as name } from "./organization"',
    'export const organization = internalQueryGeneric({ args: {}, handler: () => name })',
    '',
  ].join("\n"), { flag: "wx" })
  yield* runCommand({ spawner, command: "bun", args: ["install", "--ignore-scripts"], cwd, env: input.base, stdoutMayBeShown: false }).pipe(
    Effect.mapError(() => new Error("Could not install the rendered organization template's dependencies.")),
  )

  const home = path.join(cwd, ".bootstrap-home")
  yield* fs.makeDirectory(home)
  const convex = convexCommand({ spawner, cwd, convex: path.join(cwd, "node_modules", ".bin", "convex"), base: { ...input.base, HOME: home } }, input.target)
  // Child diagnostics may echo credentials even when passed through the environment or stdin.
  const command = (args: ReadonlyArray<string>, description: string, secret?: Redacted.Redacted<string>) =>
    convex(args, Option.fromUndefinedOr(secret)).pipe(Effect.mapError(() => new Error(description)))

  const verifyIdentity = Effect.gen(function* () {
    const { stdout } = yield* command(["env", "get", OrganizationIdVariable], "Could not read the deployment's organization ID.")
    if (organizationId === undefined || stdout.trim() !== organizationId) {
      return yield* Effect.fail(new Error("The deployment belongs to a different organization."))
    }
  })
  const ensureSsh = Effect.gen(function* () {
    // Older workers do not send an ID. A name alone cannot authorize key creation.
    if (organizationId === undefined) return
    yield* verifyIdentity
    const failed = () => new Error("Could not provision the organization's SSH key.")
    const { stdout } = yield* command(["run", "ssh:ensure", "{}"], failed().message)
    const published = yield* Schema.decodeUnknownEffect(SshPublicKey)(stdout.trim()).pipe(Effect.mapError(failed))
    if (published.organizationId !== organizationId) return yield* Effect.fail(failed())
  })

  const spec = yield* command(["function-spec"], "Could not inspect the Convex deployment's functions.").pipe(
    Effect.flatMap(({ stdout }) => Schema.decodeUnknownEffect(FunctionSpec)(stdout)),
    Effect.mapError(() => new Error("Could not read the Convex deployment's function spec.")),
  )
  if (input.target.hosting === "managed" && spec.url.replace(/\/$/, "") !== input.target.url) {
    return yield* Effect.fail(new Error("The managed deploy key selects a different Convex deployment."))
  }
  if (spec.functions.some(({ identifier }) => identifier === BootstrapIdentifier)) {
    const { stdout } = yield* command(["run", BootstrapIdentity, "{}"], "Could not verify the existing bootstrap.")
    if (stdout.trim() === JSON.stringify(input.organization)) {
      // The previous push may have succeeded before provisioning returned.
      yield* ensureSsh
      return "already-bootstrapped" as const
    }
  }
  const occupied = new Error("The Convex deployment already contains an app or organization.")
  if (spec.functions.length !== 0) return yield* Effect.fail(occupied)
  const { stdout: tables } = yield* command(["data"], "Could not inspect the Convex deployment's tables.")
  const targetKey = input.target.hosting === "managed" ? input.target.deployKey : input.target.adminKey
  const components = yield* Effect.tryPromise(() => adminClient({ url: input.target.url, key: targetKey })
    .query(makeFunctionReference<"query">("_system/frontend/components:list"), {})).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ComponentPaths)),
    Effect.mapError(() => new Error("Could not inspect the Convex deployment's components.")),
  )
  if (tables.trim() !== "" || components.some(({ path }) => path !== "")) return yield* Effect.fail(occupied)
  const { stdout: names } = yield* command(["env", "list", "--names-only"], "Could not list Convex environment variable names.")
  const variables = new Set(names.split(/\s+/))
  if ([GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE, SOURCE_REPOSITORY_VARIABLE, SOURCE_REPOSITORY_ID_VARIABLE].some((name) => variables.has(name))) {
    return yield* Effect.fail(occupied)
  }

  if (variables.has(OrganizationIdVariable)) yield* verifyIdentity
  else if (organizationId !== undefined) {
    yield* command(["env", "set", OrganizationIdVariable], "Could not bind the organization ID.", Redacted.make(organizationId))
  }
  if (!variables.has(CONNECTION_KEY_VARIABLE)) {
    yield* command(["env", "set", CONNECTION_KEY_VARIABLE], "Could not initialize the Convex connection key.", newConnectionKey())
  }
  if (!variables.has(WORKER_SIGNING_KEY_VARIABLE)) {
    yield* command(["env", "set", WORKER_SIGNING_KEY_VARIABLE], "Could not initialize the Convex worker signing key.", Redacted.make(yield* Effect.promise(newWorkerSigningKey)))
  }
  yield* pushConvex(convex).pipe(Effect.mapError(() => new Error("Could not push the default organization template to Convex.")))
  yield* ensureSsh
  return "bootstrapped" as const
}, Effect.scoped)
