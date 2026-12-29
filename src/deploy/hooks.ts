import { Effect } from "effect";
import type { PipelineContext, UnifiedDeployPlan } from "jive-abstract-library";
import { organizationAudience } from "../shared/organization-ci";
import { ConvexDeployer, type DeploymentTarget, type DeploySetup } from "./convex-deployer";
import { DeploymentProvisioner } from "./deployment-provisioner";
import { GitHubActionsIdTokens } from "./github-actions-id-token";
import type { OrganizationManifest } from "./manifest";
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

/** What the deploy did: the server, and the holder its CI gate let this job in as. */
export interface Deployed {
  readonly target: DeploymentTarget;
  readonly jobHolder: string;
}

/**
 * `jive:cicd:deploy`: pushes the app to the server Jive's server records for the organization, sets up its connectors'
 * keys and the CI gate's GitHub owner (`githubOwner`, the deploy job's own repository's owner), binds the manifest's
 * resources and registers the workflows. Then it calls the server through the CI gate with this job's own ID token, so a
 * deploy whose gate refuses the organization's own deploy job fails.
 */
export const deploy = function* (
  setup: DeploySetup,
): Effect.fn.Return<Deployed, unknown, DeploymentProvisioner | ConvexDeployer | OrganizationDirectory | OrganizationServer | GitHubActionsIdTokens> {
  const { organization } = setup;
  const directory = yield* OrganizationDirectory;
  const provisioner = yield* DeploymentProvisioner;
  const target = yield* provisioner.provision(organization);
  const recorded = yield* directory.convexServerUrl(organization);
  if (recorded !== target.url) {
    return yield* Effect.fail(new NoConvexServer({ organization, cause: "the recorded server changed while preparing the deploy" }));
  }
  const deployer = yield* ConvexDeployer;
  yield* deployer.deploy(target, setup);
  const idTokens = yield* GitHubActionsIdTokens;
  const idToken = yield* idTokens.idToken(organizationAudience(organization));
  const server = yield* OrganizationServer;
  const jobHolder = yield* server.jobHolder({ url: target.url, idToken });
  return { target, jobHolder };
};
