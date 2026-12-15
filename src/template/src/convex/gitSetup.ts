import { componentsGeneric } from "convex/server"
import { gitSetupFunctions, issuerMembership } from "jive-abstract-organization/app/index.js"
import manifest from "../../package.json"
import { connectors } from "./installed"

export const { repositories, access, identity, tree } = gitSetupFunctions({
  configuration: manifest.jive.organization,
  installed: connectors,
  components: componentsGeneric(),
  authority: issuerMembership(),
})
