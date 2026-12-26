import { Schema } from "effect"
import {
  consistentResources,
  ManifestBinding,
  NamedResource,
  ResourceBinding,
  resolveDeploySetupPlan,
  type ComputeNamedResource,
  type DeploySetupLinkedResource,
  type DeploySetupResource,
  type OrgNamedResource,
} from "./named-resources"
export type ResourceBinding = typeof ResourceBinding.Type & { readonly provider?: string; readonly type?: string }
export {
  resolveDeploySetupPlan,
  type ComputeNamedResource,
  type DeploySetupLinkedResource,
  type DeploySetupResource,
  type NamedResource,
  type OrgNamedResource,
}

/**
 * A connector the deploy connects from one of its job's pipeline variables (`NPM_TOKEN`, which Jive's server hands the
 * deploy job): the connector's mount, the variable, and the reach the connection gets.
 */
const ConnectFromVariable = Schema.Struct({
  mount: Schema.NonEmptyString,
  variable: Schema.NonEmptyString,
  reach: Schema.Array(Schema.NonEmptyString),
})
export type ConnectFromVariable = typeof ConnectFromVariable.Type

/**
 * The part of an organization package's `package.json` its deploy hooks read: `jive.organization.name`, the Jive
 * organization whose Convex server the package deploys. Whether that server is managed by Jive or self-hosted is the
 * organization's choice, recorded on `@jive-sh/server` when the organization was created, never in the manifest.
 */
export const OrganizationManifest = Schema.Struct({
  jive: Schema.Struct({
    organization: Schema.Struct({
      name: Schema.String,
      npmProvisionOnUnprotectedRef: Schema.optionalKey(Schema.Boolean),
      namedResources: Schema.optionalKey(Schema.Array(NamedResource)),
      resources: Schema.optionalKey(Schema.Array(ManifestBinding)),
      connect: Schema.optionalKey(Schema.Array(ConnectFromVariable)),
    }).check(Schema.makeFilter(consistentResources, { expected: "unique resource names, instances and workflow bindings with matching provider and type" })),
  }),
})
export type OrganizationManifest = typeof OrganizationManifest.Type

/** Decodes a `package.json` file's text. */
export const decodeOrganizationManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(OrganizationManifest))
