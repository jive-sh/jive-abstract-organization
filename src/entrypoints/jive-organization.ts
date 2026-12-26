#!/usr/bin/env bun
import { resolveBindings, resolveDeploySetupPlan } from "../deploy/named-resources"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Effect, FileSystem, Layer, Logger, Option, Path, pipe, Redacted, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { convexUrl } from "@jive-sh/server-client"
import { ChildProcessSpawner } from "effect/process"
import { runCommand } from "../deploy/command"
import { ConvexCliDeployer, ConvexDeployer } from "../deploy/convex-deployer"
import { DeploymentProvisioner, JiveCliDeploymentProvisioner } from "../deploy/deployment-provisioner"
import { deploy, deployPlan } from "../deploy/hooks"
import { GitHubActionsIdTokenRequester, GitHubActionsIdTokens } from "../deploy/github-actions-id-token"
import { decodeOrganizationManifest } from "../deploy/manifest"
import { JiveServerOrganizationDirectory, OrganizationDirectory } from "../deploy/organization-directory"
import { ConvexOrganizationServer, OrganizationServer } from "../deploy/organization-server"

/**
 * `jive-organization cicd <hook>`: the six CI/CD hooks of an organization package, run from its root. `get-config` and
 * `deploy-plan` print only their JSON answer on stdout, as the CI/CD contract requires; everything else, every hook's
 * logs and failure included, goes to stderr, where the pipeline shows it (it reads only stdout, and drops it on failure).
 * An organization's Convex app is pushed as source by `deploy`, so `build` and `upload-artifacts` have nothing to do.
 */
const [, , group, hook, hosting, url, abstractDirectory, ...extra] = process.argv

const JiveBlock = Schema.fromJsonString(Schema.Struct({ jive: Schema.Unknown }))

const program = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = process.cwd()
  const base = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" }
  if (group === "bootstrap") {
    if (abstractDirectory === undefined || extra.length !== 0) {
      return yield* Effect.fail(new Error("usage: jive-organization bootstrap <organization> <managed|self-hosted> <url> <installed-abstract-directory>"))
    }
    const { bootstrapOrganization, bootstrapTarget } = yield* Effect.promise(() => import("../deploy/bootstrap"))
    const request = yield* bootstrapTarget({
      maybeOrganization: Option.fromUndefinedOr(hook),
      maybeHosting: Option.fromUndefinedOr(hosting),
      maybeUrl: Option.fromUndefinedOr(url),
      maybeDeployKey: Option.fromUndefinedOr(process.env.CONVEX_DEPLOY_KEY),
      maybeAdminKey: Option.fromUndefinedOr(process.env.CONVEX_SELF_HOSTED_ADMIN_KEY),
    })
    const status = yield* bootstrapOrganization({ ...request, abstractDirectory: path.resolve(root, abstractDirectory), base })
    return yield* Effect.sync(() => process.stdout.write(`${JSON.stringify({ status })}\n`))
  }
  const manifestText = yield* fileSystem.readFileString(path.join(root, "package.json"))
  // The jive CLI also gets the variables GitHub Actions sets for requesting the job's ID token, which `jive login --cicd` exchanges.
  const idTokenRequest = Object.fromEntries(
    ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"].flatMap((name) => {
      const value = process.env[name]
      return value === undefined ? [] : [[name, value]]
    }),
  )

  const organization = Effect.map(decodeOrganizationManifest(manifestText), (manifest) => manifest.jive.organization)
  const services = pipe(Layer.mergeAll(
    Layer.succeed(DeploymentProvisioner, new JiveCliDeploymentProvisioner({ spawner, cwd: root, env: { ...base, ...idTokenRequest }, inGitHubActions: process.env.GITHUB_ACTIONS === "true" })),
    Layer.succeed(ConvexDeployer, new ConvexCliDeployer({ spawner, convex: path.join(root, "node_modules", ".bin", "convex"), cwd: root, base })),
    Layer.succeed(OrganizationServer, new ConvexOrganizationServer()),
    Layer.effect(OrganizationDirectory, Effect.gen(function* () {
      return new JiveServerOrganizationDirectory({ serverUrl: convexUrl, idTokens: yield* GitHubActionsIdTokens })
    })),
  ), Layer.provideMerge(Layer.effect(GitHubActionsIdTokens, Effect.gen(function* () {
    return new GitHubActionsIdTokenRequester({
      client: yield* HttpClient.HttpClient,
      maybeRequest: idTokenRequest.ACTIONS_ID_TOKEN_REQUEST_URL && idTokenRequest.ACTIONS_ID_TOKEN_REQUEST_TOKEN
        ? Option.some({ url: idTokenRequest.ACTIONS_ID_TOKEN_REQUEST_URL, token: idTokenRequest.ACTIONS_ID_TOKEN_REQUEST_TOKEN })
        : Option.none(),
    })
  }))), Layer.provide(FetchHttpClient.layer))

  if (group !== "cicd") return yield* Effect.fail(new Error(`usage: jive-organization cicd <hook> (got ${group})`))
  switch (hook) {
    case "get-config": {
      const { jive } = yield* Schema.decodeUnknownEffect(JiveBlock)(manifestText)
      yield* decodeOrganizationManifest(manifestText)
      return yield* Effect.sync(() => process.stdout.write(`${JSON.stringify(jive)}\n`))
    }
    case "build":
      return yield* Effect.logInfo("Nothing to build: deploy pushes the Convex app's source")
    case "audit": {
      const result = yield* runCommand({ spawner, command: path.join(root, "node_modules", ".bin", "tsc"), args: ["--noEmit", "-p", "tsconfig.json"], cwd: root, env: base, stdoutMayBeShown: true, maybeStdin: Option.none() })
      return yield* Effect.sync(() => process.stderr.write(result.stdout))
    }
    case "upload-artifacts":
      return yield* Effect.logInfo("Nothing to upload: an organization has no build artifacts")
    case "deploy-plan": {
      const { name } = yield* organization
      const plan = yield* pipe(Effect.gen(() => deployPlan(name)), Effect.provide(services))
      return yield* Effect.sync(() => process.stdout.write(`${JSON.stringify(plan)}\n`))
    }
    case "deploy": {
      const config = yield* organization
      const { name, namedResources, connect } = config
      // GitHub sets it in every job: the owner of the organization's own repository, whose repositories the CI gate lets in.
      const sourceName = process.env.GITHUB_REPOSITORY
      const sourceId = process.env.GITHUB_REPOSITORY_ID
      if (sourceName === undefined || sourceId === undefined) {
        return yield* Effect.fail(new Error("GitHub Actions must identify the source repository (GITHUB_REPOSITORY and GITHUB_REPOSITORY_ID)."))
      }
      const githubOwnerId = process.env.GITHUB_REPOSITORY_OWNER_ID
      const githubOwnerLogin = process.env.GITHUB_REPOSITORY_OWNER
      if (githubOwnerId === undefined || githubOwnerLogin === undefined) {
        return yield* Effect.fail(new Error("the deploy runs only in a GitHub Actions job, which names its repository's owner (GITHUB_REPOSITORY_OWNER_ID, GITHUB_REPOSITORY_OWNER)"))
      }
      // Each connector connected from a pipeline variable: the deploy job's own value (Jive's server hands it NPM_TOKEN).
      const fromVariables: Array<{ readonly mount: string; readonly reach: ReadonlyArray<string>; readonly value: Redacted.Redacted<string> }> = []
      for (const one of connect ?? []) {
        const value = process.env[one.variable]
        if (value === undefined || value === "") return yield* Effect.fail(new Error(`the deploy job has no ${one.variable}, which connects ${one.mount}; list it in jive.cicd.requiredSecrets`))
        fromVariables.push({ mount: one.mount, reach: one.reach, value: Redacted.make(value) })
      }
      const setupResources = resolveDeploySetupPlan(config)
      const deployed = yield* pipe(Effect.gen(() => deploy({ organization: name, source: { name: sourceName, id: sourceId }, githubOwner: { id: githubOwnerId, login: githubOwnerLogin }, bindings: resolveBindings(config), namedResources, ...(setupResources.length > 0 ? { setupResources } : {}), connect: fromVariables })), Effect.provide(services))
      return yield* Effect.sync(() => process.stderr.write(`deployed the organization ${name} to its ${deployed.target.hosting} Convex server at ${deployed.target.url}, registered its workflows, and its CI gate let this job in as ${deployed.jobHolder}\n`))
    }
    default:
      return yield* Effect.fail(new Error(`usage: jive-organization cicd get-config | build | audit | deploy-plan | upload-artifacts | deploy (got ${hook})`))
  }
})

BunRuntime.runMain(
  pipe(
    program,
    // runMain's own report of a failure is logged outside this program, where Effect's default logger prints on stdout.
    Effect.tapCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError(cause)),
    Effect.provideService(Logger.LogToStderr, true),
    Effect.provide(BunServices.layer),
  ),
  { disableErrorReporting: true },
)
