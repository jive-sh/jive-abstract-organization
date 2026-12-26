/** The key pairs of one run: the issuer's, whose public half the app's auth config reads, and another nobody trusts. */
const EC = { name: "ECDSA", namedCurve: "P-256" };
export const KID = "test-1";

export const makeKeys = async () => {
  const [own, other] = await Promise.all([crypto.subtle.generateKey(EC, true, ["sign", "verify"]), crypto.subtle.generateKey(EC, true, ["sign", "verify"])]);
  const jwks = { keys: [{ ...(await crypto.subtle.exportKey("jwk", own.publicKey)), kid: KID, alg: "ES256", use: "sig" }] };
  const module = `export const jwks = "data:text/plain;charset=utf-8;base64,${Buffer.from(JSON.stringify(jwks)).toString("base64")}";\n`;
  return { own: own.privateKey, other: other.privateKey, module };
};

const encoded = (value: string | Uint8Array): string => Buffer.from(value).toString("base64url");
export const signedWith = async (key: CryptoKey, claims: object): Promise<string> => {
  const body = `${encoded(JSON.stringify({ alg: "ES256", typ: "JWT", kid: KID }))}.${encoded(JSON.stringify(claims))}`;
  return `${body}.${encoded(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(body))))}`;
};
