import { renderTemplate, TEMPLATE_DIRECTORY, type TemplateFile } from "jive-abstract-abstraction"
import { Effect, FileSystem, Path, PlatformError, Schema } from "effect"

const Manifest = Schema.fromJsonString(Schema.Struct({
  dependencies: Schema.Record(Schema.String, Schema.String),
}))

/** Render the installed abstract's published template into the isolated deploy directory. */
export const writeBootstrapTemplate = Effect.fn(function* (input: {
  readonly abstractDirectory: string
  readonly destination: string
  readonly organization: string
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.join(input.abstractDirectory, TEMPLATE_DIRECTORY)
  const files: TemplateFile[] = []
  const readTree = (directory: string): Effect.Effect<void, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      for (const name of yield* fs.readDirectory(directory)) {
        const entry = path.join(directory, name)
        if ((yield* fs.stat(entry)).type === "Directory") yield* readTree(entry)
        else files.push({ path: path.relative(root, entry).split(path.sep).join("/"), contents: yield* fs.readFileString(entry) })
      }
    })
  yield* readTree(root)
  const rendered = yield* renderTemplate({ files, inputs: { name: input.organization, organization: input.organization } })
  const manifestFile = rendered.find((file) => file.path === "package.json")
  if (manifestFile === undefined) return yield* Effect.fail(new Error("The published template has no package.json."))
  const packageName = "jive-abstract-organization"
  const manifest = yield* Schema.decodeUnknownEffect(Manifest)(manifestFile.contents)
  if (!Object.hasOwn(manifest.dependencies, packageName)) {
    return yield* Effect.fail(new Error("The published template does not depend on its organization abstract."))
  }
  for (const file of rendered) {
    const destination = path.join(input.destination, file.path)
    yield* fs.makeDirectory(path.dirname(destination), { recursive: true })
    yield* fs.writeFileString(destination, file.path === "package.json"
      ? JSON.stringify({ ...JSON.parse(file.contents), dependencies: { ...manifest.dependencies, [packageName]: `file:${input.abstractDirectory}` } }, null, 2)
      : file.contents)
  }
})
