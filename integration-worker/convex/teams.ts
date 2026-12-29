import { createTeamPolicy, teamFunctions, defineTeam, orgPermissions, TEAM_DEFAULTS } from "../../app/index";

export const policy = createTeamPolicy("fixture", [
  defineTeam({
    ...TEAM_DEFAULTS,
    name: "workers",
    permissions: [orgPermissions.workflows.work],
  }),
  defineTeam({
    ...TEAM_DEFAULTS,
    name: "intake",
    permissions: [orgPermissions.workflows.intake],
  }),
]);
export const { _accountTeams, bootstrapAdmin, setMemberTeams } = teamFunctions({
  organization: "fixture",
  policy,
  connectors: [],
  components: {},
});
