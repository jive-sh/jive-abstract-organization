import {
  ORGANIZATION_WORKER_JWKS_PATH,
  WORKER_ISSUER,
  organizationAccessAudience,
  organizationAudience,
  organizationWorkerAudience,
  ownIssuerOfServer,
} from "@jive-sh/workflow-platform";
import { convexSiteUrl } from "@jive-sh/server-client";
import { Array, Option } from "effect";
import { pipelineIdentitiesOf, type PipelineIdentity } from "./ci-gate/claims";
import type { InstalledConnector } from "./connectors/inventory";

/**
 * Where Jive's server publishes the keys it signs an organization's worker and access tokens with: the main server's
 * own site, never api.jive.sh's key set, which serves Convex's key. An organization passes another (`jiveJwks`,
 * `jiveAccessJwks`) for tests, or when Jive publishes its access tokens' keys elsewhere.
 */
export const JIVE_JWKS_URL = `${convexSiteUrl}/.well-known/jwks.json`;

/** Where the keys are that each token an organization's server trusts is checked with. */
export interface TrustedKeys {
  readonly pipelineJwksOf: (identity: PipelineIdentity) => string;
  /** Jive's keys for the organization's workers. */
  readonly jiveJwks: string;
  /** Jive's keys for the access tokens of its people. */
  readonly jiveAccessJwks: string;
  /** This server's own address as an issuer, and its worker keys. With none, it trusts no token of its own. */
  readonly maybeOwn: Option.Option<{
    readonly issuer: string;
    readonly jwks: string;
  }>;
}

/** The keys as their issuers publish them: each git host connector's, Jive's, and this server's own. */
export const publishedKeys = (): TrustedKeys => ({
  pipelineJwksOf: ({ jwksUrl }) => jwksUrl,
  jiveJwks: JIVE_JWKS_URL,
  jiveAccessJwks: JIVE_JWKS_URL,
  maybeOwn: Option.map(ownIssuerOfServer(), (issuer) => ({
    issuer,
    jwks: `${issuer}${ORGANIZATION_WORKER_JWKS_PATH}`,
  })),
});

interface TrustingOrganization {
  readonly organization: string;
  /** The connectors the organization installs (`installed.ts`): its git host connectors' pipelines are trusted. */
  readonly installed: ReadonlyArray<InstalledConnector>;
}

/**
 * What an organization's `auth.config.ts` exports: the only callers its server knows. Convex tells the providers apart
 * by issuer and audience, and each answers only for a token made for this organization:
 * - each installed git host connector's pipelines, by the issuer and keys its `pipelineIdentity` declares, for
 *   `jive-organization:<organization>`, so a job of one of the organization's repositories can pass the CI gate
 *   (`pipelineJobOf` decides which jobs pass);
 * - Jive's server, by its published keys, for the organization's workers (`jive-organization:<organization>`) and for the
 *   access tokens the app reaches the server with (`jive-organization-access:<organization>`): each its own audience, so a
 *   worker's token never passes as a person's or the reverse;
 * - this server itself, for the compute workers its launcher starts (`jive-organization-worker:<organization>`, issuer its
 *   own `CONVEX_SITE_URL`, keys at `ORGANIZATION_WORKER_JWKS_PATH` there), present only where the server knows its own
 *   address.
 * A Convex deployment has no other identity provider: with this config, a token of another organization, another
 * issuer or another audience is no identity at all.
 */
export const organizationAuthConfig = ({ organization, installed }: TrustingOrganization) =>
  organizationAuthConfigWithKeys({
    organization,
    installed,
    ...publishedKeys(),
  });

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
    {
      type: "customJwt" as const,
      issuer: WORKER_ISSUER,
      jwks: input.jiveJwks,
      algorithm: "ES256" as const,
      applicationID: organizationAudience(input.organization),
    },
    {
      type: "customJwt" as const,
      issuer: WORKER_ISSUER,
      jwks: input.jiveAccessJwks,
      algorithm: "ES256" as const,
      applicationID: organizationAccessAudience(input.organization),
    },
    ...Array.fromOption(input.maybeOwn).map(({ issuer, jwks }) => ({
      type: "customJwt" as const,
      issuer,
      jwks,
      algorithm: "ES256" as const,
      applicationID: organizationWorkerAudience(input.organization),
    })),
  ],
});
