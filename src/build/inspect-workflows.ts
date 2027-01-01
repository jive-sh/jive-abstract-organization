/**
 * Reads the names `src/workflows.ts` exports, in order, and bundles it as Convex bundles its default runtime (for the
 * browser), recording each import of a Node or Bun built-in and the file making it instead of failing on the first.
 *
 * The build runs this file's text as `bun -e <text> <path of src/workflows.ts>` in the organization's folder, so that the
 * organization's own Bun and packages load its module (organization-workflows.ts). It imports only built-ins and `effect`,
 * which every organization installs, and prints one line of JSON that organization-workflows.ts decodes.
 */
import { isBuiltin } from "node:module";
import { Array as Arr, Console, Effect, Option, Predicate } from "effect";

/** A workflow's name, or "" for an entry that has none, which the build then reports as a mismatch. */
const nameOf = (workflow: unknown): string => (Predicate.hasProperty(workflow, "name") && Predicate.isString(workflow.name) ? workflow.name : "");

/** Bundles `entry` for the browser, recording each import of a Node or Bun built-in and the file making it. */
const bundleForConvex = (entry: string) =>
  Effect.gen(function* () {
    const nodeOnlyImports: Array<{ readonly importer: string; readonly path: string }> = [];
    const result = yield* Effect.promise(() =>
      Bun.build({
        entrypoints: [entry],
        target: "browser",
        throw: false,
        plugins: [
          {
            name: "node-only-imports",
            setup(build) {
              build.onResolve({ filter: /.*/ }, (args) => {
                if (!args.path.startsWith("bun:") && !isBuiltin(args.path)) return;
                nodeOnlyImports.push({ importer: args.importer, path: args.path });
                return { path: args.path, external: true };
              });
            },
          },
        ],
      }),
    );
    return { nodeOnlyImports, bundleErrors: result.success ? [] : result.logs.map((log) => String(log)) };
  });

const program = Effect.gen(function* () {
  const entry = Option.getOrThrow(Arr.get(process.argv, 1));
  const loaded: unknown = yield* Effect.promise(() => import(entry));
  const maybeList = Predicate.hasProperty(loaded, "workflows") && Arr.isArray(loaded.workflows) ? Option.some(loaded.workflows) : Option.none();
  const { nodeOnlyImports, bundleErrors } = yield* bundleForConvex(entry);
  yield* Console.log(
    JSON.stringify({
      names: Option.match(maybeList, { onNone: () => ({ present: false }), onSome: (list) => ({ present: true, value: list.map(nameOf) }) }),
      nodeOnlyImports,
      bundleErrors,
    }),
  );
});

await Effect.runPromise(program);
