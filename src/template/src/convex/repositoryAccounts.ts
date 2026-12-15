import { componentsGeneric } from "convex/server"
import { repositoryAccountFunctions } from "jive-abstract-organization/app/index.js"
import { connectors, organization } from "./installed"

// Only the owner's explicit choice may change a repository's account.
export const { reassign } = repositoryAccountFunctions({
  organization, installed: connectors, components: componentsGeneric(), module: "repositoryAccounts", additionalAccountMounts: [],
})
