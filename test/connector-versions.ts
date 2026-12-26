import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Option, Schema } from "effect";
import { CONVEX_CONFIG_FILE, INSTALLED_FILE, INSTALLED_WORKFLOWS_FILE, type PublishedPackage } from "../app/dependencies/kinds";

/**
 * The connectors of the connector redesign as npm serves each one's version document, in `connector-versions/`: the
 * fields of the version's published manifest (publisher and maintainer fields left out), with the `jive.connector` block
 * jive-abstract-connector 0.10.2's build writes, read from that build of each connector at this version.
 */
const VERSIONS = {
  "jive-connector-github": "0.3.0",
  "jive-connector-cloudflare": "0.1.1",
  "jive-connector-jira": "0.1.1",
  "jive-connector-convex": "0.2.0",
  "jive-connector-digitalocean": "0.1.1",
  "jive-connector-npm": "0.2.0",
} as const;
export type PublishedConnectorName = keyof typeof VERSIONS;
export const PUBLISHED_CONNECTORS = Object.entries(VERSIONS).map(([name, version]) => ({ name, version }));

const read = (...path: ReadonlyArray<string>): string => readFileSync(join(import.meta.dir, ...path), "utf8");
const Document = Schema.StructWithRest(
  Schema.Struct({ version: Schema.String, dependencies: Schema.Record(Schema.String, Schema.String), jive: Schema.Unknown, exports: Schema.Unknown }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

/** One connector's version document, as npm answers `GET /<name>/<version>`. */
export const versionDocumentOf = (name: PublishedConnectorName) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Document))(read("connector-versions", `${name}-${VERSIONS[name]}.json`));

/** One connector as the catalog gives it: what the decision to install it reads from its version document. */
export const publishedConnector = (name: PublishedConnectorName): PublishedPackage => {
  const { version, dependencies, jive, exports } = versionDocumentOf(name);
  return { name, version, dependencies, maybeJive: Option.some(jive), maybeExports: Option.some(exports) };
};

/** The lists Add connector and Add workflow read and write, as an organization in `organizations/` has them. */
export const organizationFiles = (organization: "template-0.58.0" | "jive-sh") => {
  const file = (path: string) => read("organizations", organization, `${basename(path)}.txt`);
  return {
    [INSTALLED_FILE]: file(INSTALLED_FILE),
    [CONVEX_CONFIG_FILE]: file(CONVEX_CONFIG_FILE),
    [INSTALLED_WORKFLOWS_FILE]: file(INSTALLED_WORKFLOWS_FILE),
  } as const;
};

/** Those of an organization made from the template before 0.60.0, whose code isn't formatted. */
export const TEMPLATE_FILES = { "package.json": read("organizations/template-0.58.0/package.json.txt"), ...organizationFiles("template-0.58.0") } as const;
