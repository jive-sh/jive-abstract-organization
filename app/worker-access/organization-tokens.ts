import { httpActionGeneric } from "convex/server";
import { Option, Schema } from "effect";
import { WORKER_SIGNING_KEY_VARIABLE } from "../../src/shared/worker-signing-key";
import type { WorkerPurpose } from "./claims";
import { organizationWorkerAudience } from "./own-issuer";

/**
 * TOKENS THE ORGANIZATION'S OWN SERVER SIGNS, for the compute workers the workflow platform starts. A
 * machine the organization starts is no signed-in machine of a person, so Jive's server has nothing to sign for it: the
 * organization's server signs a token naming that one worker and the one workflow it serves, lasting until the worker's
 * deadline, and refuses it once the worker is gone (`workerOf`'s caller checks the launcher's record).
 *
 * - Issuer: the server's own HTTP address, `CONVEX_SITE_URL` (`https://<deployment>.convex.site`).
 * - Audience: `jive-organization-worker:<organization>`, apart from every audience Jive's server signs for.
 * - Key: ES256, the private JWK in the server's `WORKER_SIGNING_KEY`, which the deploy makes once, piped in and never
 *   printed; its public half is served at `ORGANIZATION_WORKER_JWKS_PATH`, which `organizationAuthConfig` trusts.
 */

export { newWorkerSigningKey, WORKER_SIGNING_KEY_VARIABLE } from "../../src/shared/worker-signing-key";
export { ORGANIZATION_WORKER_JWKS_PATH, organizationWorkerAudience, ownIssuerOfServer } from "./own-issuer";

/** The device a launcher-started worker's token names: `compute:<the compute connector's worker id>`. */
export const computeDevice = (worker: string): string => `compute:${worker}`;

/** What the server signs its workers' tokens with, `WORKER_SIGNING_KEY`; none until a deploy has made it. */
export const findSigningKey = (): Option.Option<string> => Option.fromUndefinedOr(process.env[WORKER_SIGNING_KEY_VARIABLE]);

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const base64urlJson = (value: unknown): string => base64url(new TextEncoder().encode(JSON.stringify(value)));

/** An ES256 private JWK, as the deploy writes it. */
const SigningJwk = Schema.Struct({ kty: Schema.Literal("EC"), crv: Schema.Literal("P-256"), x: Schema.String, y: Schema.String, d: Schema.String });

/** The key id: the public key's coordinates, shortened, so a new key gets a new id. */
const keyIdOf = ({ x }: typeof SigningJwk.Type): string => `worker-${x.slice(0, 16)}`;

/** The key in `WORKER_SIGNING_KEY`, or none when the server has none or it isn't an ES256 private JWK. */
const findSigningJwk = Option.flatMap(Schema.decodeUnknownOption(Schema.fromJsonString(SigningJwk)));

/** The public half of the signing key, as a JWKS, or an empty set when the server has no key. */
export const workerJwksOf = (maybeSigningKey: Option.Option<string>): { readonly keys: ReadonlyArray<Readonly<Record<string, string>>> } => ({
  keys: Option.toArray(findSigningJwk(maybeSigningKey)).map((jwk) => ({
    kty: jwk.kty,
    crv: jwk.crv,
    x: jwk.x,
    y: jwk.y,
    kid: keyIdOf(jwk),
    alg: "ES256",
    use: "sig",
  })),
});

/** What a launcher-started worker's token says. */
export interface WorkerTokenClaims {
  readonly organization: string;
  /** The compute connector's worker id, `<pool>/<name>`. */
  readonly worker: string;
  /** The one workflow it serves. */
  readonly workflow: string;
  /** Milliseconds since the epoch: the worker's deadline, past which the token is no good. */
  readonly expiresAt: number;
  readonly now: number;
}

/**
 * Signs a worker's token with the server's key (`findSigningKey`) as `issuer`. It names the worker as its device, purpose
 * `work`, and only its workflow, and expires at the worker's deadline. Throws when the key is missing or malformed: a
 * worker started without a token could do nothing, so none is started.
 */
export const signWorkerToken = (input: WorkerTokenClaims & { readonly issuer: string; readonly maybeSigningKey: Option.Option<string> }): Promise<string> => {
  const device = computeDevice(input.worker);
  return signOrganizationWorkerJwt(input.maybeSigningKey, {
    iss: input.issuer,
    aud: organizationWorkerAudience(input.organization),
    sub: device,
    iat: Math.floor(input.now / 1000),
    exp: Math.floor(input.expiresAt / 1000),
    organization: input.organization,
    purpose: "work",
    device,
    deviceName: `compute worker ${input.worker}`,
    workflows: [input.workflow],
  });
};

interface OrganizationWorkerClaims {
  readonly iss: string;
  readonly aud: string;
  readonly sub: string;
  readonly iat: number;
  readonly exp: number;
  readonly organization: string;
  readonly purpose: WorkerPurpose;
  readonly device: string;
  readonly deviceName: string;
  readonly workflows: ReadonlyArray<string>;
}

/** Shares the deployment key and JWKS between token issuers. Callers own the authorization policy. */
export const signOrganizationWorkerJwt = async (
  maybeSigningKey: Option.Option<string>,
  claims: OrganizationWorkerClaims | (OrganizationWorkerClaims & { readonly workerKind: "managed" }),
): Promise<string> => {
  const jwk = Option.getOrThrowWith(findSigningJwk(maybeSigningKey), () => new Error(`the server has no ${WORKER_SIGNING_KEY_VARIABLE}; its deploy makes one`));
  const key = await crypto.subtle.importKey("jwk", { ...jwk, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = base64urlJson({ alg: "ES256", typ: "JWT", kid: keyIdOf(jwk) });
  const payload = base64urlJson(claims);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${base64url(new Uint8Array(signature))}`;
};

/** `GET ORGANIZATION_WORKER_JWKS_PATH`, which the app's `http.ts` routes here: the public key Convex checks worker tokens with. */
export const organizationWorkerJwks = httpActionGeneric(() =>
  Promise.resolve(
    new Response(JSON.stringify(workerJwksOf(findSigningKey())), {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
    }),
  ),
);
