import { convexSiteUrl } from "@jive-sh/server-client"
import { pipelineIdentitiesOf } from "./ci-gate/claims"
import type { InstalledConnector } from "./connectors/inventory"
import { WORKER_ISSUER, organizationAccessAudience, organizationAudience } from "./worker-access/claims"
import { ORGANIZATION_WORKER_JWKS_PATH, organizationIssuer, organizationWorkerAudience } from "./worker-access/organization-tokens"

/**
 * Where Jive's server publishes the keys it signs an organization's worker and access tokens with: the main server's
 * own site, never api.jive.sh's key set, which serves Convex's key. An organization passes another (`jive.jwks`,
 * `jive.accessJwks`) for tests, or when Jive publishes its access tokens' keys elsewhere.
 */
export const JIVE_JWKS_URL = `${convexSiteUrl}/.well-known/jwks.json`

/**
 * What an organization's `auth.config.ts` exports: the only callers its server knows. Convex tells the providers apart
 * by issuer and audience, and each answers only for a token made for this organization:
 * - each installed git host connector's pipelines, by the issuer and keys its `pipelineIdentity` declares (`pipelineJwks`,
 *   unset in production, replaces the keys' address: tests serve their own), for `jive-organization:<organization>`, so a
 *   job of one of the organization's repositories can pass the CI gate (`pipelineJobOf` decides which jobs pass);
 * - Jive's server, by its published keys, for the organization's workers (`jive-organization:<organization>`, keys
 *   `jive.jwks`) and for the access tokens the app reaches the server with (`jive-organization-access:<organization>`,
 *   keys `jive.accessJwks`): each its own audience, so a worker's token never passes as a person's or the reverse;
 * - this server itself, for the compute workers its launcher starts (`jive-organization-worker:<organization>`, issuer its
 *   own `CONVEX_SITE_URL`, keys at `ORGANIZATION_WORKER_JWKS_PATH` there, `organizationIssuer` for tests), present
 *   only where the server knows its own address.
 * A Convex deployment has no other identity provider: with this config, a token of another organization, another
 * issuer or another audience is no identity at all.
 */
export const organizationAuthConfig = (input: {
  readonly organization: string
  /** The connectors the organization installs (`installed.ts`): its git host connectors' pipelines are trusted. */
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly pipelineJwks?: string | undefined
  readonly jive?: { readonly jwks?: string | undefined; readonly accessJwks?: string | undefined }
  /** This server's own address as an issuer, and where its worker keys are; `CONVEX_SITE_URL` and its own route unless set. */
  readonly own?: { readonly issuer: string; readonly jwks: string }
}) => {
  const ownIssuer = input.own?.issuer ?? organizationIssuer()
  const own = input.own ?? (ownIssuer === undefined ? undefined : { issuer: ownIssuer, jwks: `${ownIssuer}${ORGANIZATION_WORKER_JWKS_PATH}` })
  return {
  providers: [
    ...pipelineIdentitiesOf(input.installed).map((identity) => ({
      type: "customJwt" as const,
      issuer: identity.issuer,
      jwks: input.pipelineJwks !== undefined ? input.pipelineJwks : identity.jwksUrl,
      algorithm: "RS256" as const,
      applicationID: organizationAudience(input.organization),
    })),
    {
      type: "customJwt" as const,
      issuer: WORKER_ISSUER,
      jwks: input.jive?.jwks !== undefined ? input.jive.jwks : JIVE_JWKS_URL,
      algorithm: "ES256" as const,
      applicationID: organizationAudience(input.organization),
    },
    {
      type: "customJwt" as const,
      issuer: WORKER_ISSUER,
      jwks: input.jive?.accessJwks !== undefined ? input.jive.accessJwks : JIVE_JWKS_URL,
      algorithm: "ES256" as const,
      applicationID: organizationAccessAudience(input.organization),
    },
    ...(own === undefined
      ? []
      : [{ type: "customJwt" as const, issuer: own.issuer, jwks: own.jwks, algorithm: "ES256" as const, applicationID: organizationWorkerAudience(input.organization) }]),
  ],
  }
}
