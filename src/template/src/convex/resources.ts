import { componentsGeneric } from "convex/server"
import { issuerMembership, resourceOperatorFunctions, type NamedResourceRegistration } from "jive-abstract-organization/app/index.js"
import { gitHost } from "jive-abstract-resource-provider-git-host"
import { objectStore } from "jive-abstract-resource-provider-object-store"
import { staticSiteHost } from "jive-abstract-resource-provider-static-site-host"
import manifest from "../../package.json"
import { connectors, organization } from "./installed"

// Proposal. Each public name needs its own binding. For example, an organization that declares
// team/web in its manifest could publish { provider: "git-host", name: "site", type: "repository",
// host: "github.com", instance: "team/web", connection: "github:<connection id>" }.
// The manifest supplies the immutable IDs. Neither declaration gives anyone access.
const registrations: ReadonlyArray<NamedResourceRegistration> = []

/** The namedResources module exports the actions. Keep provider definitions with the organization's own bindings. */
export function installedResources() {
  return resourceOperatorFunctions({
    module: "namedResources",
    organization,
    configuration: manifest.jive.organization,
    installed: connectors,
    components: componentsGeneric(),
    providers: [gitHost, staticSiteHost, objectStore],
    registrations,
    authority: issuerMembership(),
  })
}
