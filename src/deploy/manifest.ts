import { Effect, Schema } from "effect";
import {
  consistentResources,
  ManifestBinding,
  NamedResource,
  resolveDeploySetupPlan,
  type BoundResource,
  type ComputeNamedResource,
  type DeploySetupLinkedResource,
  type DeploySetupResource,
  type OrgNamedResource,
} from "./named-resources";
export {
  resolveDeploySetupPlan,
  type BoundResource,
  type ComputeNamedResource,
  type DeploySetupLinkedResource,
  type DeploySetupResource,
  type NamedResource,
  type OrgNamedResource,
};

/**
 * A connector the deploy connects from one of its job's pipeline variables (`NPM_TOKEN`, issued by the organization's
 * connector to the deploy job): the connector's mount, the variable, and the reach the connection gets.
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
 * The part of an organization package's `package.json` its deploy hooks read: `jive.organization.name`, the Jive
 * organization whose Convex server the package deploys, and optionally `jive.organization.url`, that Convex server's
 * URL (also configurable via `JIVE_ORGANIZATION_URL` or `CONVEX_SELF_HOSTED_URL`) so deploys talk directly to the
 * organization server without contacting `@jive-sh/server`.
 */
export const OrganizationManifest = Schema.Struct({
  jive: Schema.Struct({
    organization: Schema.Struct({
      name: Schema.String,
      url: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
      namedResources: listOf(NamedResource),
      resources: listOf(ManifestBinding),
      connect: listOf(ConnectFromVariable),
    }).check(Schema.makeFilter(consistentResources, { expected: "unique resource names, instances and workflow bindings with matching provider and type" })),
  }),
});
export type OrganizationManifest = typeof OrganizationManifest.Type;

/** Decodes a `package.json` file's text. */
export const decodeOrganizationManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(OrganizationManifest));
