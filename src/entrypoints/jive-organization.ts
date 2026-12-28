#!/usr/bin/env bun
import { resolveBindings, resolveDeploySetupPlan } from "../deploy/named-resources";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Array, Cause, Effect, FileSystem, Layer, Logger, Option, Path, pipe, Record, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { runLibraryHook } from "jive-abstract-library";
import { ChildProcessSpawner } from "effect/process";
import { auditOrganizationDefinition } from "../deploy/audit-organization";
import { ConvexCliDeployer, ConvexDeployer } from "../deploy/convex-deployer";
import { DeploymentProvisioner, JiveOrgDeploymentProvisioner } from "../deploy/deployment-provisioner";
import { deploy, deployPlan } from "../deploy/hooks";
import { GitHubActionsIdTokenRequester, GitHubActionsIdTokens } from "../deploy/github-actions-id-token";
import { decodeOrganizationManifest } from "../deploy/manifest";
import { DirectOrganizationDirectory, OrganizationDirectory } from "../deploy/organization-directory";
import { ConvexOrganizationServer, OrganizationServer } from "../deploy/organization-server";

/**
 * `jive-organization cicd <hook>`: the six CI/CD hooks of an organization package, run from its root. `get-config` and
 * `deploy-plan` print only their JSON answer on stdout, as the CI/CD contract requires; everything else, every hook's
 * logs and failure included, goes to stderr, where the pipeline shows it (it reads only stdout, and drops it on failure).
 * An organization's Convex app is pushed as source by `deploy`, so `build` and `upload-artifacts` have nothing to do.
 */
const maybeArgument = (index: number): Option.Option<string> => Array.get(process.argv, index + 2);
const maybeGroup = maybeArgument(0);
const maybeHook = maybeArgument(1);
const maybeVariable = (name: string): Option.Option<string> => Option.fromUndefinedOr(process.env[name]);
/** What a usage error repeats of the command line. */
const given = (maybeWord: Option.Option<string>): string => Option.getOrElse(maybeWord, () => "nothing");

const JiveBlock = Schema.fromJsonString(Schema.Struct({ jive: Schema.Unknown }));

const program = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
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
    const status = yield* bootstrapOrganization({ ...request, abstractDirectory: path.resolve(root, maybeAbstractDirectory.value), base });
    return yield* Effect.sync(() => process.stdout.write(`${JSON.stringify({ status })}\n`));
  }
  const manifestText = yield* fileSystem.readFileString(path.join(root, "package.json"));
  // The jive CLI gets GitHub Actions OIDC variables to call the organization's own server directly via `jive org`.
  const maybeRequestUrl = maybeVariable("ACTIONS_ID_TOKEN_REQUEST_URL");
  const maybeRequestToken = maybeVariable("ACTIONS_ID_TOKEN_REQUEST_TOKEN");
  const isSet = (value: string) => value !== "";
  const idTokenRequest = Record.getSomes({
    ACTIONS_ID_TOKEN_REQUEST_URL: Option.filter(maybeRequestUrl, isSet),
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: Option.filter(maybeRequestToken, isSet),
    JIVE_ORGANIZATION: Option.filter(maybeVariable("JIVE_ORGANIZATION"), isSet),
    JIVE_ORGANIZATION_URL: Option.filter(maybeVariable("JIVE_ORGANIZATION_URL"), isSet),
    JIVE_ORGANIZATION_HTTP_URL: Option.filter(maybeVariable("JIVE_ORGANIZATION_HTTP_URL"), isSet),
  });

  const organization = Effect.map(decodeOrganizationManifest(manifestText), (manifest) => manifest.jive.organization);
  const makeServices = (maybeManifestUrl: Option.Option<string>) => {
    const maybeEnvUrl = Option.filter(maybeVariable("JIVE_ORGANIZATION_URL"), isSet);
    const maybeSelfHostedUrl = Option.filter(maybeVariable("CONVEX_SELF_HOSTED_URL"), isSet);
    const maybeResolvedUrl = pipe(
      maybeEnvUrl,
      Option.orElse(() => maybeManifestUrl),
      Option.orElse(() => maybeSelfHostedUrl),
    );
    return pipe(
      Layer.mergeAll(
        Layer.succeed(
          DeploymentProvisioner,
          new JiveOrgDeploymentProvisioner({
            spawner,
            cwd: root,
            env: { ...base, ...idTokenRequest },
            maybeUrl: maybeResolvedUrl,
            maybeSelfHostedAdminKey: Option.filter(maybeVariable("CONVEX_SELF_HOSTED_ADMIN_KEY"), isSet),
            maybeDeployKey: Option.filter(maybeVariable("CONVEX_DEPLOY_KEY"), isSet),
            maybeJiveBin: Option.filter(maybeVariable("JIVE_BIN"), isSet),
            inGitHubActions: Option.contains(maybeVariable("GITHUB_ACTIONS"), "true"),
          }),
        ),
        Layer.succeed(ConvexDeployer, new ConvexCliDeployer({ spawner, convex: path.join(root, "node_modules", ".bin", "convex"), cwd: root, base })),
        Layer.succeed(OrganizationServer, new ConvexOrganizationServer()),
        Layer.succeed(
          OrganizationDirectory,
          new DirectOrganizationDirectory({
            maybeEnvUrl,
            maybeManifestUrl,
            maybeSelfHostedUrl,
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
  };

  if (!Option.contains(maybeGroup, "cicd")) return yield* Effect.fail(new Error(`usage: jive-organization cicd <hook> (got ${given(maybeGroup)})`));
  switch (given(maybeHook)) {
    case "get-config": {
      const { jive } = yield* Schema.decodeUnknownEffect(JiveBlock)(manifestText);
      yield* decodeOrganizationManifest(manifestText);
      return yield* Effect.sync(() => process.stdout.write(`${JSON.stringify(jive)}\n`));
    }
    case "build":
      return yield* Effect.logInfo("Nothing to build: deploy pushes the Convex app's source");
    case "audit": {
      // The shared audit of every Jive package: the type check, the tests, the lint and the format check.
      yield* pipe(
        runLibraryHook("audit"),
        Effect.mapError((failure) => new Error(failure)),
      );
      const config = yield* organization;
      yield* auditOrganizationDefinition({ spawner, root, env: base, maybeExpectedName: Option.some(config.name) });
      return;
    }
    case "upload-artifacts":
      return yield* Effect.logInfo("Nothing to upload: an organization has no build artifacts");
    case "deploy-plan": {
      const { name, url: maybeManifestUrl } = yield* organization;
      const plan = yield* pipe(
        Effect.gen(() => deployPlan(name)),
        Effect.provide(makeServices(maybeManifestUrl)),
      );
      return yield* Effect.sync(() => process.stdout.write(`${JSON.stringify(plan)}\n`));
    }
    case "deploy": {
      const config = yield* organization;
      const { name, url: maybeManifestUrl, namedResources, connect } = config;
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
      // Each connector connected from a pipeline variable: the deploy job's own value (issued by the organization's connector).
      const fromVariables = yield* Effect.forEach(connect, ({ mount, reach, variable }) =>
        Option.match(Option.filter(maybeVariable(variable), isSet), {
          onNone: () => Effect.fail(new Error(`the deploy job has no ${variable}, which connects ${mount}; list it in jive.cicd.requiredSecrets`)),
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
        Effect.provide(makeServices(maybeManifestUrl)),
      );
      return yield* Effect.sync(() =>
        process.stderr.write(
          `deployed the organization ${name} to its ${deployed.target.hosting} Convex server at ${deployed.target.url}, registered its workflows, and its CI gate let this job in as ${deployed.jobHolder}\n`,
        ),
      );
    }
    default:
      return yield* Effect.fail(
        new Error(`usage: jive-organization cicd get-config | build | audit | deploy-plan | upload-artifacts | deploy (got ${given(maybeHook)})`),
      );
  }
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
