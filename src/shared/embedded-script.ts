import { Schema } from "effect";

/**
 * What Bun gives for `import * as script from "./file" with { type: "text" }`: a namespace whose default is the file's
 * source. A script another process runs is imported so because the published CLI is a compiled binary, with no source
 * files on disk for that process to run, and so that the lint and the type check read the script as they read the rest.
 * The namespace form is what TypeScript, which knows only the file's own exports, accepts.
 */
const TextImport = Schema.Struct({ default: Schema.String });

/** The source of a script imported with `with { type: "text" }`, which its caller runs with `bun -e`. */
export const embeddedScript = (imported: unknown): string => Schema.decodeUnknownSync(TextImport)(imported).default;
