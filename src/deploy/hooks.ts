import { Effect } from "effect"
import { ConvexDeployer, type DeploymentTarget } from "./convex-deployer"
import { DeploymentProvisioner } from "./deployment-provisioner"
import { NoConvexServer, OrganizationDirectory } from "./organization-directory"

/** `jive:cicd:deploy:plan`: an organization always deploys, to its Convex server's address. */
export const deployPlan = function* (organization: string): Effect.fn.Return<{ readonly deploy: true; readonly url: string }, unknown, OrganizationDirectory> {
  const directory = yield* OrganizationDirectory
  return { deploy: true, url: yield* directory.convexServerUrl(organization) }
}

/** `jive:cicd:deploy`: pushes the app, refreshes its connection catalog and registers its workflows. */
export const deploy = function* (organization: string): Effect.fn.Return<DeploymentTarget, unknown, DeploymentProvisioner | ConvexDeployer | OrganizationDirectory> {
  const directory = yield* OrganizationDirectory
  const catalog = yield* directory.workflowConnections(organization)
  const provisioner = yield* DeploymentProvisioner
  const target = yield* provisioner.provision(organization)
  if (catalog.url !== target.url) {
    return yield* Effect.fail(new NoConvexServer({ organization, cause: "the recorded server changed while preparing the deploy" }))
  }
  const deployer = yield* ConvexDeployer
  const readConnections = Effect.gen(function* () {
    const latest = yield* directory.workflowConnections(organization)
    if (latest.url !== target.url) {
      return yield* Effect.fail(new NoConvexServer({ organization, cause: "the recorded server changed while reading its connections" }))
    }
    return latest.connections
  })
  yield* deployer.deploy(target, readConnections)
  return target
}
