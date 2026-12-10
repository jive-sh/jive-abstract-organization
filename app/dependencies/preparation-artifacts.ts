import { Result } from "effect"
import { kindNamed, type PublishedPackage, type SourceFiles } from "./kinds"
import { withDependency } from "./source-edits"

/** The manifest every preparation reads and pins the package in. */
const MANIFEST_FILE = "package.json"

/**
 * The organization's files the runner reads to prepare `name`'s lock: its manifest and each file its kind edits
 * (`src/convex/installed.ts` and `src/convex/installedWorkflows.ts` for a workflow package), so the runner reads exactly
 * what this server reads and edits.
 */
export function preparationSourceFiles(name: string): ReadonlyArray<string> {
  const kind = kindNamed(name)
  if (kind === undefined) throw new Error("Unsupported package")
  return [MANIFEST_FILE, ...kind.files]
}

/**
 * Also bundled for the shared CI runner, which cannot install the organization's dependencies to prepare a lock. The
 * runner reads `published` from npm's document of the pinned version, as this server's catalog does, `jive` block and
 * `exports` included: a connector's `jive.connector` says what the source edits are, and a workflow package's `exports`
 * says whether it publishes its workflows' names, so both write the same edits or refuse the same package.
 */
export function preparationArtifacts(source: SourceFiles, published: PublishedPackage) {
  const manifest = source[MANIFEST_FILE]
  const kind = kindNamed(published.name)
  if (manifest === undefined || kind === undefined) throw new Error("Missing package manifest or unsupported package")
  const pinned = withDependency({ manifest, name: published.name, version: published.version })
  if (Result.isFailure(pinned)) throw new Error(pinned.failure)
  const config = kind.install({ files: source, published })
  if (Result.isFailure(config)) throw new Error(config.failure)
  return { manifest: pinned.success, config: config.success }
}
