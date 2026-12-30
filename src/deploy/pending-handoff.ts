import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Array, Context, Effect, Option, pipe, Record, Redacted, Schema } from "effect";
import { CONVEX_SELF_MOUNT, DEPLOYMENT_KEY_METHOD } from "../shared/convex-self";
import type { IGitHubActionsIdTokens } from "./github-actions-id-token";
import { JIVE_API_AUDIENCE } from "./organization-directory";

/** Action on `@jive-sh/server` that claims a newly created organization's pending `git-host` connector handoff. */
export const CLAIM_GIT_HOST_HANDOFF_ACTION = "organizationHandoff:claimPendingConnection";

/** Action on `@jive-sh/server` that claims a newly created organization's session-sync secret and creator account for first deploy. */
export const CLAIM_SESSION_SYNC_SETUP_ACTION = "organizationHandoff:claimSessionSyncSetup";

export const CLAIM_CONVEX_SELF_CONNECTION_ACTION = "organizationHandoff:claimConvexSelfConnection";
export { CONVEX_SELF_MOUNT, DEPLOYMENT_KEY_METHOD };

/** Action on `@jive-sh/server` that flips `awaitingFirstDeploy` to `false` once the organization's deploy completes. */
export const MARK_DEPLOYED_ACTION = "organizationHandoff:markDeployed";

/** Session-sync setup claimed from `@jive-sh/server` on first deploy, with the shared secret kept redacted. */
export interface ClaimedSessionSyncSetup {
  readonly sessionSyncSecret: Redacted.Redacted<string>;
  readonly maybeCreatorAccountId: Option.Option<string>;
}

/** A pending connector handoff claimed from `@jive-sh/server`, with credential material kept redacted. */
export interface ClaimedConnectorHandoff {
  readonly maybeMount: Option.Option<string>;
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

/**
 * Claims an organization's pending `git-host` handoff, Convex self-connection and first-deploy session-sync setup from
 * `@jive-sh/server`, and marks first deploy complete. Every operation always fails soft (`never`) so existing
 * organizations and older servers are unaffected.
 */
export interface IPendingConnectorHandoff {
  claimGitHostHandoff(input: { readonly organization: string }): Effect.fn.Return<Option.Option<ClaimedConnectorHandoff>, never>;
  claimSessionSyncSetup(input: { readonly organization: string }): Effect.fn.Return<Option.Option<ClaimedSessionSyncSetup>, never>;
  claimConvexSelfConnection(input: { readonly organization: string }): Effect.fn.Return<Option.Option<ClaimedConvexSelfConnection>, never>;
  markOrganizationDeployed(input: { readonly organization: string }): Effect.fn.Return<void, never>;
}

export class PendingConnectorHandoff extends Context.Service<PendingConnectorHandoff, IPendingConnectorHandoff>()("PendingConnectorHandoff") {}

export const NO_PENDING_HANDOFF: IPendingConnectorHandoff = {
  *claimGitHostHandoff() {
    return Option.none();
  },
  *claimSessionSyncSetup() {
    return Option.none();
  },
  *claimConvexSelfConnection() {
    return Option.none();
  },
  *markOrganizationDeployed() {
    return;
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

const ClaimedConvexSelfConnection = Schema.Struct({
  status: Schema.Literal("claimed"),
  mount: Schema.Literal(CONVEX_SELF_MOUNT),
  method: Schema.Literal(DEPLOYMENT_KEY_METHOD),
  reach: Schema.Array(Schema.NonEmptyString),
  requested: Schema.Array(RequestedResourceSchema),
  blob: Schema.RedactedFromValue(Schema.NonEmptyString),
});
export type ClaimedConvexSelfConnection = typeof ClaimedConvexSelfConnection.Type;
const ConvexSelfConnectionAnswer = Schema.Union([
  ClaimedConvexSelfConnection,
  Schema.Struct({ status: Schema.Literals(["unavailable", "refused"]), reason: Schema.String }),
]);

const HandoffConnectionPayload = Schema.Struct({
  organization: Schema.NonEmptyString,
  system: Schema.NonEmptyString,
  mount: Schema.NonEmptyString,
  packageName: Schema.NonEmptyString,
  credential: Schema.NonEmptyString,
  expiresAt: Schema.OptionFromNullOr(Schema.Number),
  refreshable: Schema.Boolean,
  account: Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.NonEmptyString,
  }),
  reach: Schema.Array(Schema.NonEmptyString),
  resources: Schema.Array(RequestedResourceSchema),
});

const ClaimAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
  Schema.Struct({
    status: Schema.Literal("claimed"),
    connection: HandoffConnectionPayload,
  }),
]);

const SessionSyncSetupAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
  Schema.Struct({
    status: Schema.Literal("claimed"),
    sessionSyncSecret: Schema.NonEmptyString,
    creatorAccountId: Schema.OptionFromOptionalNullOr(Schema.NonEmptyString),
  }),
  Schema.Struct({
    status: Schema.Literal("claimed"),
    syncSecret: Schema.NonEmptyString,
    creatorAccountId: Schema.OptionFromOptionalNullOr(Schema.NonEmptyString),
  }),
]);

const MarkDeployedAnswer = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("recorded"),
    organization: Schema.NonEmptyString,
    awaitingFirstDeploy: Schema.Literal(false),
    firstDeployedAt: Schema.Number,
  }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
]);

const toClaimedHandoff = (connection: typeof HandoffConnectionPayload.Type): ClaimedConnectorHandoff => ({
  maybeMount: Option.some(connection.mount),
  system: connection.system,
  account: connection.account,
  maybeBlob: Option.some(Redacted.make(connection.credential)),
  maybeSealed: Option.none(),
  maybeExpiresAt: connection.expiresAt,
  refreshable: connection.refreshable,
  reach: connection.reach,
  maybeOwner: Option.none(),
  resources: connection.resources,
});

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

const SESSION_REUSE_BUFFER_MS = 5_000;

/**
 * Reuses the deploy job's pipeline session across handoff claims and deploy completion. An older server without a
 * claim endpoint or a job without OIDC can still deploy.
 */
export class JiveServerPendingConnectorHandoff implements IPendingConnectorHandoff {
  private maybeCachedSession: Option.Option<{
    readonly token: Redacted.Redacted<string>;
    readonly expiresAt: number;
  }> = Option.none();

  constructor(
    private readonly input: {
      readonly serverUrl: string;
      readonly idTokens: IGitHubActionsIdTokens;
    },
  ) {}

  private *pipelineSessionToken(): Effect.fn.Return<Option.Option<Redacted.Redacted<string>>, never> {
    if (Option.isSome(this.maybeCachedSession) && Date.now() + SESSION_REUSE_BUFFER_MS < this.maybeCachedSession.value.expiresAt) {
      return Option.some(this.maybeCachedSession.value.token);
    }
    const maybeIdToken = yield* pipe(
      Effect.gen(() => this.input.idTokens.idToken(JIVE_API_AUDIENCE)),
      Effect.option,
    );
    if (Option.isNone(maybeIdToken)) return Option.none();

    const maybeSignedIn = yield* pipe(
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
      Effect.map((decoded) =>
        decoded.status === "signedIn"
          ? Option.some({
              token: Redacted.make(decoded.sessionToken),
              expiresAt: decoded.expiresAt,
            })
          : Option.none(),
      ),
      Effect.catch(() => Effect.succeed(Option.none())),
    );
    this.maybeCachedSession = maybeSignedIn;
    return Option.map(maybeSignedIn, ({ token }) => token);
  }

  *claimGitHostHandoff(asked: { readonly organization: string }) {
    const maybeSession = yield* Effect.gen(() => this.pipelineSessionToken());
    if (Option.isNone(maybeSession)) return Option.none();

    return yield* pipe(
      Effect.tryPromise({
        try: async () => {
          const client = noRedirectClient(this.input.serverUrl);
          return await client.action(makeFunctionReference<"action", { sessionToken: string; organization: string }, unknown>(CLAIM_GIT_HOST_HANDOFF_ACTION), {
            sessionToken: Redacted.value(maybeSession.value),
            organization: asked.organization,
          });
        },
        catch: () => "claim unavailable",
      }),
      Effect.flatMap((answer) =>
        pipe(
          Schema.decodeUnknownEffect(ClaimAnswer)(answer),
          Effect.mapError(() => "unreadable claim reply"),
        ),
      ),
      Effect.map((decoded) => (decoded.status === "claimed" ? Option.some(toClaimedHandoff(decoded.connection)) : Option.none<ClaimedConnectorHandoff>())),
      Effect.catch(() => Effect.succeed(Option.none<ClaimedConnectorHandoff>())),
    );
  }

  *claimSessionSyncSetup(asked: { readonly organization: string }) {
    const maybeSession = yield* Effect.gen(() => this.pipelineSessionToken());
    if (Option.isNone(maybeSession)) return Option.none();

    return yield* pipe(
      Effect.tryPromise({
        try: async () => {
          const client = noRedirectClient(this.input.serverUrl);
          return await client.action(
            makeFunctionReference<"action", { sessionToken: string; organization: string }, unknown>(CLAIM_SESSION_SYNC_SETUP_ACTION),
            {
              sessionToken: Redacted.value(maybeSession.value),
              organization: asked.organization,
            },
          );
        },
        catch: () => "session-sync setup claim unavailable",
      }),
      Effect.flatMap((answer) =>
        pipe(
          Schema.decodeUnknownEffect(SessionSyncSetupAnswer)(answer),
          Effect.mapError(() => "unreadable session-sync setup reply"),
        ),
      ),
      Effect.map((decoded): Option.Option<ClaimedSessionSyncSetup> => {
        if (decoded.status !== "claimed") return Option.none();
        const secret = "sessionSyncSecret" in decoded ? decoded.sessionSyncSecret : decoded.syncSecret;
        return Option.some({
          sessionSyncSecret: Redacted.make(secret),
          maybeCreatorAccountId: Option.filter(decoded.creatorAccountId, (id) => id.trim().length > 0),
        });
      }),
      Effect.catch(() => Effect.succeed(Option.none<ClaimedSessionSyncSetup>())),
    );
  }

  *claimConvexSelfConnection({ organization }: { readonly organization: string }): Effect.fn.Return<Option.Option<ClaimedConvexSelfConnection>> {
    const maybeSession = yield* this.pipelineSessionToken();
    if (Option.isNone(maybeSession)) return Option.none();

    const maybeAnswer = yield* pipe(
      Effect.tryPromise({
        try: () =>
          noRedirectClient(this.input.serverUrl).action(
            makeFunctionReference<"action", { sessionToken: string; organizationName: string }, unknown>(CLAIM_CONVEX_SELF_CONNECTION_ACTION),
            { sessionToken: Redacted.value(maybeSession.value), organizationName: organization },
          ),
        catch: () => "Convex self-connection claim unavailable",
      }),
      Effect.flatMap(Schema.decodeUnknownEffect(ConvexSelfConnectionAnswer)),
      Effect.option,
    );
    // Neither Convex errors nor refusal reasons are safe to log alongside a credential exchange.
    if (Option.isNone(maybeAnswer)) {
      yield* Effect.logWarning("Could not read the Convex self-connection claim from @jive-sh/server. Continuing deploy.");
      return Option.none();
    }
    const answer = maybeAnswer.value;
    if (answer.status === "claimed") return Option.some(answer);
    if (answer.status === "unavailable") {
      yield* Effect.logInfo("Convex self-connection is unavailable for this organization. Continuing deploy.");
    } else {
      yield* Effect.logWarning("@jive-sh/server refused the Convex self-connection. Continuing deploy.");
    }
    return Option.none();
  }

  *markOrganizationDeployed(asked: { readonly organization: string }) {
    const maybeSession = yield* Effect.gen(() => this.pipelineSessionToken());
    if (Option.isNone(maybeSession)) return;

    const maybeRecorded = yield* pipe(
      Effect.tryPromise({
        try: async () => {
          const client = noRedirectClient(this.input.serverUrl);
          return await client.action(makeFunctionReference<"action", { sessionToken: string; organization: string }, unknown>(MARK_DEPLOYED_ACTION), {
            sessionToken: Redacted.value(maybeSession.value),
            organization: asked.organization,
          });
        },
        catch: () => "markDeployed unavailable",
      }),
      Effect.flatMap((answer) =>
        pipe(
          Schema.decodeUnknownEffect(MarkDeployedAnswer)(answer),
          Effect.mapError(() => "unreadable markDeployed reply"),
        ),
      ),
      Effect.option,
    );
    if (Option.isSome(maybeRecorded) && maybeRecorded.value.status === "recorded") {
      yield* Effect.logInfo(`Recorded deploy completion for ${maybeRecorded.value.organization} on @jive-sh/server.`);
    }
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
    }),
  );
  if (Option.isNone(maybeClaimed)) return Option.none();
  const claimed = maybeClaimed.value;
  const maybeMatch = Option.orElse(
    Option.flatMap(claimed.maybeMount, (wantedMount) => Array.findFirst(connectors, ({ mount, system }) => mount === wantedMount && system === claimed.system)),
    () => Array.findFirst(connectors, ({ system }) => system === claimed.system),
  );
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
