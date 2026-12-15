import { Option, Result, Schema } from "effect"
import { connectorManifestOf } from "./connector-manifest"
import { connectorKind, CONVEX_CONFIG_FILE, INSTALLED_FILE, type PublishedPackage, type SourceFiles } from "./kinds"
import { withDependency } from "./source-edits"

const manifestOf = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))
const isDependencies = Schema.is(Schema.Record(Schema.String, Schema.String))
const unsupported = Result.fail("The connector installation cannot be reversed exactly.")

/** Only undo an unmodified template addition. Reapplying the existing installer must reproduce
 * all three files byte for byte. In particular, never delete a hand-edited object or other imports. */
export function withoutConnector(input: {
  readonly manifest: string
  readonly files: SourceFiles
  readonly published: PublishedPackage
  readonly mount: string
}): Result.Result<{ manifest: string; config: SourceFiles }, string> {
  const { manifest, files, published, mount } = input
  const declared = connectorManifestOf(published)
  const parsed = manifestOf(manifest)
  const inventory = files[INSTALLED_FILE]
  const config = files[CONVEX_CONFIG_FILE]
  if (Result.isFailure(declared) || declared.success.component !== mount || Option.isNone(parsed) ||
      !inventory || !config) return unsupported
  const { identity } = declared.success
  const { name, version } = published
  const dependencies = parsed.value.dependencies
  if (!isDependencies(dependencies) || dependencies[name] !== version) return unsupported
  const remaining = Object.fromEntries(Object.entries(dependencies).filter(([key]) => key !== name))
  const indent = /^\{\r?\n([ \t]+)"/.exec(manifest)?.[1]
  if (!indent) return unsupported
  const previous = JSON.stringify({ ...parsed.value, dependencies: remaining }, null, indent) + "\n"
  if (previous.includes(name) || previous.includes(JSON.stringify(mount)) || previous.includes('"' + mount + ':')) return unsupported
  const restored = withDependency({ manifest: previous, name, version })
  if (Result.isFailure(restored) || restored.success !== manifest) return unsupported

  const unlisted = inventory.split("\n").filter((line) =>
    line !== `import { ${identity} } from "${name}"` && !line.trimStart().startsWith(`{ mount: "${mount}",`)).join("\n")
  const unmounted = config.split("\n").filter((line) =>
    line !== `import ${mount} from "${name}/convex.config.js"` && !line.trimStart().startsWith(`${mount}: {`)).join("\n")
  if (unlisted.includes(name) || unlisted.includes(identity) || unlisted.includes(JSON.stringify(mount)) ||
      unmounted.includes(name) || unmounted.includes(mount)) return unsupported
  const before = { [INSTALLED_FILE]: unlisted, [CONVEX_CONFIG_FILE]: unmounted }
  const after = connectorKind.install({ files: before, published })
  if (Result.isFailure(after) || after.success[INSTALLED_FILE] !== inventory ||
      after.success[CONVEX_CONFIG_FILE] !== config) return unsupported
  return Result.succeed({ manifest: previous, config: before })
}
