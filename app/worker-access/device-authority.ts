import { httpActionGeneric } from "convex/server";
import { Option, Schema } from "effect";
import { WORKER_ISSUER, WORKER_PURPOSES, type WorkerPurpose } from "./claims";
import { MANAGED_ISSUER_DEFAULTS, managedWorkerIssuer, type ManagedWorkerAuthority, type ManagedWorkerAuthorization } from "./managed-issuer";
import { ownIssuerOfServer } from "./own-issuer";
import { sha256 } from "./sha256";

const ACCESS_TOKEN_MS = 180_000;
const SIGNATURE_WINDOW_MS = 60_000;
const MAX_BEARER = 8192;

/** What a machine signs its request with: the time, and the digest of the access token it sends. */
export interface Proof {
  readonly tokenHash: string;
  readonly signedAt: number;
  readonly signature: string;
}

/** An owner's access token from Jive's server, bound to the machine whose public key it names. */
const DeviceAccess = Schema.Struct({
  issuer: Schema.Literal(WORKER_ISSUER),
  organization: Schema.String,
  subject: Schema.String,
  role: Schema.Literal("owner"),
  device: Schema.String,
  deviceName: Schema.String,
  /** A raw, uncompressed P-256 point, base64url. */
  devicePublicKey: Schema.String.check(Schema.isPattern(/^B[A-Za-z0-9_-]{86}$/)),
  deviceExpiresAt: Schema.Number,
});
const isSignature = (text: string): boolean => /^[A-Za-z0-9_-]{86}$/.test(text);

const decode = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (character) => character.charCodeAt(0));

const isSignedBy = async (devicePublicKey: string, signature: string, message: string): Promise<boolean> => {
  try {
    const key = await crypto.subtle.importKey("raw", decode(devicePublicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, decode(signature), new TextEncoder().encode(message));
  } catch {
    return false;
  }
};

/** Authorizes the machine an access token is bound to, when that machine signed this request itself, within the last minute. */
export const deviceWorkerAuthority = (
  findIdentity: () => Promise<Option.Option<Readonly<Record<string, unknown>>>>,
  now: () => number,
): ManagedWorkerAuthority<Proof> => ({
  async findAuthorization({ organization, purpose, proof }) {
    const maybeAccess = Option.flatMap(await findIdentity(), Schema.decodeUnknownOption(DeviceAccess));
    if (Option.isNone(maybeAccess)) return Option.none();
    const { subject, role, device, deviceName, devicePublicKey, deviceExpiresAt, organization: accessOrganization } = maybeAccess.value;
    const time = now();
    const isCurrent =
      deviceExpiresAt > time &&
      deviceExpiresAt <= time + ACCESS_TOKEN_MS &&
      Number.isSafeInteger(proof.signedAt) &&
      Math.abs(time - proof.signedAt) <= SIGNATURE_WINDOW_MS;
    if (accessOrganization !== organization || !isCurrent || !isSignature(proof.signature)) return Option.none();
    const message = ["jive-organization-worker", organization, purpose, proof.signedAt, proof.tokenHash].join("\n");
    const authorization: ManagedWorkerAuthorization = {
      organization,
      account: subject,
      role,
      device,
      deviceName,
      deviceKeyFingerprint: devicePublicKey,
      expiresAt: deviceExpiresAt,
    };
    return (await isSignedBy(devicePublicKey, proof.signature, message)) ? Option.some(authorization) : Option.none();
  },
});

const TokenRequest = Schema.fromJsonString(Schema.Struct({ purpose: Schema.Literals(WORKER_PURPOSES), signedAt: Schema.Number, signature: Schema.String }));

/** The access token a request carries, or none where it is no JWT or too long to be one of Jive's. */
const findBearer = (request: Request): Option.Option<string> => {
  const maybeHeader = Option.filter(Option.fromNullOr(request.headers.get("authorization")), (header) => /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/i.test(header));
  return Option.filter(
    Option.map(maybeHeader, (header) => header.slice("Bearer ".length)),
    ({ length }) => length <= MAX_BEARER,
  );
};

/** `POST /worker/token`: gives an owner's machine a worker's token of its own, for one purpose. */
export const managedWorkerTokenHttp = (input: { readonly organization: string; readonly workflows: Readonly<Record<WorkerPurpose, ReadonlyArray<string>>> }) =>
  httpActionGeneric(async (ctx, request) => {
    const noStore = { "cache-control": "no-store" };
    const refuse = () => Response.json({ error: "Worker grant is unavailable." }, { status: 403, headers: noStore });
    const maybeTrusted = Option.all({ issuer: Option.filter(ownIssuerOfServer(), (issuer) => issuer !== ""), bearer: findBearer(request) });
    if (Option.isNone(maybeTrusted)) return refuse();
    const maybeAsked = Schema.decodeUnknownOption(TokenRequest)(await request.text());
    if (Option.isNone(maybeAsked)) return refuse();
    const { issuer, bearer } = maybeTrusted.value;
    const { purpose, signedAt, signature } = maybeAsked.value;
    const authority = deviceWorkerAuthority(async () => Option.fromNullOr(await ctx.auth.getUserIdentity()), MANAGED_ISSUER_DEFAULTS.now);
    const issue = managedWorkerIssuer({ ...MANAGED_ISSUER_DEFAULTS, ...input, issuer, authority });
    return issue(purpose, { tokenHash: await sha256(bearer), signedAt, signature }).then((grant) => Response.json(grant, { headers: noStore }), refuse);
  });
