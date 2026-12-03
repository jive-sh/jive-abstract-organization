import { componentsGeneric } from "convex/server"
import { connectorFunctions } from "../../app/index"
import { connectors, organization } from "./installed"

export const { connections, serverEnvironment, call, issue, caller, allow, connectFromVariable, sealForImport, groups, startSignIn, pollSignIn } = connectorFunctions({ organization, installed: connectors, components: componentsGeneric() })
