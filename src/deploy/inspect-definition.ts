/**
 * Writes the parts of the organization definition an entrypoint exports that `auditOrganizationDefinition` validates.
 *
 * The audit runs this file's text as `bun -e <text> <file URL of the entrypoint>` in the organization's folder, so that the
 * organization's own Bun and packages load its module (audit-organization.ts). It imports only `effect`, which every
 * organization installs, and prints one line of JSON: `{ "missing": true }` when the module exports neither a default nor
 * `organizationDefinition`, else `{ "missing": false, "definition": … }`. Nothing here trusts the definition's shape: a
 * property that isn't there is left out, as JSON leaves out an undefined one, and the audit reports what is wrong.
 */
import { Array as Arr, Console, Effect, Option, Predicate } from "effect";

/** `value[key]`, or none where `value?.[key]` would be undefined for want of the property. */
const read = (value: unknown, key: string): Option.Option<unknown> => (Predicate.hasProperty(value, key) ? Option.some(value[key]) : Option.none());

/** A property as JSON.stringify writes one that may be missing: left out when it is. */
const field = (key: string, maybeValue: Option.Option<unknown>): Readonly<Record<string, unknown>> =>
  Option.match(maybeValue, { onNone: () => ({}), onSome: (value) => ({ [key]: value }) });

/** `value?.[key]` when it is an array, else none of it. */
const list = (value: unknown, key: string): ReadonlyArray<unknown> => {
  const maybeProperty = read(value, key);
  return Option.isSome(maybeProperty) && Arr.isArray(maybeProperty.value) ? maybeProperty.value : [];
};

/** `Boolean(value?.[key])`. */
const flag = (value: unknown, key: string): boolean => Option.exists(read(value, key), (property) => Boolean(property));

/** `Boolean(grant?.maybeEnvironment && grant.maybeEnvironment._tag === "Some")`. */
const hasEnvironment = (grant: unknown): boolean =>
  Option.exists(read(grant, "maybeEnvironment"), (environment) => Boolean(environment) && Option.exists(read(environment, "_tag"), (tag) => tag === "Some"));

const grantMounts = (holder: unknown): ReadonlyArray<Readonly<Record<string, unknown>>> =>
  list(holder, "resourceGrants").map((grant) => field("connectorMount", read(grant, "connectorMount")));

/** An object's parts the audit checks; anything else is passed on as it is, for the audit to refuse. */
const serialize = (definition: unknown): unknown =>
  Predicate.isObjectOrArray(definition)
    ? {
        ...field("_tag", read(definition, "_tag")),
        ...field("name", read(definition, "name")),
        connectors: list(definition, "connectors").map((connector) => field("mount", read(connector, "mount"))),
        teams: list(definition, "teams").map((team) => ({
          ...field("name", read(team, "name")),
          capabilities: list(team, "capabilities"),
          resourceGrants: grantMounts(team),
        })),
        teamNames: list(definition, "teamNames"),
        repositoryGrants: list(definition, "repositoryGrants").map((grant) => ({
          ...field("repositoryId", read(grant, "repositoryId")),
          ...field("scope", read(grant, "scope")),
          hasEnvironment: hasEnvironment(grant),
          resourceGrants: grantMounts(grant),
        })),
        workflowGrants: list(definition, "workflowGrants").map((grant) => ({
          ...field("workflow", read(grant, "workflow")),
          resourceGrants: grantMounts(grant),
        })),
        twoFactorRules: list(definition, "twoFactorRules").map((rule) => ({
          ...field("connectorMount", read(rule, "connectorMount")),
          human: flag(rule, "human"),
          agent: flag(rule, "agent"),
        })),
      }
    : definition;

const program = Effect.gen(function* () {
  const url = Option.getOrThrow(Arr.get(process.argv, 1));
  const loaded: unknown = yield* Effect.promise(() => import(url));
  const maybeDefinition = Option.orElse(read(loaded, "default"), () => read(loaded, "organizationDefinition"));
  yield* Console.log(
    JSON.stringify(
      Option.match(maybeDefinition, {
        onNone: () => ({ missing: true }),
        onSome: (definition) => ({ missing: false, definition: serialize(definition) }),
      }),
    ),
  );
});

await Effect.runPromise(program);
