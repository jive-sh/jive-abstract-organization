import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Option, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { validateOrganizationDefinition } from "../shared/organization-definition";
import { runCommand } from "./command";

/** Standard path where an organization exports its `createOrganization(...)` const (`organizationDefinition`). */
export const ORGANIZATION_DEFINITION_PATH = "src/convex/organizationDefinition.ts";

const INSPECT_SCRIPT = `
const url = process.argv[1];
const mod = await import(url);
if (!Object.hasOwn(mod, "organizationDefinition")) {
  process.stdout.write(JSON.stringify({ missing: true }));
} else {
  const def = mod.organizationDefinition;
  const serialized = def && typeof def === "object" ? {
    _tag: def._tag,
    name: def.name,
    connectors: Array.isArray(def.connectors) ? def.connectors.map((c) => ({ mount: c?.mount })) : [],
    teams: Array.isArray(def.teams) ? def.teams.map((t) => ({
      name: t?.name,
      capabilities: Array.isArray(t?.capabilities) ? [...t.capabilities] : [],
      resourceGrants: Array.isArray(t?.resourceGrants) ? t.resourceGrants.map((g) => ({ connectorMount: g?.connectorMount })) : [],
    })) : [],
    teamNames: Array.isArray(def.teamNames) ? [...def.teamNames] : [],
  } : def;
  process.stdout.write(JSON.stringify({ missing: false, definition: serialized }));
}
`;

const InspectOutput = Schema.Union([
  Schema.Struct({ missing: Schema.Literal(true) }),
  Schema.Struct({ missing: Schema.Literal(false), definition: Schema.Unknown }),
]);
const decodeInspectOutput = Schema.decodeUnknownOption(Schema.fromJsonString(InspectOutput));

/**
 * Validates an organization's exported `organizationDefinition` const during `jive-organization cicd audit`.
 *
 * When `src/convex/organizationDefinition.ts` is absent (older organization repositories not yet migrated), succeeds
 * without error. When present, evaluates the module in a `bun` subprocess rooted at `input.root` (so it works identically
 * whether `jive-organization` runs from source or as a compiled standalone binary) and strictly validates that it exports
 * a valid `organizationDefinition` created by `createOrganization(...)` matching `maybeExpectedName`.
 */
export const auditOrganizationDefinition = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly root: string;
  readonly env: Readonly<Record<string, string>>;
  readonly maybeExpectedName: Option.Option<string>;
}): Effect.Effect<{ readonly validated: boolean }, Error> =>
  Effect.gen(function* () {
    const file = resolve(input.root, ORGANIZATION_DEFINITION_PATH);
    if (!existsSync(file)) return { validated: false };
    const url = pathToFileURL(file).href;
    const result = yield* runCommand({
      spawner: input.spawner,
      command: "bun",
      args: ["-e", INSPECT_SCRIPT, url],
      cwd: input.root,
      env: input.env,
      stdoutMayBeShown: false,
      maybeStdin: Option.none(),
    }).pipe(Effect.mapError((cause) => new Error(`Could not load ${ORGANIZATION_DEFINITION_PATH}: ${cause.message}`)));
    const maybeParsed = decodeInspectOutput(result.stdout.trim());
    if (Option.isNone(maybeParsed)) {
      return yield* Effect.fail(new Error(`Could not read inspection output for ${ORGANIZATION_DEFINITION_PATH}.`));
    }
    if (maybeParsed.value.missing) {
      return yield* Effect.fail(new Error(`${ORGANIZATION_DEFINITION_PATH} must export \`organizationDefinition\` created with \`createOrganization(...)\`.`));
    }
    const problems = validateOrganizationDefinition(maybeParsed.value.definition, input.maybeExpectedName);
    if (problems.length > 0) {
      return yield* Effect.fail(new Error(`Invalid organizationDefinition in ${ORGANIZATION_DEFINITION_PATH}: ${problems.join("; ")}`));
    }
    return { validated: true };
  });
