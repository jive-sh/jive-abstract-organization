import { componentsGeneric } from "convex/server"
import { connectorFunctions, issuerMembership, repositoryAccountFunctions } from "jive-abstract-organization/app/index.js"
import { requiredRepositoryFunctions } from "jive-abstract-organization/app/connectors/required-repositories.js"
import { connectors, organization } from "./installed"

const installation = { organization, installed: connectors, components: componentsGeneric() }
const { list } = repositoryAccountFunctions({ ...installation, module: "repositoryAccounts", additionalAccountMounts: [] })

/**
 * The functions over the organization's connectors. `connections` (the organization's own inventory),
 * `serverEnvironment`, `connectFromVariable` and `sealForImport` are internal. `call`, `issue` and `allow` are public,
 * for a job the CI gate lets in (`auth.config.ts`) or a person Jive signed a token for, and each connector checks the
 * caller's grant before it acts; `caller` says who the server takes the caller for, which the deploy checks with its
 * own job's token. `groups`, `startSignIn` and `pollSignIn` are the app's Connectors flow, for the organization's people.
 */
export const {
  connections, serverEnvironment, call, issue, allow, caller, connectFromVariable, sealForImport, groups,
  request, startSignIn, pollSignIn, organizationSshKey,
} = connectorFunctions({
  ...installation,
  repositoryAccountReader: { list },
  gitHostSignIn: { module: "connectors", authority: issuerMembership() },
})

/** Repository choices for an owner setting up the organization's infrastructure repository. */
export const { repositoryChoices, verifyRepositoryChoice } = requiredRepositoryFunctions(installation)
