import { componentsGeneric } from "convex/server";
import { teamFunctions } from "jive-abstract-organization/app/index.js";
import { organizationDefinition } from "./organizationDefinition";

/**
 * Team membership management and IaC resource-grant synchronization for this organization.
 *
 * Team definitions and their permissions are declared as IaC in `organizationDefinition.ts`, while user-to-team
 * assignments live as database records in `organizationTeamMemberships`. `syncResourceGrants` runs idempotently on
 * deploy to push each team's declared resource grants into the installed connectors.
 */
export const { bootstrapAdmin, listTeams, listMemberships, myTeams, setMemberTeams, removeMember, syncResourceGrants, _accountTeams } = teamFunctions({
  organization: organizationDefinition,
  components: componentsGeneric(),
});
