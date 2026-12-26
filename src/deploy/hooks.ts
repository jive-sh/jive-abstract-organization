import type { DeploySetupResource, NamedResource } from "./named-resources"
import { Effect, type Redacted } from "effect"
import { organizationAudience } from "../shared/organization-ci"
import { ConvexDeployer, type DeploymentTarget } from "./convex-deployer"
import { DeploymentProvisioner } from "./deployment-provisioner"
import { GitHubActionsIdTokens } from "./github-actions-id-token"
import type { ResourceBinding } from "./manifest"
import { NoConvexServer, OrganizationDirectory } from "./organization-directory"
import { OrganizationServer } from "./organization-server"

/** `jive:cicd:deploy:plan`: an organization always deploys, to its Convex server's address. */
export const deployPlan = function* (organization: string): Effect.fn.Return<{ readonly deploy: true; readonly url: string }, unknown, OrganizationDirectory> {
  const directory = yield* OrganizationDirectory
  return { deploy: true, url: yield* directory.convexServerUrl(organization) }
}

/** What the deploy did: the server, and the holder its CI gate let this job in as. */
export interface Deployed {
  readonly target: DeploymentTarget
  readonly jobHolder: string
}

/**
 * `jive:cicd:deploy`: pushes the app to the server Jive's server records for the organization, sets up its connectors'
 * keys and the CI gate's GitHub owner (`githubOwner`, the deploy job's own repository's owner), binds the manifest's
 * resources and registers the workflows. Then it calls the server through the CI gate with this job's own ID token, so a
 * deploy whose gate refuses the organization's own deploy job fails.
 */
export const deploy = function* (input: {
  readonly organization: string
  readonly source?: { readonly name: string; readonly id: string } | undefined
  readonly githubOwner: { readonly id: string; readonly login: string }
  readonly namedResources?: ReadonlyArray<NamedResource> | undefined
  readonly setupResources?: ReadonlyArray<DeploySetupResource> | undefined
  readonly bindings?: ReadonlyArray<ResourceBinding> | undefined
  readonly connect?: ReadonlyArray<{ readonly mount: string; readonly reach: ReadonlyArray<string>; readonly value: Redacted.Redacted<string> }> | undefined
}): Effect.fn.Return<Deployed, unknown, DeploymentProvisioner | ConvexDeployer | OrganizationDirectory | OrganizationServer | GitHubActionsIdTokens> {
  const { organization } = input
  const directory = yield* OrganizationDirectory
  const provisioner = yield* DeploymentProvisioner
  const target = yield* provisioner.provision(organization)
  const recorded = yield* directory.convexServerUrl(organization)
  if (recorded !== target.url) {
    return yield* Effect.fail(new NoConvexServer({ organization, cause: "the recorded server changed while preparing the deploy" }))
  }
  const deployer = yield* ConvexDeployer
  yield* deployer.deploy(target, { organization, githubOwner: input.githubOwner, ...(input.source === undefined ? {} : { source: input.source }), ...(input.namedResources ? { namedResources: input.namedResources } : {}), ...(input.setupResources ? { setupResources: input.setupResources } : {}), bindings: input.bindings ?? [], connect: input.connect ?? [] })
  const idTokens = yield* GitHubActionsIdTokens
  const idToken = yield* idTokens.idToken(organizationAudience(organization))
  const server = yield* OrganizationServer
  const jobHolder = yield* server.jobHolder({ url: target.url, idToken })
  return { target, jobHolder }
}
