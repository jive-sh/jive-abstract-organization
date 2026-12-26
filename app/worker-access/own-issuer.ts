import { Option } from "effect";

/**
 * The organization's own server as an issuer of its workers' tokens (`organization-tokens.ts`). Apart from the signing,
 * since the auth config reads this, and Convex evaluates that within one second when the app is pushed.
 */

/** Where the server publishes the public key of its worker tokens. */
export const ORGANIZATION_WORKER_JWKS_PATH = "/.well-known/organization-worker-jwks.json";

export const organizationWorkerAudience = (organization: string): string => `jive-organization-worker:${organization}`;

/** The server's own issuer, `CONVEX_SITE_URL`, which Convex sets on every deployment; none outside one. */
export const ownIssuerOfServer = (): Option.Option<string> => Option.fromUndefinedOr(process.env["CONVEX_SITE_URL"]);
