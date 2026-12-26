import { renderTemplate, TEMPLATE_DIRECTORY, type TemplateFile } from "jive-abstract-abstraction";
import { Array, Effect, FileSystem, Formatter, Option, Path, PlatformError, Schema } from "effect";

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    dependencies: Schema.Record(Schema.String, Schema.String),
  }),
);
/** The whole of it, each field where it was written: a Struct would move the ones it names to the front. */
const WholeManifest = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

/** Render the installed abstract's published template into the isolated deploy directory. */
export const writeBootstrapTemplate = Effect.fn(function* (input: {
  readonly abstractDirectory: string;
  readonly destination: string;
  readonly organization: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(input.abstractDirectory, TEMPLATE_DIRECTORY);
  const files: Array<TemplateFile> = [];
  const readTree = (directory: string): Effect.Effect<void, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      for (const name of yield* fs.readDirectory(directory)) {
        const entry = path.join(directory, name);
        if ((yield* fs.stat(entry)).type === "Directory") yield* readTree(entry);
        else files.push({ path: path.relative(root, entry).split(path.sep).join("/"), contents: yield* fs.readFileString(entry) });
      }
    });
  yield* readTree(root);
  const rendered = yield* renderTemplate({ files, inputs: { name: input.organization, organization: input.organization } });
  const maybeManifestFile = Array.findFirst(rendered, (file) => file.path === "package.json");
  if (Option.isNone(maybeManifestFile)) return yield* Effect.fail(new Error("The published template has no package.json."));
  const packageName = "jive-abstract-organization";
  const manifest = yield* Schema.decodeUnknownEffect(Manifest)(maybeManifestFile.value.contents);
  const wholeManifest = yield* Schema.decodeUnknownEffect(WholeManifest)(maybeManifestFile.value.contents);
  if (!Object.hasOwn(manifest.dependencies, packageName)) {
    return yield* Effect.fail(new Error("The published template does not depend on its organization abstract."));
  }
  for (const file of rendered) {
    const destination = path.join(input.destination, file.path);
    yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
    yield* fs.writeFileString(
      destination,
      file.path === "package.json"
        ? Formatter.formatJson({ ...wholeManifest, dependencies: { ...manifest.dependencies, [packageName]: `file:${input.abstractDirectory}` } }, { space: 2 })
        : file.contents,
    );
  }
});
