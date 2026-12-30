#!/usr/bin/env bun
import { resolveBindings, resolveDeploySetupPlan } from "../deploy/named-resources";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Array, Cause, Effect, FileSystem, Layer, Logger, Option, Path, pipe, Record, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { convexUrl } from "@jive-sh/server-client";
import { auditConvexScans } from "jive-abstract-backend-convex";
import { runLibraryHook, withCiCommandTelemetry, withCiStepTiming } from "jive-abstract-library";
import { ChildProcessSpawner } from "effect/process";
import { name as PACKAGE_NAME } from "../../package.json";
import { buildOrganization, hasDeclarativeEntrypoint } from "../build/build-organization";
import { auditOrganizationDefinition } from "../deploy/audit-organization";
import { runCommand } from "../deploy/command";
import { ConvexCliDeployer, ConvexDeployer } from "../deploy/convex-deployer";
import { DeploymentProvisioner, JiveCliDeploymentProvisioner } from "../deploy/deployment-provisioner";
import { deploy, deployPlan, unifiedDeployPlan } from "../deploy/hooks";
import { GitHubActionsIdTokenRequester, GitHubActionsIdTokens } from "../deploy/github-actions-id-token";
import { decodeOrganizationManifest, decodePackageJson } from "../deploy/manifest";
import { JiveServerOrganizationDirectory, OrganizationDirectory } from "../deploy/organization-directory";
import { ConvexOrganizationServer, OrganizationServer } from "../deploy/organization-server";
import { JiveServerPendingConnectorHandoff } from "../deploy/pending-handoff";
import {
  BUILD_TARGET_ENV_VAR_NAME,
  DEPLOY_ENVIRONMENT_ENV_VAR_NAME,
  LEGACY_GET_CONFIG_MISSING_CICD_MESSAGE,
  PIPELINE_CONTEXT_ENV_VAR_NAME,
  computeBuildPlan,
  decodeOptionalPipelineContext,
  decodePipelineContext,
  encodeBuildPlan,
  encodeDeployPlan,
  encodeUnifiedDeployPlan,
  validateBuildTarget,
} from "../deploy/plan";

/**
 * `jive-organization cicd <hook>`: the CI/CD hooks of an organization package, run from its root. `build-plan`,
 * legacy `get-config`, and `deploy-plan` print only their JSON answer on stdout, as the CI/CD contract requires;
 * everything else, every hook's logs and failure included, goes to stderr, where the pipeline shows it (it reads only
 * stdout, and drops it on failure). An organization's Convex app is pushed as source by `deploy`, so `build` and
 * `upload-artifacts` have nothing to do.
 */
const maybeArgument = (index: number): Option.Option<string> => Array.get(process.argv, index + 2);
const maybeGroup = maybeArgument(0);
const maybeHook = maybeArgument(1);
const maybeVariable = (name: string): Option.Option<string> => Option.fromUndefinedOr(process.env[name]);
/** What a usage error repeats of the command line. */
const given = (maybeWord: Option.Option<string>): string => Option.getOrElse(maybeWord, () => "nothing");

const JiveBlock = Schema.fromJsonString(Schema.Struct({ jive: Schema.Unknown }));
const CICD_HOOKS: ReadonlySet<string> = new Set(["build-plan", "get-config", "build", "audit", "deploy-plan", "upload-artifacts", "deploy"]);
const CICD_USAGE = "usage: jive-organization cicd build-plan | get-config | build | audit | deploy-plan | upload-artifacts | deploy";
const isSet = (value: string) => value !== "";

/** Strips `JIVE_BUILD_TARGET` around nested `jive-library` hook execution and restores it afterward. */
const withoutBuildTarget = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const maybePrevious = maybeVariable(BUILD_TARGET_ENV_VAR_NAME);
    Reflect.deleteProperty(process.env, BUILD_TARGET_ENV_VAR_NAME);
    return Effect.ensuring(
      effect,
      Effect.sync(() => {
        if (Option.isSome(maybePrevious)) {
          process.env[BUILD_TARGET_ENV_VAR_NAME] = maybePrevious.value;
        } else {
          Reflect.deleteProperty(process.env, BUILD_TARGET_ENV_VAR_NAME);
        }
      }),
    );
  });

const runCicdHook = (hook: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = process.cwd();
    const base = { PATH: Option.getOrElse(maybeVariable("PATH"), () => ""), HOME: Option.getOrElse(maybeVariable("HOME"), () => "") };
    const manifestText = yield* fileSystem.readFileString(path.join(root, "package.json"));
    // The jive CLI also gets the variables GitHub Actions sets for requesting the job's ID token, which `jive login --cicd` exchanges.
    const maybeRequestUrl = maybeVariable("ACTIONS_ID_TOKEN_REQUEST_URL");
    const maybeRequestToken = maybeVariable("ACTIONS_ID_TOKEN_REQUEST_TOKEN");
    const idTokenRequest = Record.getSomes({ ACTIONS_ID_TOKEN_REQUEST_URL: maybeRequestUrl, ACTIONS_ID_TOKEN_REQUEST_TOKEN: maybeRequestToken });

    const organization = Effect.map(decodeOrganizationManifest(manifestText), (manifest) => manifest.jive.organization);
    const services = pipe(
      Layer.mergeAll(
        Layer.succeed(
          DeploymentProvisioner,
          new JiveCliDeploymentProvisioner({
            spawner,
            cwd: root,
            env: { ...base, ...idTokenRequest },
            inGitHubActions: Option.contains(maybeVariable("GITHUB_ACTIONS"), "true"),
          }),
        ),
        Layer.effect(
          ConvexDeployer,
          Effect.gen(function* () {
            return new ConvexCliDeployer(
              { spawner, convex: path.join(root, "node_modules", ".bin", "convex"), cwd: root, base },
              new JiveServerPendingConnectorHandoff({ serverUrl: convexUrl, idTokens: yield* GitHubActionsIdTokens }),
            );
          }),
        ),
        Layer.succeed(OrganizationServer, new ConvexOrganizationServer()),
        Layer.effect(
          OrganizationDirectory,
          Effect.gen(function* () {
            return new JiveServerOrganizationDirectory({ serverUrl: convexUrl, idTokens: yield* GitHubActionsIdTokens });
          }),
        ),
      ),
      Layer.provideMerge(
        Layer.effect(
          GitHubActionsIdTokens,
          Effect.gen(function* () {
            return new GitHubActionsIdTokenRequester({
              client: yield* HttpClient.HttpClient,
              maybeRequest: Option.all({ url: Option.filter(maybeRequestUrl, isSet), token: Option.filter(maybeRequestToken, isSet) }),
            });
          }),
        ),
      ),
      Layer.provide(FetchHttpClient.layer),
    );

    switch (hook) {
      case "build-plan": {
        const packageJson = yield* decodePackageJson(manifestText);
        const maybeContext = yield* decodeOptionalPipelineContext(maybeVariable(PIPELINE_CONTEXT_ENV_VAR_NAME), "build-plan");
        const encoded = yield* encodeBuildPlan(computeBuildPlan({ packageJson, maybeContext }));
        return yield* Effect.sync(() => process.stdout.write(`${JSON.stringify(encoded)}\n`));
      }
      case "get-config": {
        const { jive } = yield* Schema.decodeUnknownEffect(JiveBlock)(manifestText);
        const manifest = yield* decodeOrganizationManifest(manifestText);
        if (Option.isNone(manifest.jive.cicd)) {
          return yield* Effect.fail(new Error(LEGACY_GET_CONFIG_MISSING_CICD_MESSAGE));
        }
        return yield* Effect.sync(() => process.stdout.write(`${JSON.stringify(jive)}\n`));
      }
      case "build": {
        yield* validateBuildTarget(maybeVariable(BUILD_TARGET_ENV_VAR_NAME));
        const config = yield* organization;
        if (!hasDeclarativeEntrypoint(root)) {
          return yield* Effect.logInfo("Nothing to build: deploy pushes the Convex app's source");
        }
        const built = yield* withCiStepTiming(
          "build:convex",
          buildOrganization({ spawner, root, env: base, maybeExpectedName: Option.some(config.name) }),
        );
        return yield* Effect.logInfo(`Built organization ${config.name} into ${built.outputDirectory} (${built.fileCount} files)`);
      }
      case "audit": {
        yield* validateBuildTarget(maybeVariable(BUILD_TARGET_ENV_VAR_NAME));
        const config = yield* organization;
        const built = hasDeclarativeEntrypoint(root)
          ? yield* withCiStepTiming(
              "build:convex",
              buildOrganization({ spawner, root, env: base, maybeExpectedName: Option.some(config.name) }),
            )
          : { generated: false, outputDirectory: root, fileCount: 0 };
        // The shared audit of every Jive package: the type check, the tests, the lint and the format check.
        yield* pipe(
          withoutBuildTarget(runLibraryHook("audit")),
          Effect.mapError((failure) => new Error(failure)),
        );
        if (built.generated) {
          yield* withCiStepTiming(
            "audit:generated-convex-typecheck",
            runCommand({
              spawner,
              command: path.join(root, "node_modules", ".bin", "tsc"),
              args: ["--noEmit", "-p", path.join(built.outputDirectory, "convex", "tsconfig.json")],
              cwd: root,
              env: base,
              stdoutMayBeShown: false,
              maybeStdin: Option.none(),
            }).pipe(Effect.mapError((cause) => new Error(`Generated Convex app failed type-checking:\n${cause.message}`))),
          );
        }
        yield* pipe(
          auditConvexScans({ rootDir: built.generated ? built.outputDirectory : root, maybeFiles: Option.none() }),
          Effect.mapError((failure) => new Error(failure)),
        );
        yield* withCiStepTiming(
          "audit:organization-definition",
          auditOrganizationDefinition({ spawner, root, env: base, maybeExpectedName: Option.some(config.name) }),
        );
        return;
      }
      case "upload-artifacts":
        return yield* Effect.logInfo("Nothing to upload: an organization has no build artifacts");
      case "deploy-plan": {
        const maybeEnvironment = Option.filter(maybeVariable(DEPLOY_ENVIRONMENT_ENV_VAR_NAME), isSet);
        if (Option.isSome(maybeEnvironment)) {
          const { name } = yield* organization;
          const plan = yield* pipe(
            Effect.gen(() => deployPlan(name)),
            Effect.provide(services),
          );
          const encoded = yield* encodeDeployPlan(plan);
          return yield* Effect.sync(() => process.stdout.write(`${JSON.stringify(encoded)}\n`));
        }
        const context = yield* decodePipelineContext(maybeVariable(PIPELINE_CONTEXT_ENV_VAR_NAME), "deploy-plan");
        const manifest = yield* decodeOrganizationManifest(manifestText);
        const plan = yield* pipe(
          Effect.gen(() => unifiedDeployPlan({ manifest, context })),
          Effect.provide(services),
        );
        const encoded = yield* encodeUnifiedDeployPlan(plan);
        return yield* Effect.sync(() => process.stdout.write(`${JSON.stringify(encoded)}\n`));
      }
      case "deploy": {
        const config = yield* organization;
        const { name, namedResources, connect } = config;
        if (hasDeclarativeEntrypoint(root)) {
          yield* withCiStepTiming(
            "build:convex",
            buildOrganization({ spawner, root, env: base, maybeExpectedName: Option.some(name) }),
          );
        }
        // GitHub sets it in every job: the owner of the organization's own repository, whose repositories the CI gate lets in.
        const maybeSource = Option.all({ name: maybeVariable("GITHUB_REPOSITORY"), id: maybeVariable("GITHUB_REPOSITORY_ID") });
        if (Option.isNone(maybeSource)) {
          return yield* Effect.fail(new Error("GitHub Actions must identify the source repository (GITHUB_REPOSITORY and GITHUB_REPOSITORY_ID)."));
        }
        const maybeGithubOwner = Option.all({ id: maybeVariable("GITHUB_REPOSITORY_OWNER_ID"), login: maybeVariable("GITHUB_REPOSITORY_OWNER") });
        if (Option.isNone(maybeGithubOwner)) {
          return yield* Effect.fail(
            new Error("the deploy runs only in a GitHub Actions job, which names its repository's owner (GITHUB_REPOSITORY_OWNER_ID, GITHUB_REPOSITORY_OWNER)"),
          );
        }
        // Each connector connected from a pipeline variable: the deploy job's own value (Jive's server hands it NPM_TOKEN).
        const fromVariables = yield* Effect.forEach(connect, ({ mount, reach, variable }) =>
          Option.match(Option.filter(maybeVariable(variable), isSet), {
            onNone: () =>
              Effect.fail(
                new Error(
                  `the deploy job has no ${variable}, which connects ${mount}; ensure the organization or repository provides ${variable} to the deploy job`,
                ),
              ),
            onSome: (value) => Effect.succeed({ mount, reach, value: Redacted.make(value) }),
          }),
        );
        const deployed = yield* pipe(
          Effect.gen(() =>
            deploy({
              organization: name,
              maybeSource,
              githubOwner: maybeGithubOwner.value,
              bindings: resolveBindings(config),
              namedResources,
              setupResources: resolveDeploySetupPlan(config),
              connect: fromVariables,
            }),
          ),
          Effect.provide(services),
        );
        return yield* Effect.sync(() =>
          process.stderr.write(
            `deployed the organization ${name} to its ${deployed.target.hosting} Convex server at ${deployed.target.url}, registered its workflows, and its CI gate let this job in as ${deployed.jobHolder}\n`,
          ),
        );
      }
      default:
        return yield* Effect.fail(new Error(`${CICD_USAGE} (got ${hook})`));
    }
  });

const program = Effect.gen(function* () {
  const path = yield* Path.Path;
  const root = process.cwd();
  const base = { PATH: Option.getOrElse(maybeVariable("PATH"), () => ""), HOME: Option.getOrElse(maybeVariable("HOME"), () => "") };
  if (Option.contains(maybeGroup, "bootstrap")) {
    const maybeAbstractDirectory = maybeArgument(4);
    if (Option.isNone(maybeAbstractDirectory) || Option.isSome(maybeArgument(5))) {
      return yield* Effect.fail(new Error("usage: jive-organization bootstrap <organization> <managed|self-hosted> <url> <installed-abstract-directory>"));
    }
    const { bootstrapOrganization, bootstrapTarget } = yield* Effect.promise(() => import("../deploy/bootstrap"));
    const request = yield* bootstrapTarget({
      maybeOrganization: maybeArgument(1),
      maybeHosting: maybeArgument(2),
      maybeUrl: maybeArgument(3),
      maybeDeployKey: maybeVariable("CONVEX_DEPLOY_KEY"),
      maybeAdminKey: maybeVariable("CONVEX_SELF_HOSTED_ADMIN_KEY"),
    });
    const maybeSessionSyncSecret = Option.map(
      Option.filter(maybeVariable("JIVE_SESSION_SYNC_SECRET"), (value) => value.trim() !== ""),
      Redacted.make,
    );
    const maybeCreatorAccountId = Option.filter(maybeVariable("JIVE_BOOTSTRAP_CREATOR_ACCOUNT_ID"), (value) => value.trim() !== "");
    const status = yield* bootstrapOrganization({
      ...request,
      abstractDirectory: path.resolve(root, maybeAbstractDirectory.value),
      base,
      maybeSessionSyncSecret,
      maybeCreatorAccountId,
    });
    return yield* Effect.sync(() => process.stdout.write(`${JSON.stringify({ status })}\n`));
  }

  if (!Option.contains(maybeGroup, "cicd")) return yield* Effect.fail(new Error(`usage: jive-organization cicd <hook> (got ${given(maybeGroup)})`));
  const hook = given(maybeHook);
  if (!CICD_HOOKS.has(hook)) {
    return yield* Effect.fail(new Error(`${CICD_USAGE} (got ${hook})`));
  }
  const maybeEnvironment = Option.filter(maybeVariable(DEPLOY_ENVIRONMENT_ENV_VAR_NAME), isSet);
  return yield* withCiCommandTelemetry({ abstraction: PACKAGE_NAME, command: hook, maybeEnvironment }, runCicdHook(hook));
});

BunRuntime.runMain(
  pipe(
    program,
    // runMain's own report of a failure is logged outside this program, where Effect's default logger prints on stdout.
    Effect.tapCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError(cause))),
    Effect.provideService(Logger.LogToStderr, true),
    Effect.provide(BunServices.layer),
  ),
  { disableErrorReporting: true },
);
