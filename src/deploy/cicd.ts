import { BunServices } from "@effect/platform-bun";
import { convexUrl } from "@jive-sh/server-client";
import { Array as Arr, Effect, FileSystem, Layer, Option, Path, pipe, Record, Redacted, Result, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import {
  AuditBuildTargetMode,
  BaseAuditMode,
  buildPackageManifest,
  Cli,
  defineAuditCommand,
  loadPackageJson,
  makeCicdCommandFactory,
  runDevServer,
  withCiStepTiming,
} from "jive-abstract-library";
import { name as PACKAGE_NAME } from "../../package.json";
import { buildOrganization, hasDeclarativeEntrypoint } from "../build/build-organization";
import {
  convexScansLintExtension,
  duplicateAbstractsAuditPhase,
  generatedConvexTypecheckPhase,
  localDeployTestAuditPhase,
  organizationDefinitionAuditPhase,
} from "./audit-organization";
import { ConvexCliDeployer, ConvexDeployer } from "./convex-deployer";
import { DeploymentProvisioner, JiveCliDeploymentProvisioner, maskCommands } from "./deployment-provisioner";
import { GitHubActionsIdTokenRequester, GitHubActionsIdTokens } from "./github-actions-id-token";
import { deploy, deployPlan, resolveExplicitDeployCredentials, unifiedDeployPlan } from "./hooks";
import { decodeOrganizationManifest, PackageJsonSchema } from "./manifest";
import { findRemovedComputeForm, resolveBindings, resolveDeploySetupPlan, setupBindingsOf } from "./named-resources";
import { ORG_SERVER_DEPLOYER_DEFAULTS, OrgServerDeployer, OrgServerDeployerService } from "./org-server-deployer";
import { DirectOrganizationDirectory, JiveServerOrganizationDirectory, OrganizationDirectory } from "./organization-directory";
import { ConvexOrganizationServer, OrganizationServer } from "./organization-server";
import { JiveServerPendingConnectorHandoff } from "./pending-handoff";
import {
  BUILD_TARGET_ENV_VAR_NAME,
  computeBuildPlan,
  decodeOptionalPipelineContext,
  decodePipelineContext,
  DEPLOY_ENVIRONMENT_ENV_VAR_NAME,
  encodeBuildPlan,
  encodeDeployPlan,
  encodeUnifiedDeployPlan,
  LEGACY_GET_CONFIG_MISSING_CICD_MESSAGE,
  PIPELINE_CONTEXT_ENV_VAR_NAME,
  validateBuildTarget,
} from "./plan";

const JiveBlock = Schema.fromJsonString(Schema.Struct({ jive: Schema.Unknown }));
const BOOTSTRAP_USAGE = "usage: jive-organization bootstrap <organization> <managed|self-hosted> <url> <installed-abstract-directory>";
const isSet = (value: string) => value !== "";
const maybeVariable = (name: string): Option.Option<string> => Option.fromUndefinedOr(process.env[name]);
const formatFailure = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const baseCommandEnv = (): { readonly PATH: string; readonly HOME: string } => ({
  PATH: Option.getOrElse(maybeVariable("PATH"), () => ""),
  HOME: Option.getOrElse(maybeVariable("HOME"), () => ""),
});

const { makeCicdCommand } = makeCicdCommandFactory(BunServices.layer, { abstraction: PACKAGE_NAME });

interface DeployServicesInput {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly path: Path.Path;
  readonly root: string;
  readonly maybeManifestUrl: Option.Option<string>;
}

function makeDeployServices(input: DeployServicesInput) {
  const { spawner, path, root, maybeManifestUrl } = input;
  const base = baseCommandEnv();
  // The jive CLI also gets the variables GitHub Actions sets for requesting the job's ID token, which `jive login --cicd` exchanges.
  const maybeRequestUrl = maybeVariable("ACTIONS_ID_TOKEN_REQUEST_URL");
  const maybeRequestToken = maybeVariable("ACTIONS_ID_TOKEN_REQUEST_TOKEN");
  const idTokenRequest = Record.getSomes({ ACTIONS_ID_TOKEN_REQUEST_URL: maybeRequestUrl, ACTIONS_ID_TOKEN_REQUEST_TOKEN: maybeRequestToken });
  const convexBin = path.join(root, "node_modules", ".bin", "convex");

  return pipe(
    Layer.mergeAll(
      Layer.effect(
        OrgServerDeployerService,
        Effect.gen(function* () {
          const idTokens = yield* GitHubActionsIdTokens;
          return new OrgServerDeployer({
            ...ORG_SERVER_DEPLOYER_DEFAULTS,
            spawner,
            convex: convexBin,
            cwd: root,
            base,
            idTokens,
            pendingHandoff: new JiveServerPendingConnectorHandoff({ serverUrl: convexUrl, idTokens }),
          });
        }),
      ),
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
            { spawner, convex: convexBin, cwd: root, base },
            new JiveServerPendingConnectorHandoff({ serverUrl: convexUrl, idTokens: yield* GitHubActionsIdTokens }),
          );
        }),
      ),
      Layer.succeed(OrganizationServer, new ConvexOrganizationServer()),
      Layer.effect(
        OrganizationDirectory,
        Effect.gen(function* () {
          const fallback = new JiveServerOrganizationDirectory({ serverUrl: convexUrl, idTokens: yield* GitHubActionsIdTokens });
          return new DirectOrganizationDirectory({
            maybeEnvUrl: Option.filter(maybeVariable("JIVE_ORGANIZATION_URL"), isSet),
            maybeManifestUrl,
            maybeSelfHostedUrl: Option.filter(maybeVariable("CONVEX_SELF_HOSTED_URL"), isSet),
            maybeFallback: Option.some(fallback),
          });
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
}

/**
 * The CI/CD hooks of `jive-abstract-organization`, run from an organization package's root:
 * - `build-plan`, legacy `get-config`, and `deploy-plan` print only their JSON answer on stdout.
 * - `build` validates `package.json`, writes Draft-07 `package.schema.json` via `buildPackageManifest`, and compiles
 *   `src/index.ts` into `dist/convex/` when present.
 * - `audit` uses `defineAuditCommand` to validate `package.json` and `package.schema.json`, delegate core library
 *   checks (with `--all` / `JIVE_AUDIT_FULL=1` forwarding), type-check `dist/convex/tsconfig.json` without re-running
 *   `buildOrganization`, run scoped Convex query scan rules, validate `organizationDefinition`, and run
 *   `test/deploy.local.ts` against a fresh local Convex backend on `127.0.0.1` when present.
 * - `upload-artifacts` is a no-op because `deploy` pushes the Convex app directly.
 * - `deploy` builds `dist/` if declarative, provisions/verifies the Convex server, pushes the app, configures
 *   connectors/keys/resources, and verifies the CI gate.
 */
/** Fails, writing out the generic form, where `package.json` still uses a compute-only form 0.98.0 removed. */
const refuseRemovedComputeForm = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* pipe(
    fileSystem.readFileString(path.join(process.cwd(), "package.json")),
    Effect.mapError((error) => error.message),
  );
  const maybeReason = findRemovedComputeForm(text);
  if (Option.isSome(maybeReason)) return yield* Effect.fail(maybeReason.value);
});

export const cicd = {
  "build-plan": makeCicdCommand("build-plan", "validate package.json and print the CI/CD build plan JSON on stdout", function* () {
    yield* refuseRemovedComputeForm;
    const packageJson = yield* loadPackageJson(PackageJsonSchema);
    const maybeContext = yield* pipe(
      decodeOptionalPipelineContext(maybeVariable(PIPELINE_CONTEXT_ENV_VAR_NAME), "build-plan"),
      Effect.mapError((error) => error.message),
    );
    const encoded = yield* pipe(
      encodeBuildPlan(computeBuildPlan({ packageJson, maybeContext })),
      Effect.mapError((error) => error.message),
    );
    process.stdout.write(`${JSON.stringify(encoded)}\n`);
  }),
  "get-config": makeCicdCommand(
    "get-config",
    "legacy fallback: validate package.json and print the jive block as JSON on stdout when jive.cicd is present",
    function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const manifestText = yield* pipe(
        fileSystem.readFileString(path.join(process.cwd(), "package.json")),
        Effect.mapError((error) => error.message),
      );
      const { jive } = yield* pipe(
        Schema.decodeUnknownEffect(JiveBlock)(manifestText),
        Effect.mapError((error) => String(error)),
      );
      const manifest = yield* pipe(
        decodeOrganizationManifest(manifestText),
        Effect.mapError((error) => String(error)),
      );
      if (Option.isNone(manifest.jive.cicd)) {
        return yield* Effect.fail(LEGACY_GET_CONFIG_MISSING_CICD_MESSAGE);
      }
      process.stdout.write(`${JSON.stringify(jive)}\n`);
    },
  ),
  build: makeCicdCommand("build", "validate package.json, write package.schema.json, and compile src/index.ts into dist/convex/ when present", function* () {
    yield* pipe(
      validateBuildTarget(maybeVariable(BUILD_TARGET_ENV_VAR_NAME)),
      Effect.mapError((error) => error.message),
    );
    yield* refuseRemovedComputeForm;
    const root = process.cwd();
    const manifest = yield* buildPackageManifest({ rootDir: root, schema: PackageJsonSchema, maybeJsonSchema: Option.none() });
    if (!hasDeclarativeEntrypoint(root)) {
      yield* Effect.logInfo("Nothing to build: deploy pushes the Convex app's source");
      return;
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const built = yield* withCiStepTiming(
      "build:convex",
      pipe(
        buildOrganization({ spawner, root, env: baseCommandEnv(), maybeExpectedName: Option.some(manifest.jive.organization.name) }),
        Effect.mapError((error) => error.message),
      ),
    );
    yield* Effect.logInfo(`Built organization ${manifest.jive.organization.name} into ${built.outputDirectory} (${built.fileCount} files)`);
  }),
  audit: defineAuditCommand({
    abstraction: PACKAGE_NAME,
    description:
      "validate package.json and package.schema.json, run jive-abstract-library's audit (type-check, affected tests, lint, format-check, renovate.json), type-check the generated Convex app, run Convex query scan rules, validate organizationDefinition, and run test/deploy.local.ts against a fresh local Convex backend",
    layer: BunServices.layer,
    maybeManifest: Option.some({ schema: PackageJsonSchema, maybeJsonSchema: Option.none(), validate: () => Effect.void }),
    globalInputMatchers: [],
    lintExtensions: [convexScansLintExtension],
    phases: [duplicateAbstractsAuditPhase, generatedConvexTypecheckPhase, organizationDefinitionAuditPhase, localDeployTestAuditPhase],
    buildTargetMode: AuditBuildTargetMode.Custom({
      handle: (target) =>
        pipe(
          validateBuildTarget(Option.some(target)),
          Effect.mapError((error) => error.message),
          Effect.as("continue" as const),
        ),
    }),
    baseAuditMode: BaseAuditMode.DelegateToLibraryCli(),
  }),
  "upload-artifacts": makeCicdCommand("upload-artifacts", "no-op: an organization has no build artifacts to upload", function* () {
    yield* loadPackageJson(PackageJsonSchema);
    yield* Effect.logInfo("Nothing to upload: an organization has no build artifacts");
  }),
  "deploy-plan": makeCicdCommand(
    "deploy-plan",
    "print the unified deploy plan (or legacy per-environment deploy decision when JIVE_DEPLOY_ENVIRONMENT is set) on stdout",
    function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = process.cwd();
      const manifestText = yield* pipe(
        fileSystem.readFileString(path.join(root, "package.json")),
        Effect.mapError((error) => error.message),
      );
      const maybeEnvironment = Option.filter(maybeVariable(DEPLOY_ENVIRONMENT_ENV_VAR_NAME), isSet);
      if (Option.isSome(maybeEnvironment)) {
        const manifest = yield* pipe(
          decodeOrganizationManifest(manifestText),
          Effect.mapError((error) => String(error)),
        );
        const services = makeDeployServices({ spawner, path, root, maybeManifestUrl: manifest.jive.organization.url });
        const plan = yield* pipe(
          Effect.gen(() => deployPlan(manifest.jive.organization.name)),
          Effect.provide(services),
          Effect.mapError(formatFailure),
        );
        const encoded = yield* pipe(
          encodeDeployPlan(plan),
          Effect.mapError((error) => error.message),
        );
        process.stdout.write(`${JSON.stringify(encoded)}\n`);
        return;
      }
      const context = yield* pipe(
        decodePipelineContext(maybeVariable(PIPELINE_CONTEXT_ENV_VAR_NAME), "deploy-plan"),
        Effect.mapError((error) => error.message),
      );
      const manifest = yield* pipe(
        decodeOrganizationManifest(manifestText),
        Effect.mapError((error) => String(error)),
      );
      const services = makeDeployServices({ spawner, path, root, maybeManifestUrl: manifest.jive.organization.url });
      const plan = yield* pipe(
        Effect.gen(() => unifiedDeployPlan({ manifest, context })),
        Effect.provide(services),
        Effect.mapError(formatFailure),
      );
      const encoded = yield* pipe(
        encodeUnifiedDeployPlan(plan),
        Effect.mapError((error) => error.message),
      );
      process.stdout.write(`${JSON.stringify(encoded)}\n`);
    },
  ),
  deploy: makeCicdCommand(
    "deploy",
    "build src/index.ts if present, provision or verify the organization's Convex server, push the app, configure connectors and resources, and verify the CI gate",
    function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = process.cwd();
      const manifestText = yield* pipe(
        fileSystem.readFileString(path.join(root, "package.json")),
        Effect.mapError((error) => error.message),
      );
      const manifest = yield* pipe(
        decodeOrganizationManifest(manifestText),
        Effect.mapError((error) => String(error)),
      );
      const config = manifest.jive.organization;
      const { name, url: maybeManifestUrl, connect } = config;
      const maybeKeylessOnlyVar = Option.map(maybeVariable("JIVE_KEYLESS_DEPLOY_ONLY"), (value) => value.trim().toLowerCase());
      const keylessOnly = Option.contains(maybeKeylessOnlyVar, "true") || Option.contains(maybeKeylessOnlyVar, "1");
      const explicitCredentialsResult = resolveExplicitDeployCredentials({
        maybeDeployKey: maybeVariable("CONVEX_DEPLOY_KEY"),
        maybeAdminKey: maybeVariable("CONVEX_SELF_HOSTED_ADMIN_KEY"),
        keylessOnly,
      });
      if (Result.isFailure(explicitCredentialsResult)) {
        return yield* Effect.fail(explicitCredentialsResult.failure);
      }
      const maybeExplicitCredentials = explicitCredentialsResult.success;
      if (Option.isSome(maybeExplicitCredentials)) {
        const secret =
          maybeExplicitCredentials.value.hosting === "managed"
            ? Redacted.value(maybeExplicitCredentials.value.deployKey)
            : Redacted.value(maybeExplicitCredentials.value.adminKey);
        for (const line of maskCommands({ secret, inGitHubActions: Option.contains(maybeVariable("GITHUB_ACTIONS"), "true") })) {
          process.stdout.write(`${line}\n`);
        }
      }
      const build = pipe(
        buildOrganization({ spawner, root, env: baseCommandEnv(), maybeExpectedName: Option.some(name) }),
        Effect.mapError((error) => error.message),
      );
      const timedBuild = hasDeclarativeEntrypoint(root) ? withCiStepTiming("build:convex", build) : build;
      const built = yield* timedBuild;
      // A binding by name is bound on the connection its resource's connector names, among the connectors src/index.ts installs.
      const bindings = resolveBindings(config, built.connectors);
      if (Result.isFailure(bindings)) return yield* Effect.fail(bindings.failure);
      // GitHub sets it in every job: the owner of the organization's own repository, whose repositories the CI gate lets in.
      const maybeSource = Option.all({ name: maybeVariable("GITHUB_REPOSITORY"), id: maybeVariable("GITHUB_REPOSITORY_ID") });
      if (Option.isNone(maybeSource)) {
        return yield* Effect.fail("GitHub Actions must identify the source repository (GITHUB_REPOSITORY and GITHUB_REPOSITORY_ID).");
      }
      const maybeGithubOwner = Option.all({ id: maybeVariable("GITHUB_REPOSITORY_OWNER_ID"), login: maybeVariable("GITHUB_REPOSITORY_OWNER") });
      if (Option.isNone(maybeGithubOwner)) {
        return yield* Effect.fail(
          "the deploy runs only in a GitHub Actions job, which names its repository's owner (GITHUB_REPOSITORY_OWNER_ID, GITHUB_REPOSITORY_OWNER)",
        );
      }
      // Each connector connected from a pipeline variable: the deploy job's own value (Jive's server hands it NPM_TOKEN).
      const fromVariables = yield* Effect.forEach(connect, ({ mount, reach, variable }) =>
        Option.match(Option.filter(maybeVariable(variable), isSet), {
          onNone: () =>
            Effect.fail(
              `the deploy job has no ${variable}, which connects ${mount}; ensure the organization or repository provides ${variable} to the deploy job`,
            ),
          onSome: (value) => Effect.succeed({ mount, reach, value: Redacted.make(value) }),
        }),
      );
      const services = makeDeployServices({ spawner, path, root, maybeManifestUrl });
      const deployed = yield* pipe(
        Effect.gen(() =>
          deploy(
            {
              organization: name,
              maybeSource,
              githubOwner: maybeGithubOwner.value,
              bindings: bindings.success,
              setupResources: resolveDeploySetupPlan(config),
              setupBindings: setupBindingsOf(config),
              connect: fromVariables,
              connectors: built.connectors,
              workflows: built.workflows,
              maybeComputeLauncher: built.maybeComputeLauncher,
              ...(built.hasObservability === true ? { hasObservability: true } : {}),
            },
            { allowLegacyFallback: !keylessOnly, maybeExplicitCredentials },
          ),
        ),
        Effect.provide(services),
        Effect.mapError(formatFailure),
      );
      const summaryTarget =
        deployed.target.mode === "keyless"
          ? `keylessly to its Convex server at ${deployed.target.url}`
          : `to its ${deployed.target.hosting} Convex server at ${deployed.target.url}`;
      process.stderr.write(
        `deployed the organization ${name} ${summaryTarget}, registered its workflows, and its CI gate let this job in as ${deployed.jobHolder}\n`,
      );
    },
  ),
};

/** `jive-organization dev`: watches `package.json` and keeps `package.schema.json` current while editing. */
export const devCommand = Cli.command({
  description: "watch this organization package and keep its generated package.schema.json current while you work",
  flags: {},
  *run() {
    yield* Effect.promise(() => runDevServer({ genPackageJsonSchema: Effect.succeed(PackageJsonSchema), maybeWatchPaths: Option.some(["package.json"]) }));
  },
});

/** `jive-organization bootstrap <organization> <managed|self-hosted> <url> <installed-abstract-directory>`. */
export const bootstrapCommand = Cli.command({
  description: "bootstrap a new managed or self-hosted Convex deployment from the published organization template",
  flags: {},
  *run({ args }): Effect.fn.Return<void, Cli.CliError, Path.Path | FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner> {
    const runBootstrap = Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = process.cwd();
      const maybeAbstractDirectory = Arr.get(args, 3);
      if (Option.isNone(maybeAbstractDirectory) || Option.isSome(Arr.get(args, 4))) {
        return yield* Effect.fail(BOOTSTRAP_USAGE);
      }
      const { bootstrapOrganization, bootstrapTarget } = yield* Effect.promise(() => import("./bootstrap"));
      const request = yield* pipe(
        bootstrapTarget({
          maybeOrganization: Arr.get(args, 0),
          maybeHosting: Arr.get(args, 1),
          maybeUrl: Arr.get(args, 2),
          maybeDeployKey: maybeVariable("CONVEX_DEPLOY_KEY"),
          maybeAdminKey: maybeVariable("CONVEX_SELF_HOSTED_ADMIN_KEY"),
        }),
        Effect.mapError((error) => error.message),
      );
      const maybeSessionSyncSecret = Option.map(
        Option.filter(maybeVariable("JIVE_SESSION_SYNC_SECRET"), (value) => value.trim() !== ""),
        Redacted.make,
      );
      const maybeCreatorAccountId = Option.filter(maybeVariable("JIVE_BOOTSTRAP_CREATOR_ACCOUNT_ID"), (value) => value.trim() !== "");
      const maybeOrganizationDeployKey = Option.map(
        Option.filter(maybeVariable("JIVE_BOOTSTRAP_ORGANIZATION_DEPLOY_KEY"), (value) => value.trim() !== ""),
        Redacted.make,
      );
      const maybeSourceRepositoryId = Option.filter(maybeVariable("JIVE_BOOTSTRAP_SOURCE_REPOSITORY_ID"), (value) => value.trim() !== "");
      const maybeGithubOwnerId = Option.filter(maybeVariable("JIVE_BOOTSTRAP_GITHUB_OWNER_ID"), (value) => value.trim() !== "");
      const status = yield* pipe(
        bootstrapOrganization({
          ...request,
          abstractDirectory: path.resolve(root, maybeAbstractDirectory.value),
          base: baseCommandEnv(),
          maybeSessionSyncSecret,
          maybeCreatorAccountId,
          maybeOrganizationDeployKey,
          maybeSourceRepositoryId,
          maybeGithubOwnerId,
        }),
        Effect.mapError(formatFailure),
      );
      process.stdout.write(`${JSON.stringify({ status })}\n`);
    });
    yield* pipe(
      runBootstrap,
      Effect.catch((message: string) =>
        Effect.andThen(
          Effect.sync(() => process.stderr.write(`✗ ${message}\n`)),
          Effect.fail(new Cli.CliError({ message, exitCode: 1 })),
        ),
      ),
    );
  },
});
