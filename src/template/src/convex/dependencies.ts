import { componentsGeneric } from "convex/server"
import { dependencyFunctions, issuerMembership, repositoryAccountFunctions } from "jive-abstract-organization/app/index.js"
import manifest from "../../package.json"
import { connectors, organization } from "./installed"

const components = componentsGeneric()
const { list } = repositoryAccountFunctions({
  organization, installed: connectors, components, module: "repositoryAccounts", additionalAccountMounts: [],
})

// The owner chooses resources explicitly. The selection records intent only. The public actions
// cannot provision accounts or grants, and removal needs separate protection through deployment.
export const {
  add, additions, recordAddition, bindLockRun, readLockRun, clearLockRun, acceptLockResult,
  connectorWriter, connectorIndex, changeConnector,
} = dependencyFunctions({
  organization,
  connectors,
  components,
  operator: { membership: issuerMembership(), accounts: { list } },
  dependencies: manifest.dependencies,
  module: "dependencies",
})
