import { Schema } from "effect";

/**
 * The key an organization's server signs its compute workers' tokens with (`app/worker-access/organization-tokens.ts`):
 * the server's environment variable that holds it, and how the deploy makes one. Here, beside the deploy code, since
 * both the deploy and the app use it.
 */
export const WORKER_SIGNING_KEY_VARIABLE = "WORKER_SIGNING_KEY";

const PrivateKey = Schema.Struct({ kty: Schema.String, crv: Schema.String, x: Schema.String, y: Schema.String, d: Schema.String });

/** A new ES256 private JWK for `WORKER_SIGNING_KEY`, as one line of JSON. */
export const newWorkerSigningKey = async (): Promise<string> => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return JSON.stringify(Schema.decodeUnknownSync(PrivateKey)(jwk));
};
