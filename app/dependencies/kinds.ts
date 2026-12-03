import { Result } from "effect"
import { appendToArray, appendToObject, identifierOf, withImport } from "./source-edits"

/** A package as the registry publishes one version of it: what deciding how to install it reads. */
export interface PublishedPackage {
  readonly name: string
  readonly version: string
  readonly dependencies: Readonly<Record<string, string>>
}

/** The organization's source files an install reads and writes, by path from the repository's root. */
export type SourceFiles = Readonly<Record<string, string>>

/** Where the organization template keeps its lists: one file for what it installs, one for its Convex app's config. */
export const INSTALLED_FILE = "src/convex/installed.ts"
export const CONVEX_CONFIG_FILE = "src/convex/convex.config.ts"

/**
 * One kind of package an organization adds as a dependency: which packages of Jive's public index it is, and how the
 * organization's source installs one, beyond the dependency in `package.json`. Each kind knows its own lists and nothing
 * of the other's.
 */
export interface DependencyKind {
  /** The kind Jive's public package index lists the package under. */
  readonly indexKind: "connector" | "workflow"
  /** The name prefix every package of the kind has (Jive's naming convention), which the identifier drops. */
  readonly prefix: string
  /** The source files `install` edits, besides `package.json`. */
  readonly files: ReadonlyArray<string>
  /** `files` with the package installed, or why the source isn't in a shape this can add it to. */
  install(input: { readonly files: SourceFiles; readonly published: PublishedPackage }): Result.Result<SourceFiles, string>
}

const read = (files: SourceFiles, path: string): Result.Result<string, string> =>
  path in files ? Result.succeed(files[path]!) : Result.fail(`the repository has no ${path}`)

const CONNECTOR_PREFIX = "jive-connector-"
const PROVIDER_PREFIX = "jive-abstract-connector-"

/**
 * The system a connector connects to, from the provider abstract it depends on: a connector is
 * `jive-connector-<provider>-<system>`, and which provider it implements is its dependency, never read from its name.
 */
export const connectorSystemOf = (published: PublishedPackage): Result.Result<string, string> => {
  const providers = Object.keys(published.dependencies).filter((name) => name.startsWith(PROVIDER_PREFIX) && name.length > PROVIDER_PREFIX.length)
  if (providers.length !== 1) return Result.fail(`${published.name}@${published.version} depends on ${providers.length === 0 ? "no" : "more than one"} provider abstract`)
  const provider = providers[0]!.slice(PROVIDER_PREFIX.length)
  const named = `${CONNECTOR_PREFIX}${provider}-`
  if (!published.name.startsWith(named) || published.name.length === named.length) return Result.fail(`${published.name} implements ${provider} but isn't named ${named}<system>`)
  return Result.succeed(published.name.slice(named.length))
}

/**
 * A connector: its component mounted in `convex.config.ts` under its mount name (the name without the prefix, in camel
 * case: `jive-connector-task-board-jira` is `taskBoardJira`, the name Jive's server mounted it under), and listed in
 * `installed.ts`'s `connectors`, which `installConnectors` and `connectorFunctions` both read.
 */
export const connectorKind: DependencyKind = {
  indexKind: "connector",
  prefix: CONNECTOR_PREFIX,
  files: [INSTALLED_FILE, CONVEX_CONFIG_FILE],
  install: ({ files, published }) => Result.gen(function* () {
    const system = yield* connectorSystemOf(published)
    const mount = identifierOf({ name: published.name, prefix: CONNECTOR_PREFIX })
    // DigitalOcean publishes camel-cased branding although its system ID has no separator.
    const identityExport = system === "digitalocean" ? "digitalOceanIdentity" : `${identifierOf({ name: system, prefix: "" })}Identity`
    const identity = `${mount}Identity`
    const inventory = yield* withImport({
      source: yield* read(files, INSTALLED_FILE), file: INSTALLED_FILE,
      line: `import { ${identityExport} as ${identity} } from ${JSON.stringify(published.name)}`,
    })
    const installed = yield* appendToArray({
      source: inventory, file: INSTALLED_FILE, anchor: "export const connectors",
      entry: `{ mount: ${JSON.stringify(mount)}, identity: ${identity} }`,
    })
    const imported = yield* withImport({ source: yield* read(files, CONVEX_CONFIG_FILE), file: CONVEX_CONFIG_FILE, line: `import ${mount} from ${JSON.stringify(`${published.name}/convex.config.js`)}` })
    const config = yield* appendToObject({ source: imported, file: CONVEX_CONFIG_FILE, anchor: "components:", entry: `${mount}: { component: ${mount} }` })
    return { [INSTALLED_FILE]: installed, [CONVEX_CONFIG_FILE]: config }
  }),
}

const WORKFLOW_PREFIX = "jive-agentic-workflow-"

/**
 * A workflow package: the definitions it exports from `<package>/workflows`, spread into `installed.ts`'s `workflows`,
 * which `installWorkflows` and `workflowFunctions` both read.
 */
export const workflowKind: DependencyKind = {
  indexKind: "workflow",
  prefix: WORKFLOW_PREFIX,
  files: [INSTALLED_FILE],
  install: ({ files, published }) => Result.gen(function* () {
    const name = identifierOf({ name: published.name, prefix: WORKFLOW_PREFIX })
    const imported = yield* withImport({ source: yield* read(files, INSTALLED_FILE), file: INSTALLED_FILE, line: `import { workflows as ${name} } from ${JSON.stringify(`${published.name}/workflows`)}` })
    const installed = yield* appendToArray({ source: imported, file: INSTALLED_FILE, anchor: "export const workflows", entry: `...${name}` })
    return { [INSTALLED_FILE]: installed }
  }),
}

/** The kind a package of Jive's public index is, by the prefix its name has. */
export const kindNamed = (name: string): DependencyKind | undefined =>
  [connectorKind, workflowKind].find((kind) => name.startsWith(kind.prefix) && name.length > kind.prefix.length)
