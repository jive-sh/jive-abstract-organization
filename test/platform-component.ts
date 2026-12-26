import type { GenericSchema, SchemaDefinition } from "convex/server";
import { Option, Predicate } from "effect";
import { fileURLToPath } from "node:url";

/** The workflow platform's real component, as `convexTest` registers one: `app.registerComponent(name, platformSchema, platformModules)`. */
const folder = fileURLToPath(new URL("../node_modules/@jive-sh/workflow-platform/component/", import.meta.url));
const files = [...new Bun.Glob("**/*.ts").scanSync(folder)].filter((file) => !file.endsWith(".test.ts"));
export const platformModules = Object.fromEntries(files.map((file) => [`./component/${file}`, () => import(folder + file)]));

const isSchemaModule = (module: unknown): module is { readonly default: SchemaDefinition<GenericSchema, boolean> } =>
  Predicate.hasProperty(module, "default") && Predicate.hasProperty(module.default, "tables");
export const platformSchema = Option.getOrThrow(Option.liftPredicate(isSchemaModule)(await import(`${folder}schema.ts`))).default;
