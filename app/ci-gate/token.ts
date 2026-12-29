import { organizationAudience } from "../../src/shared/organization-ci";
import type { UserIdentity } from "convex/server";
import { Array, Option, Schema } from "effect";
import type { PipelineIdentity } from "./claims";

const BEARER = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/i;
const MAX_TOKEN_CHARACTERS = 16_384;
const KEYS_TIMEOUT_MS = 5_000;

const Header = Schema.Struct({ alg: Schema.Literal("RS256"), kid: Schema.String.check(Schema.isPattern(/^[\w-]+$/)), crit: Schema.optionalKey(Schema.Never) });
const Claims = Schema.StructWithRest(
  Schema.Struct({
    iss: Schema.String,
    aud: Schema.String,
    sub: Schema.NonEmptyString,
    exp: Schema.Finite,
    iat: Schema.Finite,
    nbf: Schema.optionalKey(Schema.Finite),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const Published = Schema.Struct({ keys: Schema.Array(Schema.Unknown) });
/** A key that may sign a job's token, of all an issuer publishes. */
const isSigningKey = Schema.is(
  Schema.Struct({
    kid: Schema.String,
    kty: Schema.Literal("RSA"),
    alg: Schema.optionalKey(Schema.Literal("RS256")),
    use: Schema.optionalKey(Schema.Literal("sig")),
  }),
);

const bytesOf = (part: string) => Uint8Array.from(atob(part.replaceAll("-", "+").replaceAll("_", "/")), (byte) => byte.charCodeAt(0));
const jsonOf = (part: string): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytesOf(part)));

export interface TokenExpectation {
  readonly organization: string;
  /** The git hosts whose jobs may call: the only issuers a token may have. */
  readonly pipelineIdentities: ReadonlyArray<PipelineIdentity>;
  /** Where a test keeps the keys of its own jobs. With none, each git host's published keys are read. */
  readonly maybePipelineJwks: Option.Option<string>;
}

/**
 * Who signed a call, or none where its token isn't a valid one for this organization. The token itself is checked,
 * since the identity Convex gives a function leaves out when a token was issued.
 */
const findSigner = async (
  authorization: string,
  { organization, pipelineIdentities, maybePipelineJwks }: TokenExpectation,
): Promise<Option.Option<UserIdentity>> => {
  const maybeParts = Option.fromNullOr(BEARER.exec(authorization));
  if (Option.isNone(maybeParts)) return Option.none();
  const [, encodedHeader = "", encodedClaims = "", signature = ""] = maybeParts.value;
  const signed = `${encodedHeader}.${encodedClaims}`;
  if (`${signed}.${signature}`.length > MAX_TOKEN_CHARACTERS) return Option.none();

  const seconds = Date.now() / 1000;
  const maybeToken = Option.all({
    header: Schema.decodeUnknownOption(Header)(jsonOf(encodedHeader)),
    claims: Option.filter(
      Schema.decodeUnknownOption(Claims)(jsonOf(encodedClaims)),
      (named) =>
        named.aud === organizationAudience(organization) &&
        named.exp > seconds &&
        named.iat <= seconds &&
        Option.getOrElse(
          Option.map(Option.fromUndefinedOr(named.nbf), (from) => from <= seconds),
          () => true,
        ),
    ),
  });
  if (Option.isNone(maybeToken)) return Option.none();
  const {
    header: { kid },
    claims,
  } = maybeToken.value;
  const maybeIdentity = Array.findFirst(pipelineIdentities, ({ issuer }) => issuer === claims.iss);
  if (Option.isNone(maybeIdentity)) return Option.none();
  const { issuer, jwksUrl } = maybeIdentity.value;

  const response = await fetch(
    Option.getOrElse(maybePipelineJwks, () => jwksUrl),
    { redirect: "error", signal: AbortSignal.timeout(KEYS_TIMEOUT_MS) },
  );
  if (!response.ok) return Option.none();
  const matching = Schema.decodeUnknownSync(Published)(await response.json())
    .keys.filter(isSigningKey)
    .filter((key) => key.kid === kid);
  const maybeKey = Option.filter(Array.head(matching), () => matching.length === 1);
  if (Option.isNone(maybeKey)) return Option.none();
  const key = await crypto.subtle.importKey("jwk", maybeKey.value, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const isValid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, bytesOf(signature), new TextEncoder().encode(signed));
  if (!isValid || claims.exp <= Date.now() / 1000) return Option.none();
  return Option.some({ ...claims, issuer, subject: claims.sub, tokenIdentifier: `${issuer}|${claims.sub}` });
};

/** `findSigner` for a call with or without a token. A token that can't be read, or whose keys can't be, signs nothing. */
export const findVerifiedIdentity = async (maybeAuthorization: Option.Option<string>, expected: TokenExpectation): Promise<Option.Option<UserIdentity>> => {
  if (Option.isNone(maybeAuthorization)) return Option.none();
  try {
    return await findSigner(maybeAuthorization.value, expected);
  } catch {
    return Option.none();
  }
};
