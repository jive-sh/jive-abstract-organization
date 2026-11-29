import { Schema } from "effect"

/**
 * The part of an organization package's `package.json` its deploy hooks read: `jive.organization.name`, the Jive
 * organization whose Convex server the package deploys. Whether that server is managed by Jive or self-hosted is the
 * organization's choice, recorded on `@jive-sh/server` when the organization was created, never in the manifest.
 */
export const OrganizationManifest = Schema.Struct({
  jive: Schema.Struct({ organization: Schema.Struct({ name: Schema.String }) }),
})
export type OrganizationManifest = typeof OrganizationManifest.Type

/** Decodes a `package.json` file's text. */
export const decodeOrganizationManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(OrganizationManifest))
