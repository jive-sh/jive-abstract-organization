import { Array, Option, Predicate, Record, Result } from "effect";
import { connectorManifestOf } from "./connector-manifest";
import { appendToArray, appendToObject, boundNamesOf, identifierOf, withImport } from "./source-edits";

/** A package as the registry publishes one version of it, in npm's version document: what deciding how to install it reads. */
export interface PublishedPackage {
  readonly name: string;
  readonly version: string;
  readonly dependencies: Readonly<Record<string, string>>;
  /** The `jive` block of the version's published manifest, undecoded. */
  readonly maybeJive: Option.Option<unknown>;
  /** The `exports` of the version's published manifest, undecoded. */
  readonly maybeExports: Option.Option<unknown>;
}

/** The organization's source files an install reads and writes, by path from the repository's root. */
export type SourceFiles = Readonly<Record<string, string>>;

/**
 * Where the organization template keeps its lists: one file for what it installs (its connectors and its workflows'
 * names), one for its Convex app's config, and one for its workflows' definitions, which only the modules that run
 * workflows import.
 */
export const ORGANIZATION_INDEX_FILE = "src/index.ts";
export const INSTALLED_FILE = "src/convex/installed.ts";
export const CONVEX_CONFIG_FILE = "src/convex/convex.config.ts";
export const INSTALLED_WORKFLOWS_FILE = "src/convex/installedWorkflows.ts";

/**
 * One kind of package an organization adds as a dependency: which packages of Jive's public index it is, and how the
 * organization's source installs one, beyond the dependency in `package.json`. Each kind knows its own lists and nothing
 * of the other's.
 */
export interface DependencyKind {
  /** The kind Jive's public package index lists the package under. */
  readonly indexKind: "connector" | "workflow";
  /** The name prefix every package of the kind has (Jive's naming convention). */
  readonly prefix: string;
  /** The source files `install` edits, besides `package.json`. */
  readonly files: ReadonlyArray<string>;
  /** `files` with the package installed, or why the source isn't in a shape this can add it to. */
  install(input: { readonly files: SourceFiles; readonly published: PublishedPackage }): Result.Result<SourceFiles, string>;
}

const read = (files: SourceFiles, path: string): Result.Result<string, string> =>
  Result.fromOption(Record.get(files, path), () => `the repository has no ${path}`);

/** Refused when `source` already binds `name` at its top level, which a second import of it would bind twice. */
const unbound = (input: { readonly source: string; readonly file: string; readonly name: string }): Result.Result<void, string> =>
  Result.gen(function* () {
    const bound = yield* boundNamesOf({ source: input.source, file: input.file });
    if (bound.includes(input.name)) return yield* Result.fail(`${input.file} already imports or declares ${input.name}`);
  });

const CONNECTOR_PREFIX = "jive-connector-";

/**
 * Set to "true" for every connector whose component declares it, as the template sets it for GitHub: the organization
 * stays on the first account it connects there until the app activates more (`repositoryAccounts`).
 */
const ACCOUNT_ACTIVATION = "REQUIRE_ACCOUNT_ACTIVATION";

/**
 * The static overrides `convex.config.ts` gives a connector's component, from the variables the component declares:
 * account activation on when declared. Every other variable declared in the connector's manifest is declared on the
 * app by `connectorAppEnv(components)` and wired by `installConnectors` from `app.env`, along with `CONNECTION_KEY`.
 */
const componentEnvOf = (declared: ReadonlyArray<string>): ReadonlyArray<string> =>
  declared.includes(ACCOUNT_ACTIVATION) ? [`${ACCOUNT_ACTIVATION}: "true"`] : [];

/**
 * A connector of the connector redesign, `jive-connector-<system>`: one package per account type. Its published
 * manifest's `jive.connector` says how it is installed (`connectorManifestOf`), and the edits match the template:
 * `installed.ts` imports the identity the package's main entry exports and lists it, with `requestedResources`, under
 * the name the connector's component gives itself, which `installConnectors` and `connectorFunctions` both read;
 * `convex.config.ts` imports the component and its `package.json` manifest and mounts it in `components`, with any
 * static override above. A name either file already has, or a mount `installed.ts` already lists, is refused: it would
 * install a second connector over the first.
 */
export const connectorKind: DependencyKind = {
  indexKind: "connector",
  prefix: CONNECTOR_PREFIX,
  files: [ORGANIZATION_INDEX_FILE, INSTALLED_FILE, CONVEX_CONFIG_FILE],
  install: ({ files, published }) =>
    Result.gen(function* () {
      const connector = yield* connectorManifestOf(published);
      const mount = JSON.stringify(connector.component);
      const env = componentEnvOf(connector.environment);
      if (Record.has(files, ORGANIZATION_INDEX_FILE)) {
        const indexSource = yield* read(files, ORGANIZATION_INDEX_FILE);
        if (indexSource.includes(`mount: ${mount}`)) {
          return yield* Result.fail(`${ORGANIZATION_INDEX_FILE} already lists a connector mounted as ${connector.component}`);
        }
        yield* unbound({ source: indexSource, file: ORGANIZATION_INDEX_FILE, name: connector.identity });
        const imported = yield* withImport({
          source: indexSource,
          file: ORGANIZATION_INDEX_FILE,
          line: `import { ${connector.identity} } from ${JSON.stringify(published.name)}`,
        });
        const envSuffix = env.length === 0 ? "" : `, componentEnv: { ${env.join(", ")} }`;
        const entry = `connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: ${mount}, identity: ${connector.identity}${envSuffix} })`;
        const updated = yield* appendToArray({
          source: imported,
          file: ORGANIZATION_INDEX_FILE,
          anchor: "connectors:",
          entry,
        });
        const result: SourceFiles = { [ORGANIZATION_INDEX_FILE]: updated };
        return result;
      }
      const inventory = yield* read(files, INSTALLED_FILE);
      const config = yield* read(files, CONVEX_CONFIG_FILE);
      const manifestName = `${connector.component}Manifest`;
      if (inventory.includes(`mount: ${mount}`)) return yield* Result.fail(`${INSTALLED_FILE} already lists a connector mounted as ${connector.component}`);
      yield* unbound({ source: inventory, file: INSTALLED_FILE, name: connector.identity });
      yield* unbound({ source: config, file: CONVEX_CONFIG_FILE, name: connector.component });
      yield* unbound({ source: config, file: CONVEX_CONFIG_FILE, name: manifestName });
      const imported = yield* withImport({
        source: inventory,
        file: INSTALLED_FILE,
        line: `import { ${connector.identity} } from ${JSON.stringify(published.name)}`,
      });
      const installed = yield* appendToArray({
        source: imported,
        file: INSTALLED_FILE,
        anchor: "export const connectors",
        entry: `{ mount: ${mount}, identity: ${connector.identity}, requestedResources: true, modelGroups: false, movesFrom: [] }`,
      });
      const component = yield* withImport({
        source: config,
        file: CONVEX_CONFIG_FILE,
        line: `import ${connector.component} from ${JSON.stringify(`${published.name}/convex.config.js`)}`,
      });
      const withManifest = yield* withImport({
        source: component,
        file: CONVEX_CONFIG_FILE,
        line: `import ${manifestName} from ${JSON.stringify(`${published.name}/package.json`)}`,
      });
      const mounted = yield* appendToObject({
        source: withManifest,
        file: CONVEX_CONFIG_FILE,
        anchor: "const components",
        entry: `${connector.component}: { component: ${connector.component}, manifest: ${manifestName}, env: ${env.length === 0 ? "{}" : `{ ${env.join(", ")} }`} }`,
      });
      const result: SourceFiles = { [INSTALLED_FILE]: installed, [CONVEX_CONFIG_FILE]: mounted };
      return result;
    }),
};

const WORKFLOW_PREFIX = "jive-agentic-workflow-";

/** The subpath a workflow package publishes its workflows' names at, a module that imports nothing. */
const WORKFLOW_NAMES_EXPORT = "./workflow-names";
/** The build that first publishes a workflow package's `<package>/workflow-names`; a package published earlier has none. */
export const WORKFLOW_NAMES_SINCE = "jive-abstract-agentic-workflow 0.5.0";

/** Whether the version's published manifest exports `<package>/workflow-names`. */
const publishesWorkflowNames = ({ maybeExports }: PublishedPackage): boolean =>
  Option.exists(maybeExports, (exports) => Predicate.isObjectOrArray(exports) && Object.hasOwn(exports, WORKFLOW_NAMES_EXPORT));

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
  files: [ORGANIZATION_INDEX_FILE, INSTALLED_FILE, INSTALLED_WORKFLOWS_FILE],
  install: ({ files, published }) =>
    Result.gen(function* () {
      if (!publishesWorkflowNames(published)) {
        return yield* Result.fail(
          `${published.name}@${published.version} publishes no ${published.name}/workflow-names, which lists its workflows' names: rebuild it with ${WORKFLOW_NAMES_SINCE} or later and publish it again`,
        );
      }
      const name = identifierOf({ name: published.name, prefix: WORKFLOW_PREFIX });
      if (Record.has(files, ORGANIZATION_INDEX_FILE)) {
        const indexSource = yield* read(files, ORGANIZATION_INDEX_FILE);
        yield* unbound({ source: indexSource, file: ORGANIZATION_INDEX_FILE, name });
        const imported = yield* withImport({
          source: indexSource,
          file: ORGANIZATION_INDEX_FILE,
          line: `import { workflows as ${name} } from ${JSON.stringify(`${published.name}/workflows`)}`,
        });
        const updated = yield* appendToArray({
          source: imported,
          file: ORGANIZATION_INDEX_FILE,
          anchor: "workflows:",
          entry: `...${name}`,
        });
        const result: SourceFiles = { [ORGANIZATION_INDEX_FILE]: updated };
        return result;
      }
      const names = `${name}WorkflowNames`;
      const namesImported = yield* withImport({
        source: yield* read(files, INSTALLED_FILE),
        file: INSTALLED_FILE,
        line: `import { workflowNames as ${names} } from ${JSON.stringify(`${published.name}/workflow-names`)}`,
      });
      const installed = yield* appendToArray({ source: namesImported, file: INSTALLED_FILE, anchor: "export const workflowNames", entry: `...${names}` });
      const definitionsImported = yield* withImport({
        source: yield* read(files, INSTALLED_WORKFLOWS_FILE),
        file: INSTALLED_WORKFLOWS_FILE,
        line: `import { workflows as ${name} } from ${JSON.stringify(`${published.name}/workflows`)}`,
      });
      const definitions = yield* appendToArray({
        source: definitionsImported,
        file: INSTALLED_WORKFLOWS_FILE,
        anchor: "export const workflows",
        entry: `...${name}`,
      });
      const result: SourceFiles = { [INSTALLED_FILE]: installed, [INSTALLED_WORKFLOWS_FILE]: definitions };
      return result;
    }),
};

/** The kind a package of Jive's public index is, by the prefix its name has. */
export const findKind = (name: string): Option.Option<DependencyKind> =>
  Array.findFirst([connectorKind, workflowKind], ({ prefix }) => name.startsWith(prefix) && name.length > prefix.length);
