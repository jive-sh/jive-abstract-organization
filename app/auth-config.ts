import { Array, Option } from "effect";
import { pipelineIdentitiesOf, type PipelineIdentity } from "./ci-gate/claims";
import type { InstalledConnector } from "./connectors/inventory";
import { organizationAudience } from "./worker-access/claims";
import { ORGANIZATION_WORKER_JWKS_PATH, organizationWorkerAudience, ownIssuerOfServer } from "./worker-access/own-issuer";

/** Where the keys are that each JWT an organization's server trusts is checked with. */
export interface TrustedKeys {
  readonly pipelineJwksOf: (identity: PipelineIdentity) => string;
  /** This server's own address as an issuer, and its compute worker keys. With none, it trusts no token of its own. */
  readonly maybeOwn: Option.Option<{ readonly issuer: string; readonly jwks: string }>;
}

/** The keys as their issuers publish them: each git host connector's pipelines and this server's own compute workers. */
export const publishedKeys = (): TrustedKeys => ({
  pipelineJwksOf: ({ jwksUrl }) => jwksUrl,
  maybeOwn: Option.map(ownIssuerOfServer(), (issuer) => ({ issuer, jwks: `${issuer}${ORGANIZATION_WORKER_JWKS_PATH}` })),
});

interface TrustingOrganization {
  readonly organization: string;
  /** The connectors the organization installs (`installed.ts`): its git host connectors' pipelines are trusted. */
  readonly installed: ReadonlyArray<InstalledConnector>;
}

/**
 * What an organization's `auth.config.ts` exports: the only JWT callers its server trusts via Convex OIDC/customJwt.
 *
 * - Each installed git host connector's pipelines, by the issuer and keys its `pipelineIdentity` declares, for
 *   `jive-organization:<organization>`, so a job of one of the organization's repositories can pass the CI gate.
 * - This server itself, for the compute workers its launcher starts (`jive-organization-worker:<organization>`, issuer
 *   its own `CONVEX_SITE_URL`, keys at `ORGANIZATION_WORKER_JWKS_PATH` there), present only where the server knows its
 *   own address.
 *
 * People and local workers (proxied through `jive-daemon`) authenticate via push-synced per-organization session tokens
 * (`syncedSessions`) rather than Jive-signed 10-minute JWTs.
 */
export const organizationAuthConfig = ({ organization, installed }: TrustingOrganization) =>
  organizationAuthConfigWithKeys({ organization, installed, ...publishedKeys() });

/** `organizationAuthConfig` with other keys than the published ones, as a test that signs its own tokens needs. */
export const organizationAuthConfigWithKeys = (input: TrustingOrganization & TrustedKeys) => ({
  providers: [
    ...pipelineIdentitiesOf(input.installed).map((identity) => ({
      type: "customJwt" as const,
      issuer: identity.issuer,
      jwks: input.pipelineJwksOf(identity),
      algorithm: "RS256" as const,
      applicationID: organizationAudience(input.organization),
    })),
    ...Array.fromOption(input.maybeOwn).map(({ issuer, jwks }) => ({
      type: "customJwt" as const,
      issuer,
      jwks,
      algorithm: "ES256" as const,
      applicationID: organizationWorkerAudience(input.organization),
    })),
  ],
});
