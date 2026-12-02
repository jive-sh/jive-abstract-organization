import { WORKER_ISSUER, workerAudience } from "./claims"

/**
 * The provider an organization's `auth.config.ts` lists: it trusts Jive's issuer, by Jive's key set (`jwks`), for this
 * organization's audience and nothing else. A Convex deployment has no other identity provider; with none, it answers no
 * worker.
 */
export const workerAuthConfig = (input: { readonly organization: string; readonly jwks: string }) => ({
  providers: [
    {
      type: "customJwt" as const,
      issuer: WORKER_ISSUER,
      jwks: input.jwks,
      algorithm: "ES256" as const,
      applicationID: workerAudience(input.organization),
    },
  ],
})
