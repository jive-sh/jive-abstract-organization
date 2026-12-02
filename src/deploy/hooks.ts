import { Effect } from "effect"
import { ConvexDeployer, type DeploymentTarget } from "./convex-deployer"
import { DeploymentProvisioner } from "./deployment-provisioner"
import type { ResourceBinding } from "./manifest"
import { NoConvexServer, OrganizationDirectory } from "./organization-directory"

/** `jive:cicd:deploy:plan`: an organization always deploys, to its Convex server's address. */
export const deployPlan = function* (organization: string): Effect.fn.Return<{ readonly deploy: true; readonly url: string }, unknown, OrganizationDirectory> {
  const directory = yield* OrganizationDirectory
  return { deploy: true, url: yield* directory.convexServerUrl(organization) }
}

/** `jive:cicd:deploy`: pushes the app, refreshes its connection catalog, binds declared instances and registers the workflows. */
export const deploy = function* (organization: string, bindings?: ReadonlyArray<ResourceBinding>): Effect.fn.Return<DeploymentTarget, unknown, DeploymentProvisioner | ConvexDeployer | OrganizationDirectory> {
  const directory = yield* OrganizationDirectory
  const catalog = yield* directory.workflowConnections(organization)
  for (const binding of bindings ?? []) {
    if (!catalog.connections.some(({ connection }) => connection === binding.connection)) {
      return yield* Effect.fail(new NoConvexServer({ organization, cause: `${binding.workflow}/${binding.resource}: ${binding.connection} is not one of the organization's connections` }))
    }
  }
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
  yield* deployer.deploy(target, readConnections, bindings)
  return target
}
