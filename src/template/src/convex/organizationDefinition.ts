import { createOrganization, ORGANIZATION_DEFAULTS } from "jive-abstract-organization/app/index.js";
import { connectors, organization, workflowNames } from "./installed";
import { workflows } from "./installedWorkflows";

/**
 * Declarative Infrastructure-as-Code definition of this organization: its connectors, workflows, resources, and teams.
 *
 * By default every organization starts with the `admin` team holding full organization permissions. To add teams and
 * wire resource-provider permissions, declare resource consts with `connector(...)` and `resourceProvider(...)`, define
 * teams with `defineTeam(...)`, and pass them here:
 *
 * ```ts
 * import { Option } from "effect";
 * import { gitHost } from "jive-resource-provider-git-host";
 * import { connector, defineTeam, orgPermissions, resourceGroup, resourceProvider, TEAM_DEFAULTS } from "jive-abstract-organization/app/index.js";
 *
 * const github = connector({ mount: "github", identity: githubIdentity, requestedResources: true, modelGroups: false, movesFrom: [] });
 * const git = resourceProvider(gitHost);
 * const appRepo = git.resource("repository", { connector: github, id: "my-org/my-app" });
 * const coreRepos = resourceGroup("core-repos", [appRepo]);
 * const engineering = defineTeam({
 *   ...TEAM_DEFAULTS,
 *   name: "engineering",
 *   maybeDescription: Option.some("Read workflows, comment, and read core repositories"),
 *   permissions: [
 *     orgPermissions.workflows.read,
 *     orgPermissions.workflows.comment,
 *     git.permissions.repository.read(coreRepos),
 *   ],
 * });
 * ```
 */
export const organizationDefinition = createOrganization({
  ...ORGANIZATION_DEFAULTS,
  name: organization,
  connectors,
  workflowNames,
  workflows,
  teams: [],
});
