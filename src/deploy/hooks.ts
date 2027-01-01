import { Effect, Option, Redacted, Result } from "effect";
import type { PipelineContext, UnifiedDeployPlan } from "jive-abstract-library";
import { organizationAudience } from "../shared/organization-ci";
import { ConvexDeployer, type DeploymentTarget, type DeploySetup } from "./convex-deployer";
import { DeploymentProvisioner } from "./deployment-provisioner";
import { GitHubActionsIdTokens } from "./github-actions-id-token";
import type { OrganizationManifest } from "./manifest";
import { ORG_SERVER_DEPLOY_REQUEST_DEFAULTS, OrgServerDeployerService, OrgServerDeployUnavailable, type OrgServerDeployResult } from "./org-server-deployer";
import { NoConvexServer, OrganizationDirectory } from "./organization-directory";
import { OrganizationServer } from "./organization-server";
import { deployOrderingFor, deployRunnerFor, deployVerbFor, requiredSecretsForDeployTask, selectDeployEnvironments } from "./plan";

/** Legacy per-environment `jive:cicd:deploy:plan`: an organization always deploys, to its Convex server's address. */
export const deployPlan = function* (organization: string): Effect.fn.Return<{ readonly deploy: true; readonly url: string }, unknown, OrganizationDirectory> {
  const directory = yield* OrganizationDirectory;
  return { deploy: true, url: yield* directory.convexServerUrl(organization) };
};

/**
 * Unified `jive:cicd:deploy:plan` (when `JIVE_DEPLOY_ENVIRONMENT` is unset): on non-deploying runs, returns
 * `{ tasks: [], ordering }` without contacting `@jive-sh/server` or requesting an OIDC token; on deploying runs,
 * reads the organization's Convex server URL once and plans each target with its runner and exact deploy secrets.
 */
export const unifiedDeployPlan = function* (input: {
  readonly manifest: OrganizationManifest;
  readonly context: PipelineContext;
}): Effect.fn.Return<UnifiedDeployPlan, unknown, OrganizationDirectory> {
  const { manifest, context } = input;
  const ordering = deployOrderingFor(manifest.jive.cicd);
  const environments = selectDeployEnvironments(manifest.jive.cicd, context);
  if (environments.length === 0) {
    yield* Effect.logInfo(`Skipping deploy: branch "${context.sourceBranch}" on event ${context.event.type} does not deploy this organization`);
    return { tasks: [], ordering };
  }
  const directory = yield* OrganizationDirectory;
  const url = yield* directory.convexServerUrl(manifest.jive.organization.name);
  const verb = deployVerbFor(manifest.jive.cicd);
  const runsOn = deployRunnerFor(manifest.jive.cicd);
  const requiredSecrets = [...requiredSecretsForDeployTask(manifest)];
  return {
    tasks: environments.map((environment) => ({
      name: `${verb} ${environment}`,
      environment,
      url,
      runsOn,
      requiredSecrets,
    })),
    ordering,
  };
};

/** Pre-supplied break-glass deploy credentials provided explicitly in CI (without calling `jive provision`). */
export type ExplicitDeployCredentials =
  | { readonly hosting: "managed"; readonly deployKey: Redacted.Redacted<string> }
  | { readonly hosting: "selfHosted"; readonly adminKey: Redacted.Redacted<string> };

export interface ResolveExplicitDeployCredentialsInput {
  readonly maybeDeployKey: Option.Option<string>;
  readonly maybeAdminKey: Option.Option<string>;
  readonly keylessOnly: boolean;
}

const nonEmptyTrimmed = (maybeValue: Option.Option<string>): Option.Option<string> =>
  Option.filter(
    Option.map(maybeValue, (value) => value.trim()),
    (value) => value !== "",
  );

/**
 * Resolves explicit break-glass deploy credentials from `CONVEX_DEPLOY_KEY` or `CONVEX_SELF_HOSTED_ADMIN_KEY`.
 * Returns `Option.none()` in normal keyless CI runs, fails closed when both are set simultaneously, and fails closed
 * when `keylessOnly` is enabled while either credential is present.
 */
export const resolveExplicitDeployCredentials = (
  input: ResolveExplicitDeployCredentialsInput,
): Result.Result<Option.Option<ExplicitDeployCredentials>, string> => {
  const maybeDeploy = nonEmptyTrimmed(input.maybeDeployKey);
  const maybeAdmin = nonEmptyTrimmed(input.maybeAdminKey);
  if (input.keylessOnly && (Option.isSome(maybeDeploy) || Option.isSome(maybeAdmin))) {
    return Result.fail("JIVE_KEYLESS_DEPLOY_ONLY forbids CONVEX_DEPLOY_KEY and CONVEX_SELF_HOSTED_ADMIN_KEY in the CI environment.");
  }
  if (Option.isSome(maybeDeploy) && Option.isSome(maybeAdmin)) {
    return Result.fail(
      "Both CONVEX_DEPLOY_KEY and CONVEX_SELF_HOSTED_ADMIN_KEY are set; provide at most one or remove both to use keyless org-server deploys.",
    );
  }
  if (Option.isSome(maybeDeploy)) {
    return Result.succeed(Option.some({ hosting: "managed", deployKey: Redacted.make(maybeDeploy.value) }));
  }
  if (Option.isSome(maybeAdmin)) {
    return Result.succeed(Option.some({ hosting: "selfHosted", adminKey: Redacted.make(maybeAdmin.value) }));
  }
  return Result.succeed(Option.none());
};

/** Options controlling keyless-first cutover and transitional legacy fallback in `deploy`. */
export interface DeployOptions {
  /**
   * Whether to fall back to deprecated `DeploymentProvisioner` + `ConvexDeployer` when the org server does not yet
   * expose `/ci/deploy/*` or `ORGANIZATION_DEPLOY_KEY`.
   */
  readonly allowLegacyFallback: boolean;
  /** Optional explicit break-glass deploy credential supplied directly in the CI environment. */
  readonly maybeExplicitCredentials: Option.Option<ExplicitDeployCredentials>;
}

export const DEPLOY_OPTIONS_DEFAULTS: DeployOptions = {
  allowLegacyFallback: true,
  maybeExplicitCredentials: Option.none(),
};

/** How the deploy pushed to the organization's Convex server (never holding secret credentials). */
export type DeployedTarget =
  | { readonly mode: "keyless"; readonly url: string; readonly httpOrigin: string; readonly result: OrgServerDeployResult }
  | { readonly mode: "legacy"; readonly url: string; readonly hosting: DeploymentTarget["hosting"] };

/** What the deploy did: the server target it deployed to, and the holder its CI gate let this job in as. */
export interface Deployed {
  readonly target: DeployedTarget;
  readonly jobHolder: string;
}

/**
 * `jive:cicd:deploy`: resolves the organization's Convex server URL via `OrganizationDirectory`, deploys keylessly
 * through `OrgServerDeployerService` (`POST /ci/deploy/{upload-url,push,finalize}`) without exposing any Convex deploy
 * key to the CI runner, and verifies the CI gate with this job's own OIDC token.
 *
 * Transitional safety during rollout (before `jive-sh/server#13` deploys one-time bootstrap pushes to every org):
 * - Only when `OrgServerDeployerService` reports `OrgServerDeployUnavailable` (HTTP 404 on `/ci/deploy/upload-url` or
 *   structured `{ status: "refused", reason: "deploy-key-not-configured" }` on `/ci/deploy/{upload-url,push,finalize}`
 *   after OIDC verification) and `allowLegacyFallback` is true, falls back to deprecated `DeploymentProvisioner` +
 *   `ConvexDeployer`.
 * - OIDC refusals (401/403), invalid arguments (400), bundling/upload/schema/readback failures NEVER fall back.
 * - Explicit break-glass credentials (`maybeExplicitCredentials`) invoke `ConvexDeployer` directly without contacting
 *   `DeploymentProvisioner` or `@jive-sh/server`.
 */
export const deploy = function* (
  setup: DeploySetup,
  options: DeployOptions = DEPLOY_OPTIONS_DEFAULTS,
): Effect.fn.Return<Deployed, unknown, OrganizationDirectory | OrganizationServer | GitHubActionsIdTokens> {
  const { organization } = setup;
  const directory = yield* OrganizationDirectory;
  const recorded = yield* directory.convexServerUrl(organization);
  const maybeOrgDeployer = yield* Effect.serviceOption(OrgServerDeployerService);
  const maybeProvisioner = yield* Effect.serviceOption(DeploymentProvisioner);
  const maybeLegacyDeployer = yield* Effect.serviceOption(ConvexDeployer);

  const runProvisionedLegacyDeploy = function* (): Effect.fn.Return<DeployedTarget, unknown> {
    if (Option.isNone(maybeProvisioner) || Option.isNone(maybeLegacyDeployer)) {
      return yield* Effect.fail("no legacy deployer services are configured");
    }
    const target = yield* maybeProvisioner.value.provision(organization);
    if (recorded !== target.url) {
      return yield* Effect.fail(new NoConvexServer({ organization, cause: "the recorded server changed while preparing the deploy" }));
    }
    yield* maybeLegacyDeployer.value.deploy(target, setup);
    return { mode: "legacy", url: target.url, hosting: target.hosting };
  };

  let deployedTarget: DeployedTarget;
  if (Option.isSome(options.maybeExplicitCredentials)) {
    if (Option.isNone(maybeLegacyDeployer)) {
      return yield* Effect.fail("explicit deploy credentials require ConvexDeployer");
    }
    yield* Effect.logWarning(
      "Deploying with explicit CONVEX_DEPLOY_KEY / CONVEX_SELF_HOSTED_ADMIN_KEY is deprecated; configure ORGANIZATION_DEPLOY_KEY on the organization server and remove CI deploy keys to deploy keylessly.",
    );
    const credentials = options.maybeExplicitCredentials.value;
    const explicitTarget: DeploymentTarget =
      credentials.hosting === "managed"
        ? { hosting: "managed", url: recorded, deployKey: credentials.deployKey }
        : { hosting: "selfHosted", url: recorded, adminKey: credentials.adminKey };
    yield* maybeLegacyDeployer.value.deploy(explicitTarget, setup);
    deployedTarget = { mode: "legacy", url: explicitTarget.url, hosting: explicitTarget.hosting };
  } else if (Option.isSome(maybeOrgDeployer)) {
    const orgDeployer = maybeOrgDeployer.value;
    const keylessOutcome = yield* Effect.result(Effect.gen(() => orgDeployer.deploy({ ...ORG_SERVER_DEPLOY_REQUEST_DEFAULTS, url: recorded, setup })));
    if (Result.isSuccess(keylessOutcome)) {
      deployedTarget = {
        mode: "keyless",
        url: keylessOutcome.success.url,
        httpOrigin: keylessOutcome.success.httpOrigin,
        result: keylessOutcome.success,
      };
    } else if (
      keylessOutcome.failure instanceof OrgServerDeployUnavailable &&
      options.allowLegacyFallback &&
      Option.isSome(maybeProvisioner) &&
      Option.isSome(maybeLegacyDeployer)
    ) {
      yield* Effect.logWarning(
        `Keyless deploy on ${recorded} is not yet available (${keylessOutcome.failure.reason}); falling back to deprecated legacy CLI deploy until the organization server runs 0.116.0+ with ORGANIZATION_DEPLOY_KEY configured.`,
      );
      deployedTarget = yield* runProvisionedLegacyDeploy();
    } else {
      return yield* Effect.fail(keylessOutcome.failure);
    }
  } else if (options.allowLegacyFallback && Option.isSome(maybeProvisioner) && Option.isSome(maybeLegacyDeployer)) {
    deployedTarget = yield* runProvisionedLegacyDeploy();
  } else {
    return yield* Effect.fail("no organization deployer service is configured");
  }

  const idTokens = yield* GitHubActionsIdTokens;
  const idToken = yield* idTokens.idToken(organizationAudience(organization));
  const server = yield* OrganizationServer;
  const jobHolder = yield* server.jobHolder({ url: deployedTarget.url, idToken });
  return { target: deployedTarget, jobHolder };
};
