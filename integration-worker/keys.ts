import { fileURLToPath } from "node:url"

/** Makes the issuer's key pair for this run and writes its public half where the app's auth config reads it. */
const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair
const other = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair
const jwks = { keys: [{ ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "test-1", alg: "ES256", use: "sig" }] }
await Bun.write(fileURLToPath(new URL("./convex/keys.ts", import.meta.url)), `export const jwks = "data:text/plain;charset=utf-8;base64,${Buffer.from(JSON.stringify(jwks)).toString("base64")}";\n`)
await Bun.write(fileURLToPath(new URL("./.keys.json", import.meta.url)), JSON.stringify({ own: await crypto.subtle.exportKey("jwk", pair.privateKey), other: await crypto.subtle.exportKey("jwk", other.privateKey) }))
