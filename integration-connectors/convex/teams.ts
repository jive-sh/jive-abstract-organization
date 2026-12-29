import { createTeamPolicy, teamFunctions } from "../../app/index";

export const policy = createTeamPolicy("fixture", []);
export const { _accountTeams, bootstrapAdmin, setMemberTeams } = teamFunctions({
  organization: "fixture",
  policy,
  connectors: [],
  components: {},
});
