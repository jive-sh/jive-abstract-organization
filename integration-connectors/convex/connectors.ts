import { componentsGeneric } from "convex/server"
import { connectorFunctions, repositoryAccountFunctions } from "../../app/index"
import { connectors, organization } from "./installed"

const installed = { organization, installed: connectors, components: componentsGeneric() }
const repositoryAccounts = repositoryAccountFunctions({ ...installed, module: "connectors", additionalAccountMounts: ["github"] })
export const { observe, reconcile } = repositoryAccounts
export const { connections, serverEnvironment, call, issue, caller, allow, connectFromVariable, sealForImport, groups, startSignIn, pollSignIn } = connectorFunctions({ ...installed, repositoryAccounts })
