import { Effect, Option, Schema } from "effect";
import { CicdSchema, makeJivePackageJsonSchema } from "jive-abstract-library";
import {
  consistentResources,
  findRemovedComputeForm,
  ManifestBinding,
  NamedResource,
  resolveDeploySetupPlan,
  type BoundResource,
  type DeploySetupLinkedResource,
  type DeploySetupResource,
} from "./named-resources";
export { resolveDeploySetupPlan, type BoundResource, type DeploySetupLinkedResource, type DeploySetupResource, type NamedResource };

/**
 * A connector the deploy connects from one of its job's pipeline variables (`NPM_TOKEN`, which Jive's server hands the
 * deploy job): the connector's mount, the variable, and the reach the connection gets.
 */
const ConnectFromVariable = Schema.Struct({
  mount: Schema.NonEmptyString,
  variable: Schema.NonEmptyString,
  reach: Schema.Array(Schema.NonEmptyString),
});
export type ConnectFromVariable = typeof ConnectFromVariable.Type;

/** A list of the manifest, empty when it is left out. */
const listOf = <Item extends Schema.Constraint>(item: Item) => Schema.Array(item).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])));

/**
 * The `jive.organization` block of an organization package's `package.json`: `name`, the Jive organization whose
 * Convex server the package deploys, optional `url` (the Convex server's origin, also configurable via
 * `JIVE_ORGANIZATION_URL` or `CONVEX_SELF_HOSTED_URL` so CI reaches the organization server directly without
 * contacting `@jive-sh/server`), plus optional named resources, workflow bindings, and pipeline-variable connector
 * wiring.
 */
export const OrganizationSchema = Schema.Struct({
  name: Schema.NonEmptyString,
  url: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  namedResources: listOf(NamedResource),
  resources: listOf(ManifestBinding),
  connect: listOf(ConnectFromVariable),
}).check(Schema.makeFilter(consistentResources, { expected: "unique resource names, and workflow bindings made once, by declared names with connectors" }));
export type OrganizationConfig = typeof OrganizationSchema.Type;

/**
 * Full `package.json` schema for a package extending `jive-abstract-organization`: the fields every Jive package has
 * (with transitional optional `jive.cicd` via `makeJivePackageJsonSchema`) plus `jive.organization`.
 */
export const PackageJsonSchema = makeJivePackageJsonSchema({ organization: OrganizationSchema });
export type PackageJson = typeof PackageJsonSchema.Type;

/** Fails with how to write the first compute-only entry 0.98.0 removed, where the text still has one, before decoding it. */
const refusingRemovedComputeForm =
  <A, E>(decode: (text: string) => Effect.Effect<A, E>) =>
  (text: string): Effect.Effect<A, E | Error> =>
    Option.match(findRemovedComputeForm(text), {
      onNone: () => decode(text),
      onSome: (reason) => Effect.fail(new Error(reason)),
    });

/** Decodes a full organization `package.json` file's text. */
export const decodePackageJson = refusingRemovedComputeForm(Schema.decodeUnknownEffect(Schema.fromJsonString(PackageJsonSchema)));

/**
 * The `jive` portion of an organization package's `package.json` read by deploy and transitional hooks: optional
 * legacy `jive.cicd` beside `jive.organization`.
 */
export const OrganizationManifest = Schema.Struct({
  jive: Schema.Struct({
    cicd: Schema.OptionFromOptionalKey(CicdSchema),
    organization: OrganizationSchema,
  }),
});
export type OrganizationManifest = typeof OrganizationManifest.Type;

/** Decodes a `package.json` file's text. */
export const decodeOrganizationManifest = refusingRemovedComputeForm(Schema.decodeUnknownEffect(Schema.fromJsonString(OrganizationManifest)));
