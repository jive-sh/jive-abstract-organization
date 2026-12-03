import { Result } from "effect"
import { kindNamed, type PublishedPackage, type SourceFiles } from "./kinds"
import { withDependency } from "./source-edits"

/** Also bundled for the shared CI runner, which cannot install the organization's dependencies to prepare a lock. */
export function preparationArtifacts(source: SourceFiles, published: PublishedPackage) {
  const manifest = source["package.json"]
  const kind = kindNamed(published.name)
  if (manifest === undefined || kind === undefined) throw new Error("Missing package manifest or unsupported package")
  const pinned = withDependency({ manifest, name: published.name, version: published.version })
  if (Result.isFailure(pinned)) throw new Error(pinned.failure)
  const config = kind.install({ files: source, published })
  if (Result.isFailure(config)) throw new Error(config.failure)
  return { manifest: pinned.success, config: config.success }
}
