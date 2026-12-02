#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Effect, FileSystem, Layer, Option, Path, pipe, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { convexUrl } from "@jive-sh/server-client"
import { ChildProcessSpawner } from "effect/process"
import { runCommand } from "../deploy/command"
import { ConvexCliDeployer, ConvexDeployer } from "../deploy/convex-deployer"
import { DeploymentProvisioner, JiveCliDeploymentProvisioner } from "../deploy/deployment-provisioner"
import { deploy, deployPlan } from "../deploy/hooks"
import { decodeOrganizationManifest } from "../deploy/manifest"
import { JiveServerOrganizationDirectory, OrganizationDirectory } from "../deploy/organization-directory"

/**
 * `jive-organization cicd <hook>`: the six CI/CD hooks of an organization package, run from its root. `get-config` and
 * `deploy-plan` print only their JSON answer on stdout, as the CI/CD contract requires; everything else goes to stderr.
 * An organization's Convex app is pushed as source by `deploy`, so `build` and `upload-artifacts` have nothing to do.
 */
const [, , group, hook] = process.argv

const JiveBlock = Schema.fromJsonString(Schema.Struct({ jive: Schema.Unknown }))

const program = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = process.cwd()
  const manifestText = yield* fileSystem.readFileString(path.join(root, "package.json"))
  const base = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" }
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
    Layer.effect(OrganizationDirectory, Effect.gen(function* () {
      return new JiveServerOrganizationDirectory({
        serverUrl: convexUrl,
        client: yield* HttpClient.HttpClient,
        maybeIdTokenRequest: idTokenRequest.ACTIONS_ID_TOKEN_REQUEST_URL && idTokenRequest.ACTIONS_ID_TOKEN_REQUEST_TOKEN
          ? Option.some({ url: idTokenRequest.ACTIONS_ID_TOKEN_REQUEST_URL, token: idTokenRequest.ACTIONS_ID_TOKEN_REQUEST_TOKEN })
          : Option.none(),
      })
    })),
  ), Layer.provide(FetchHttpClient.layer))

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
      const result = yield* runCommand({ spawner, command: path.join(root, "node_modules", ".bin", "tsc"), args: ["--noEmit", "-p", "tsconfig.json"], cwd: root, env: base, stdoutMayBeShown: true })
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
      const { name, resources } = yield* organization
      const target = yield* pipe(Effect.gen(() => deploy(name, resources)), Effect.provide(services))
      return yield* Effect.sync(() => process.stderr.write(`deployed the organization ${name} to its ${target.hosting} Convex server at ${target.url} and registered its workflows\n`))
    }
    default:
      return yield* Effect.fail(new Error(`usage: jive-organization cicd get-config | build | audit | deploy-plan | upload-artifacts | deploy (got ${hook})`))
  }
})

BunRuntime.runMain(pipe(program, Effect.provide(BunServices.layer)))
