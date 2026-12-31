import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Option, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { ORGANIZATION_ENTRYPOINT_PATH } from "../build/build-organization";
import { validateOrganizationDefinition } from "../shared/organization-definition";
import { runCommand } from "./command";

/** Legacy path where older organizations export `organizationDefinition` before migrating to `src/index.ts`. */
export const ORGANIZATION_DEFINITION_PATH = "src/convex/organizationDefinition.ts";

const INSPECT_SCRIPT = `
const url = process.argv[1];
const mod = await import(url);
const hasDefault = Object.hasOwn(mod, "default");
const hasNamed = Object.hasOwn(mod, "organizationDefinition");
if (!hasDefault && !hasNamed) {
  process.stdout.write(JSON.stringify({ missing: true }));
} else {
  const def = hasDefault ? mod.default : mod.organizationDefinition;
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
    twoFactorRules: Array.isArray(def.twoFactorRules)
      ? def.twoFactorRules.map((r) => ({ connectorMount: r?.connectorMount, human: Boolean(r?.human), agent: Boolean(r?.agent) }))
      : [],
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
 * Validates an organization's exported `organizationDefinition` / default `createOrganization(...)` during
 * `jive-organization cicd audit`.
 *
 * Checks `src/index.ts` first (the declarative entrypoint), falling back to legacy `src/convex/organizationDefinition.ts`
 * when `src/index.ts` is absent. Succeeds with `{ validated: false }` only when neither file exists.
 */
export const auditOrganizationDefinition = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly root: string;
  readonly env: Readonly<Record<string, string>>;
  readonly maybeExpectedName: Option.Option<string>;
}): Effect.Effect<{ readonly validated: boolean }, Error> =>
  Effect.gen(function* () {
    const entrypoint = resolve(input.root, ORGANIZATION_ENTRYPOINT_PATH);
    const legacy = resolve(input.root, ORGANIZATION_DEFINITION_PATH);
    const maybeTarget = existsSync(entrypoint)
      ? Option.some({ file: entrypoint, displayPath: ORGANIZATION_ENTRYPOINT_PATH })
      : existsSync(legacy)
        ? Option.some({ file: legacy, displayPath: ORGANIZATION_DEFINITION_PATH })
        : Option.none();
    if (Option.isNone(maybeTarget)) return { validated: false };
    const { file, displayPath } = maybeTarget.value;
    const url = pathToFileURL(file).href;
    const result = yield* runCommand({
      spawner: input.spawner,
      command: "bun",
      args: ["-e", INSPECT_SCRIPT, url],
      cwd: input.root,
      env: input.env,
      stdoutMayBeShown: false,
      maybeStdin: Option.none(),
    }).pipe(Effect.mapError((cause) => new Error(`Could not load ${displayPath}: ${cause.message}`)));
    const maybeParsed = decodeInspectOutput(result.stdout.trim());
    if (Option.isNone(maybeParsed)) {
      return yield* Effect.fail(new Error(`Could not read inspection output for ${displayPath}.`));
    }
    if (maybeParsed.value.missing) {
      return yield* Effect.fail(new Error(`${displayPath} must export \`organizationDefinition\` created with \`createOrganization(...)\`.`));
    }
    const problems = validateOrganizationDefinition(maybeParsed.value.definition, input.maybeExpectedName);
    if (problems.length > 0) {
      return yield* Effect.fail(new Error(`Invalid organizationDefinition in ${displayPath}: ${problems.join("; ")}`));
    }
    return { validated: true };
  });
