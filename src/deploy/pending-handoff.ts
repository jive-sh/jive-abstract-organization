import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Array, Context, Effect, Option, pipe, Record, Redacted, Schema } from "effect";
import type { IGitHubActionsIdTokens } from "./github-actions-id-token";
import { JIVE_API_AUDIENCE } from "./organization-directory";

/** Action on `@jive-sh/server` that claims a newly created organization's pending connector handoff. */
export const CLAIM_GIT_HOST_HANDOFF_ACTION = "organizationHandoffs:claim";

/** A pending connector handoff claimed from `@jive-sh/server`, with credential material kept redacted. */
export interface ClaimedConnectorHandoff {
  readonly system: string;
  readonly account: { readonly id: string; readonly name: string };
  readonly maybeBlob: Option.Option<Redacted.Redacted<string>>;
  readonly maybeSealed: Option.Option<{
    readonly sealed: Redacted.Redacted<string>;
    readonly keyVersion: number;
    readonly fromSystem: string;
  }>;
  readonly maybeExpiresAt: Option.Option<number>;
  readonly refreshable: boolean;
  readonly reach: ReadonlyArray<string>;
  readonly maybeOwner: Option.Option<string>;
  readonly resources: ReadonlyArray<{
    readonly provider: string;
    readonly resourceType: string;
  }>;
}

/** Claims an organization's pending `git-host` connector handoff from `@jive-sh/server`. Always fails soft (`never`). */
export interface IPendingConnectorHandoff {
  claimGitHostHandoff(input: {
    readonly organization: string;
    readonly systems: ReadonlyArray<string>;
  }): Effect.fn.Return<Option.Option<ClaimedConnectorHandoff>, never>;
}

export class PendingConnectorHandoff extends Context.Service<PendingConnectorHandoff, IPendingConnectorHandoff>()("PendingConnectorHandoff") {}

export const NO_PENDING_HANDOFF: IPendingConnectorHandoff = {
  *claimGitHostHandoff() {
    return Option.none();
  },
};

const PipelineSignInAnswer = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("signedIn"),
    sessionToken: Schema.NonEmptyString,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
]);

const RequestedResourceSchema = Schema.Struct({
  provider: Schema.NonEmptyString,
  resourceType: Schema.NonEmptyString,
});
const RawHandoffPayload = Schema.Struct({
  system: Schema.NonEmptyString,
  account: Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.NonEmptyString,
  }),
  blob: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  sealed: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  keyVersion: Schema.OptionFromOptionalKey(Schema.Number),
  fromSystem: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  expiresAt: Schema.OptionFromOptionalNullOr(Schema.Number),
  refreshable: Schema.OptionFromOptionalKey(Schema.Boolean),
  reach: Schema.OptionFromOptionalKey(Schema.Array(Schema.NonEmptyString)),
  owner: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  resources: Schema.OptionFromOptionalKey(Schema.Array(RequestedResourceSchema)),
});

const ClaimAnswer = Schema.OptionFromNullOr(
  Schema.Union([
    Schema.Struct({ status: Schema.Literal("none") }),
    Schema.Struct({ status: Schema.Literal("refused") }),
    Schema.Struct({
      status: Schema.Literal("claimed"),
      handoff: RawHandoffPayload,
    }),
    RawHandoffPayload,
  ]),
);

const toClaimedHandoff = (raw: typeof RawHandoffPayload.Type): Option.Option<ClaimedConnectorHandoff> => {
  const maybeBlob = Option.map(raw.blob, Redacted.make);
  const maybeSealed = Option.map(Option.all({ sealed: raw.sealed, keyVersion: raw.keyVersion }), ({ sealed, keyVersion }) => ({
    sealed: Redacted.make(sealed),
    keyVersion,
    fromSystem: Option.getOrElse(raw.fromSystem, () => raw.system),
  }));
  if (Option.isNone(maybeBlob) && Option.isNone(maybeSealed)) return Option.none();
  return Option.some({
    system: raw.system,
    account: raw.account,
    maybeBlob,
    maybeSealed,
    maybeExpiresAt: raw.expiresAt,
    refreshable: Option.getOrElse(raw.refreshable, () => false),
    reach: Option.getOrElse(raw.reach, () => []),
    maybeOwner: raw.owner,
    resources: Option.getOrElse(raw.resources, () => []),
  });
};

const noRedirectClient = (serverUrl: string): ConvexHttpClient =>
  new ConvexHttpClient(serverUrl, {
    logger: false,
    fetch: Object.assign(
      (...[url, ...options]: Parameters<typeof fetch>) =>
        fetch(url, {
          ...pipe(
            Array.getSomes(options.map(Option.fromUndefinedOr)),
            Array.head,
            Option.getOrElse(() => ({})),
          ),
          redirect: "error",
        }),
      { preconnect: fetch.preconnect },
    ),
  });

/**
 * Claims a pending `git-host` connector handoff from `@jive-sh/server` using the deploy job's pipeline OIDC session
 * token (`pipelineSessions:signIn` -> `organizationHandoffs:claim`). Fails soft whenever `@jive-sh/server` does not
 * expose the claim endpoint, returns none, or rejects the request, so existing organizations are unaffected.
 */
export class JiveServerPendingConnectorHandoff implements IPendingConnectorHandoff {
  constructor(
    private readonly input: {
      readonly serverUrl: string;
      readonly idTokens: IGitHubActionsIdTokens;
    },
  ) {}

  *claimGitHostHandoff(asked: { readonly organization: string; readonly systems: ReadonlyArray<string> }) {
    const maybeIdToken = yield* pipe(
      Effect.gen(() => this.input.idTokens.idToken(JIVE_API_AUDIENCE)),
      Effect.option,
    );
    if (Option.isNone(maybeIdToken)) return Option.none();

    const maybeSession = yield* pipe(
      Effect.tryPromise({
        try: async () => {
          const client = noRedirectClient(this.input.serverUrl);
          client.setAuth(Redacted.value(maybeIdToken.value));
          return await client.action(makeFunctionReference<"action", Record<string, never>, unknown>("pipelineSessions:signIn"), {});
        },
        catch: () => "sign-in failed",
      }),
      Effect.flatMap((answer) =>
        pipe(
          Schema.decodeUnknownEffect(PipelineSignInAnswer)(answer),
          Effect.mapError(() => "unreadable sign-in reply"),
        ),
      ),
      Effect.map((decoded) => (decoded.status === "signedIn" ? Option.some(Redacted.make(decoded.sessionToken)) : Option.none())),
      Effect.catch(() => Effect.succeed(Option.none())),
    );
    if (Option.isNone(maybeSession)) return Option.none();

    const maybeClaimed = yield* pipe(
      Effect.tryPromise({
        try: async () => {
          const client = noRedirectClient(this.input.serverUrl);
          return await client.action(
            makeFunctionReference<
              "action",
              {
                sessionToken: string;
                organization: string;
                provider: string;
                systems: Array<string>;
              },
              unknown
            >(CLAIM_GIT_HOST_HANDOFF_ACTION),
            {
              sessionToken: Redacted.value(maybeSession.value),
              organization: asked.organization,
              provider: "git-host",
              systems: [...asked.systems],
            },
          );
        },
        catch: () => "claim unavailable",
      }),
      Effect.flatMap((answer) =>
        pipe(
          Schema.decodeUnknownEffect(ClaimAnswer)(answer),
          Effect.mapError(() => "unreadable claim reply"),
        ),
      ),
      Effect.map((maybeDecoded) =>
        Option.flatMap(maybeDecoded, (decoded) => {
          if ("status" in decoded) return decoded.status === "claimed" ? toClaimedHandoff(decoded.handoff) : Option.none<ClaimedConnectorHandoff>();
          return toClaimedHandoff(decoded);
        }),
      ),
      Effect.catch(() => Effect.succeed(Option.none<ClaimedConnectorHandoff>())),
    );
    return maybeClaimed;
  }
}

const TargetAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal("alreadyConnected") }),
  Schema.Struct({ status: Schema.Literal("noGitHostConnector") }),
  Schema.Struct({
    status: Schema.Literal("ready"),
    connectors: Schema.Array(
      Schema.Struct({
        mount: Schema.NonEmptyString,
        system: Schema.NonEmptyString,
      }),
    ),
  }),
]);

const ImportAnswer = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("imported"),
    connectionId: Schema.NonEmptyString,
  }),
  Schema.Struct({ status: Schema.Literal("alreadyConnected") }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
]);

const encodeExpiry = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));

/**
 * Checks whether the organization's `git-host` connector has no connection yet; if so, claims any pending handoff from
 * `@jive-sh/server` and imports it into the installed connector over the authenticated admin HTTP channel. Fails soft
 * so existing organizations or missing/expired handoffs never disrupt deployment.
 */
export const importPendingGitHostHandoff = function* (input: {
  readonly organization: string;
  readonly access: {
    call(call: { readonly name: string; readonly args: Readonly<Record<string, unknown>> }): Effect.fn.Return<unknown, unknown>;
  };
  readonly handoff: IPendingConnectorHandoff;
}): Effect.fn.Return<Option.Option<string>, never> {
  const maybeTarget = yield* pipe(
    Effect.gen(() =>
      input.access.call({
        name: "connectors:pendingGitHostHandoffTarget",
        args: {},
      }),
    ),
    Effect.flatMap((answer) => Schema.decodeUnknownEffect(TargetAnswer)(answer)),
    Effect.option,
  );
  if (Option.isNone(maybeTarget) || maybeTarget.value.status !== "ready" || maybeTarget.value.connectors.length === 0) {
    return Option.none();
  }
  const { connectors } = maybeTarget.value;
  const maybeClaimed = yield* Effect.gen(() =>
    input.handoff.claimGitHostHandoff({
      organization: input.organization,
      systems: connectors.map(({ system }) => system),
    }),
  );
  if (Option.isNone(maybeClaimed)) return Option.none();
  const claimed = maybeClaimed.value;
  const maybeMatch = Array.findFirst(connectors, ({ system }) => system === claimed.system);
  if (Option.isNone(maybeMatch)) {
    yield* Effect.logWarning(`Skipped pending git-host handoff for system "${claimed.system}": no unconnected installed connector matches that system.`);
    return Option.none();
  }
  const { mount } = maybeMatch.value;
  const maybeImported = yield* pipe(
    Effect.gen(() =>
      input.access.call({
        name: "connectors:importPendingHandoff",
        args: {
          mount,
          system: claimed.system,
          account: claimed.account,
          ...Record.getSomes({
            blob: Option.map(claimed.maybeBlob, Redacted.value),
            sealed: Option.map(claimed.maybeSealed, ({ sealed }) => Redacted.value(sealed)),
            fromSystem: Option.map(claimed.maybeSealed, ({ fromSystem }) => fromSystem),
            owner: claimed.maybeOwner,
          }),
          ...Record.getSomes({
            keyVersion: Option.map(claimed.maybeSealed, ({ keyVersion }) => keyVersion),
          }),
          ...encodeExpiry({ expiresAt: claimed.maybeExpiresAt }),
          refreshable: claimed.refreshable,
          ...(claimed.reach.length > 0 ? { reach: [...claimed.reach] } : {}),
          ...(claimed.resources.length > 0 ? { resources: [...claimed.resources] } : {}),
        },
      }),
    ),
    Effect.flatMap((answer) => Schema.decodeUnknownEffect(ImportAnswer)(answer)),
    Effect.option,
  );
  if (Option.isNone(maybeImported)) {
    yield* Effect.logWarning(`Pending git-host handoff import into ${mount} did not complete; continuing deploy.`);
    return Option.none();
  }
  if (maybeImported.value.status === "imported") {
    yield* Effect.logInfo(`Imported pending git-host connector handoff into ${mount} (${maybeImported.value.connectionId}).`);
    return Option.some(maybeImported.value.connectionId);
  }
  if (maybeImported.value.status === "refused") {
    yield* Effect.logWarning(`Pending git-host handoff import into ${mount} was refused; continuing deploy.`);
  }
  return Option.none();
};
