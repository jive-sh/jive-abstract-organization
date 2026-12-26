import { Effect } from "effect";
import { organizationAudience } from "../shared/organization-ci";
import { ConvexDeployer, type DeploymentTarget, type DeploySetup } from "./convex-deployer";
import { DeploymentProvisioner } from "./deployment-provisioner";
import { GitHubActionsIdTokens } from "./github-actions-id-token";
import { NoConvexServer, OrganizationDirectory } from "./organization-directory";
import { OrganizationServer } from "./organization-server";

/** `jive:cicd:deploy:plan`: an organization always deploys, to its Convex server's address. */
export const deployPlan = function* (organization: string): Effect.fn.Return<{ readonly deploy: true; readonly url: string }, unknown, OrganizationDirectory> {
  const directory = yield* OrganizationDirectory;
  return { deploy: true, url: yield* directory.convexServerUrl(organization) };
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
