import { Result } from "effect"
import type { connectorAppEnv } from "../connectors/install"
import { connectorManifestOf } from "./connector-manifest"
import { appendToArray, appendToObject, boundNamesOf, identifierOf, withImport } from "./source-edits"

/** A package as the registry publishes one version of it, in npm's version document: what deciding how to install it reads. */
export interface PublishedPackage {
  readonly name: string
  readonly version: string
  readonly dependencies: Readonly<Record<string, string>>
  /** The `jive` block of the version's published manifest, undecoded; undefined where it has none. */
  readonly jive: unknown
  /** The `exports` of the version's published manifest, undecoded; undefined where it has none. */
  readonly exports: unknown
}

/** The organization's source files an install reads and writes, by path from the repository's root. */
export type SourceFiles = Readonly<Record<string, string>>

/**
 * Where the organization template keeps its lists: one file for what it installs (its connectors and its workflows'
 * names), one for its Convex app's config, and one for its workflows' definitions, which only the modules that run
 * workflows import.
 */
export const INSTALLED_FILE = "src/convex/installed.ts"
export const CONVEX_CONFIG_FILE = "src/convex/convex.config.ts"
export const INSTALLED_WORKFLOWS_FILE = "src/convex/installedWorkflows.ts"

/**
 * One kind of package an organization adds as a dependency: which packages of Jive's public index it is, and how the
 * organization's source installs one, beyond the dependency in `package.json`. Each kind knows its own lists and nothing
 * of the other's.
 */
export interface DependencyKind {
  /** The kind Jive's public package index lists the package under. */
  readonly indexKind: "connector" | "workflow"
  /** The name prefix every package of the kind has (Jive's naming convention). */
  readonly prefix: string
  /** The source files `install` edits, besides `package.json`. */
  readonly files: ReadonlyArray<string>
  /** `files` with the package installed, or why the source isn't in a shape this can add it to. */
  install(input: { readonly files: SourceFiles; readonly published: PublishedPackage }): Result.Result<SourceFiles, string>
}

const read = (files: SourceFiles, path: string): Result.Result<string, string> =>
  path in files ? Result.succeed(files[path]!) : Result.fail(`the repository has no ${path}`)

/** Refused when `source` already binds `name` at its top level, which a second import of it would bind twice. */
const unbound = (input: { readonly source: string; readonly file: string; readonly name: string }): Result.Result<void, string> => Result.gen(function* () {
  const bound = yield* boundNamesOf({ source: input.source, file: input.file })
  if (bound.includes(input.name)) return yield* Result.fail(`${input.file} already imports or declares ${input.name}`)
})

const CONNECTOR_PREFIX = "jive-connector-"

/**
 * The variables of the organization's app (`connectorAppEnv`) a connector gets, when its component declares one, as
 * `app.env.<name>`: a compute connector's `WORKER_REPORT_URL`, which the deploy sets, and the npm connector's
 * `NPM_REGISTRY_URL`, which tests set. The app's Jira and Convex OAuth client variables go to no connector: where those
 * secrets live is still open, so jive-sh-organization mounts both connectors without them.
 */
const APP_VARIABLES_FOR_CONNECTORS = ["WORKER_REPORT_URL", "NPM_REGISTRY_URL"] as const satisfies ReadonlyArray<keyof typeof connectorAppEnv>

/**
 * Set to "true" for every connector whose component declares it, as the template sets it for GitHub: the organization
 * stays on the first account it connects there until the app activates more (`repositoryAccounts`).
 */
const ACCOUNT_ACTIVATION = "REQUIRE_ACCOUNT_ACTIVATION"

/**
 * The environment `convex.config.ts` gives a connector's component, from the variables the component declares: account
 * activation on, and each app variable it declares. `CONNECTION_KEY` comes from `installConnectors`, and the rest (an API
 * address a test points elsewhere, an OAuth client) stay unset.
 */
const componentEnvOf = (declared: ReadonlyArray<string>): ReadonlyArray<string> => declared.flatMap((variable) => {
  if (variable === ACCOUNT_ACTIVATION) return [`${variable}: "true"`]
  return APP_VARIABLES_FOR_CONNECTORS.some((name) => name === variable) ? [`${variable}: app.env.${variable}`] : []
})

/**
 * A connector of the connector redesign, `jive-connector-<system>`: one package per account type. Its published
 * manifest's `jive.connector` says how it is installed (`connectorManifestOf`), and the edits are the ones
 * jive-sh-organization makes for each of its connectors: `installed.ts` imports the identity the package's main entry
 * exports and lists it, with `requestedResources`, under the name the connector's component gives itself, which
 * `installConnectors` and `connectorFunctions` both read; `convex.config.ts` imports the component under that name and
 * mounts it there, with the environment above. A name either file already has, or a mount `installed.ts` already lists,
 * is refused: it would install a second connector over the first.
 */
export const connectorKind: DependencyKind = {
  indexKind: "connector",
  prefix: CONNECTOR_PREFIX,
  files: [INSTALLED_FILE, CONVEX_CONFIG_FILE],
  install: ({ files, published }) => Result.gen(function* () {
    const connector = yield* connectorManifestOf(published)
    const inventory = yield* read(files, INSTALLED_FILE)
    const config = yield* read(files, CONVEX_CONFIG_FILE)
    const mount = JSON.stringify(connector.component)
    if (inventory.includes(`mount: ${mount}`)) return yield* Result.fail(`${INSTALLED_FILE} already lists a connector mounted as ${connector.component}`)
    yield* unbound({ source: inventory, file: INSTALLED_FILE, name: connector.identity })
    yield* unbound({ source: config, file: CONVEX_CONFIG_FILE, name: connector.component })
    const imported = yield* withImport({ source: inventory, file: INSTALLED_FILE, line: `import { ${connector.identity} } from ${JSON.stringify(published.name)}` })
    const installed = yield* appendToArray({
      source: imported, file: INSTALLED_FILE, anchor: "export const connectors",
      entry: `{ mount: ${mount}, identity: ${connector.identity}, requestedResources: true, modelGroups: false, movesFrom: [] }`,
    })
    const component = yield* withImport({
      source: config, file: CONVEX_CONFIG_FILE,
      line: `import ${connector.component} from ${JSON.stringify(`${published.name}/convex.config.js`)}`,
    })
    const env = componentEnvOf(connector.environment)
    const mounted = yield* appendToObject({
      source: component, file: CONVEX_CONFIG_FILE, anchor: "components:",
      entry: `${connector.component}: { component: ${connector.component}, env: ${env.length === 0 ? "{}" : `{ ${env.join(", ")} }`} }`,
    })
    return { [INSTALLED_FILE]: installed, [CONVEX_CONFIG_FILE]: mounted }
  }),
}

const WORKFLOW_PREFIX = "jive-agentic-workflow-"

/** The subpath a workflow package publishes its workflows' names at, a module that imports nothing. */
const WORKFLOW_NAMES_EXPORT = "./workflow-names"
/** The build that first publishes a workflow package's `<package>/workflow-names`; a package published earlier has none. */
export const WORKFLOW_NAMES_SINCE = "jive-abstract-agentic-workflow 0.5.0"

/** Whether the version's published manifest exports `<package>/workflow-names`. */
const publishesWorkflowNames = (published: PublishedPackage): boolean =>
  typeof published.exports === "object" && published.exports !== null && Object.hasOwn(published.exports, WORKFLOW_NAMES_EXPORT)

/**
 * A workflow package: its workflows' names, which it exports from `<package>/workflow-names`, spread into `installed.ts`'s
 * `workflowNames`, which `installWorkflows` installs a component per name from; and their definitions, which it exports
 * from `<package>/workflows`, spread into `installedWorkflows.ts`'s `workflows`, which `workflowFunctions` checks against
 * those names. A package published before its build wrote the names module is refused: `convex.config.ts` would have to
 * load its definitions to learn its names.
 */
export const workflowKind: DependencyKind = {
  indexKind: "workflow",
  prefix: WORKFLOW_PREFIX,
  files: [INSTALLED_FILE, INSTALLED_WORKFLOWS_FILE],
  install: ({ files, published }) => Result.gen(function* () {
    if (!publishesWorkflowNames(published)) {
      return yield* Result.fail(`${published.name}@${published.version} publishes no ${published.name}/workflow-names, which lists its workflows' names: rebuild it with ${WORKFLOW_NAMES_SINCE} or later and publish it again`)
    }
    const name = identifierOf({ name: published.name, prefix: WORKFLOW_PREFIX })
    const names = `${name}WorkflowNames`
    const namesImported = yield* withImport({
      source: yield* read(files, INSTALLED_FILE), file: INSTALLED_FILE,
      line: `import { workflowNames as ${names} } from ${JSON.stringify(`${published.name}/workflow-names`)}`,
    })
    const installed = yield* appendToArray({ source: namesImported, file: INSTALLED_FILE, anchor: "export const workflowNames", entry: `...${names}` })
    const definitionsImported = yield* withImport({
      source: yield* read(files, INSTALLED_WORKFLOWS_FILE), file: INSTALLED_WORKFLOWS_FILE,
      line: `import { workflows as ${name} } from ${JSON.stringify(`${published.name}/workflows`)}`,
    })
    const definitions = yield* appendToArray({ source: definitionsImported, file: INSTALLED_WORKFLOWS_FILE, anchor: "export const workflows", entry: `...${name}` })
    return { [INSTALLED_FILE]: installed, [INSTALLED_WORKFLOWS_FILE]: definitions }
  }),
}

/** The kind a package of Jive's public index is, by the prefix its name has. */
export const kindNamed = (name: string): DependencyKind | undefined =>
  [connectorKind, workflowKind].find((kind) => name.startsWith(kind.prefix) && name.length > kind.prefix.length)
