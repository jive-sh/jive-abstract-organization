import { Option } from "effect";
import {
  ORGANIZATION_AUTHZ_POLICY_DEFAULTS,
  REPOSITORY_GRANTS_DEFAULTS,
  TEAM_DEFAULTS,
  connectorResourceGrant,
  createOrganizationAuthzPolicy,
  createTeamPolicy,
  defineRepositoryGrants,
  defineTeam,
  orgPermissions,
  teamFunctions,
} from "../../app/index";

export const policy = createTeamPolicy("fixture", [
  defineTeam({
    ...TEAM_DEFAULTS,
    name: "member",
    permissions: [orgPermissions.connectors.read],
  }),
]);

export const authzPolicy = createOrganizationAuthzPolicy({
  ...ORGANIZATION_AUTHZ_POLICY_DEFAULTS,
  organization: "fixture",
  teamPolicy: policy,
  repositoryGrants: [
    defineRepositoryGrants({
      ...REPOSITORY_GRANTS_DEFAULTS,
      repositoryId: "42",
      maybeRepository: Option.some("fixture-gh/site"),
      permissions: [
        connectorResourceGrant({
          connector: "github",
          provider: "git-host",
          resourceType: "repository",
          module: "repositories",
          instance: "fixture-gh/site",
          maybeImmutableId: Option.none(),
          permissions: ["read"],
        }),
        connectorResourceGrant({
          connector: "github",
          provider: "static-site-host",
          resourceType: "site",
          module: "sites",
          instance: "fixture-gh/site",
          maybeImmutableId: Option.none(),
          permissions: ["publish"],
        }),
        connectorResourceGrant({
          connector: "github",
          provider: "git-host",
          resourceType: "repository",
          module: "repositories",
          instance: "imported-gh/site",
          maybeImmutableId: Option.none(),
          permissions: ["read"],
        }),
        connectorResourceGrant({
          connector: "computeDigitalOcean",
          provider: "compute",
          resourceType: "worker",
          module: "workers",
          instance: "jive-compute-test",
          maybeImmutableId: Option.none(),
          permissions: ["run"],
        }),
      ],
    }),
  ],
});

export const { _accountTeams, bootstrapAdmin, myTeams, setMemberTeams } = teamFunctions({
  organization: "fixture",
  policy,
});
