/**
 * The generic resources every organization requires before its server can be deployed. Each is one resource type of a
 * resource provider. When the organization is created, the person satisfies each one by choosing a connector that
 * implements that provider and an instance that connector's connection reaches (Alex, 2026-12-11: "a connector must be
 * chosen that satisfies the generic resource from the relevant resource provider which an org requires"). Jive's server
 * reads this list when it records the instances chosen, so a resource added here is asked for at every creation.
 *
 * Imports nothing, so a consumer that only needs the list (Jive's server, the app) loads none of the organization's app.
 */
export interface OrganizationRequiredResource {
  /** The name the organization's records keep the chosen instance under. */
  readonly name: string;
  /** The resource provider's kind, as its `defineProvider` names it. */
  readonly provider: string;
  /** The resource type within that provider. */
  readonly type: string;
  /** What a person is asked to choose, as a screen labels it. */
  readonly label: string;
  /**
   * Whether the organization's Convex server is deployed from it: Jive binds the server to the chosen instance, and only
   * that instance's deploy job may deploy it.
   */
  readonly deploysServer: boolean;
}

/**
 * Today one: the infra-as-code repository, a repository of the git host provider. Its pushes deploy the organization, and
 * only jobs from it, by the git host's immutable ids of the repository and its owner, may deploy.
 */
export const ORGANIZATION_REQUIRED_RESOURCES: ReadonlyArray<OrganizationRequiredResource> = [
  { name: "infrastructureRepository", provider: "git-host", type: "repository", label: "Infrastructure repository", deploysServer: true },
];
