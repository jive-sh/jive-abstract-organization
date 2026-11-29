import { Effect } from "effect"
import { ConvexDeployer, type DeploymentTarget } from "./convex-deployer"
import { DeploymentProvisioner } from "./deployment-provisioner"
import { OrganizationDirectory } from "./organization-directory"

/** `jive:cicd:deploy:plan`: an organization always deploys, to its Convex server's address. */
export const deployPlan = function* (organization: string): Effect.fn.Return<{ readonly deploy: true; readonly url: string }, unknown, OrganizationDirectory> {
  const directory = yield* OrganizationDirectory
  return { deploy: true, url: yield* directory.convexServerUrl(organization) }
}

/** `jive:cicd:deploy`: pushes the organization's Convex app to its server and registers its workflows there. */
export const deploy = function* (organization: string): Effect.fn.Return<DeploymentTarget, unknown, DeploymentProvisioner | ConvexDeployer> {
  const provisioner = yield* DeploymentProvisioner
  const target = yield* provisioner.provision(organization)
  const deployer = yield* ConvexDeployer
  yield* deployer.deploy(target)
  return target
}
