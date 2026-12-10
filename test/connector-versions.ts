import { readFileSync } from "node:fs"
import { join } from "node:path"
import { CONVEX_CONFIG_FILE, INSTALLED_FILE, INSTALLED_WORKFLOWS_FILE, type PublishedPackage } from "../app/dependencies/kinds"

/**
 * The connectors of the connector redesign as npm serves each one's version document, in `connector-versions/`: the
 * fields of the version's published manifest (publisher and maintainer fields left out), with the `jive.connector` block
 * jive-abstract-connector 0.10.2's build writes, read from that build of each connector at this version.
 */
export const PUBLISHED_CONNECTORS = [
  { name: "jive-connector-github", version: "0.3.0" },
  { name: "jive-connector-cloudflare", version: "0.1.1" },
  { name: "jive-connector-jira", version: "0.1.1" },
  { name: "jive-connector-convex", version: "0.2.0" },
  { name: "jive-connector-digitalocean", version: "0.1.1" },
  { name: "jive-connector-npm", version: "0.2.0" },
] as const

export type PublishedConnectorName = (typeof PUBLISHED_CONNECTORS)[number]["name"]

/** One connector's version document, as npm answers `GET /<name>/<version>`. */
export const versionDocumentOf = (name: PublishedConnectorName): Record<string, unknown> => {
  const { version } = PUBLISHED_CONNECTORS.find((connector) => connector.name === name)!
  return JSON.parse(readFileSync(join(import.meta.dir, "connector-versions", `${name}-${version}.json`), "utf8"))
}

/** One connector as the catalog gives it: what the decision to install it reads from its version document. */
export const publishedConnector = (name: PublishedConnectorName): PublishedPackage => {
  const document = versionDocumentOf(name)
  return {
    name, version: document["version"] as string, dependencies: document["dependencies"] as Record<string, string>,
    jive: document["jive"], exports: document["exports"],
  }
}

const template = (path: string) => readFileSync(join(import.meta.dir, "../src/template", path), "utf8")

/** The files of an organization made from this abstract's template, which Add connector and Add workflow read and write. */
export const TEMPLATE_FILES = {
  "package.json": template("package.json"),
  [INSTALLED_FILE]: template(INSTALLED_FILE),
  [CONVEX_CONFIG_FILE]: template(CONVEX_CONFIG_FILE),
  [INSTALLED_WORKFLOWS_FILE]: template(INSTALLED_WORKFLOWS_FILE),
} as const
