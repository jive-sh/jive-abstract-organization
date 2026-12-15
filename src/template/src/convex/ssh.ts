import { componentsGeneric } from "convex/server"
import { issuerMembership, organizationSshFunctions } from "jive-abstract-organization/app/index.js"
import { connectors, organization } from "./installed"

// Only publicKey and sign are public. Provisioning and the connector use internal functions.
export const { ensure, lookup, sealedKey, store, publicKey, sign } = organizationSshFunctions({
  module: "ssh",
  organization,
  installed: connectors,
  components: componentsGeneric(),
  authority: issuerMembership(),
})
