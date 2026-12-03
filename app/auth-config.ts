import { convexSiteUrl } from "@jive-sh/server-client"
import { GITHUB_ACTIONS_ISSUER, GITHUB_ACTIONS_JWKS_URL } from "./ci-gate/claims"
import { WORKER_ISSUER, organizationAccessAudience, organizationAudience } from "./worker-access/claims"

/**
 * Where Jive's server publishes the keys it signs an organization's worker and access tokens with: the main server's
 * own site, never api.jive.sh's key set, which serves Convex's key. An organization passes another (`jive.jwks`,
 * `jive.accessJwks`) for tests, or when Jive publishes its access tokens' keys elsewhere.
 */
export const JIVE_JWKS_URL = `${convexSiteUrl}/.well-known/jwks.json`

/**
 * What an organization's `auth.config.ts` exports: the only callers its server knows. Convex tells the providers apart
 * by issuer and audience, and each answers only for a token made for this organization:
 * - GitHub Actions, by GitHub's own keys (`githubActionsJwks`, unset in production: tests serve their own), for
 *   `jive-organization:<organization>`, so a job of one of the organization's repositories can pass the CI gate
 *   (`pipelineJobOf` decides which jobs pass);
 * - Jive's server, by its published keys, for the organization's workers (`jive-organization:<organization>`, keys
 *   `jive.jwks`) and for the access tokens the app reaches the server with (`jive-organization-access:<organization>`,
 *   keys `jive.accessJwks`): each its own audience, so a worker's token never passes as a person's or the reverse.
 * A Convex deployment has no other identity provider: with this config, a token of another organization, another
 * issuer or another audience is no identity at all.
 */
export const organizationAuthConfig = (input: {
  readonly organization: string
  readonly githubActionsJwks?: string | undefined
  readonly jive?: { readonly jwks?: string | undefined; readonly accessJwks?: string | undefined }
}) => ({
  providers: [
    {
      type: "customJwt" as const,
      issuer: GITHUB_ACTIONS_ISSUER,
      jwks: input.githubActionsJwks !== undefined ? input.githubActionsJwks : GITHUB_ACTIONS_JWKS_URL,
      algorithm: "RS256" as const,
      applicationID: organizationAudience(input.organization),
    },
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
  ],
})
