import { httpActionGeneric, type GenericActionCtx, type GenericDataModel, type HttpRouter, type UserIdentity } from "convex/server";
import { Option, Predicate, Record } from "effect";
import { CI_CALLER_PATH, CI_SESSION_PATH } from "../../src/shared/organization-ci";
import type { InstalledConnector } from "../connectors/inventory";
import { PREPARATION_CALLBACK } from "../dependencies/lock-preparation";
import { mintCiSessionToken } from "../session-sync/ci-session";
import {
  githubOwnerIdOfServer,
  jobHolder,
  lockPreparationJobOf,
  organizationDeployJobOf,
  pipelineCiJobOf,
  pipelineIdentitiesOf,
  pipelineJobOf,
  sourceRepositoryIdOfServer,
  type GateExpectation,
  type PipelineJob,
} from "./claims";
import { findVerifiedIdentity } from "./token";

export { CI_CALLER_PATH, CI_SESSION_PATH, namedHttpBase, organizationHttpBase } from "../../src/shared/organization-ci";

type CiContext = GenericActionCtx<GenericDataModel>;
// Only the HTTP gate can attach a verified job to an invocation. RPC arguments cannot set this symbol.
const pipelineIdentity = Symbol("verified pipeline identity");
export const pipelineContext = (ctx: CiContext, identity: UserIdentity) => ({
  ...ctx,
  [pipelineIdentity]: Record.getSomes(Record.map(identity, Option.fromNullishOr)),
});
export const verifiedPipelineIdentity = (ctx: Pick<CiContext, "runQuery">) =>
  isPipelineContext(ctx) ? Option.some(ctx[pipelineIdentity]) : Option.none<Readonly<Record<string, unknown>>>();
const isPipelineContext = (ctx: object): ctx is ReturnType<typeof pipelineContext> => pipelineIdentity in ctx;

type Arguments = Readonly<Record<string, unknown>>;
type Answers<Args> = (ctx: CiContext, args: Args) => Promise<unknown>;
type Checks<Args> = { readonly [Name in keyof Args]: (value: unknown) => boolean };

/**
 * What a deploy job (`pipelineJobOf`) may ask at one path: its answer, or nothing for arguments it doesn't take. The compute
 * routes of @jive-sh/workflow-platform are such functions too, so an organization passes those as they are.
 */
type CiOperation = (ctx: CiContext, args: Arguments) => Promise<unknown>;
/** What every job of the shared pipeline (`pipelineCiJobOf`) may ask. */
interface CiPipelineOperation {
  readonly admits: "pipeline jobs";
  readonly run: CiOperation;
}
/** What only a deploy job of this organization's recorded infrastructure repository (`organizationDeployJobOf`) may ask. */
export interface CiOrganizationDeployOperation {
  readonly admits: "organization deploy jobs";
  readonly run: CiOperation;
}

const accepts =
  <Args extends Arguments>(checks: Checks<Args>) =>
  (args: Arguments): args is Args =>
    Object.keys(args).every((name) => Object.hasOwn(checks, name)) &&
    Object.entries<(value: unknown) => boolean>(checks).every(([name, check]) => check(args[name]));

const isGiven = (value: unknown): boolean => Option.isSome(Option.fromUndefinedOr(value));
const isText = (value: unknown): boolean => typeof value === "string" && value.length > 0;
/** What an argument has to be. One left out reads as nothing, which the optional ones take. */
export const ciArguments = {
  string: isText,
  optionalString: (value: unknown): boolean => !isGiven(value) || isText(value),
  any: isGiven,
  optional: (): boolean => true,
};

/** An action a deploy job may call (holder `repository:<repoId>`), with exactly the arguments listed here. */
export const ciOperation =
  <Args extends Arguments>(handler: Answers<Args>, checks: Checks<Args>): CiOperation =>
  async (ctx, args) => {
    if (!accepts(checks)(args)) return;
    return await handler(ctx, args);
  };
/** An action of the command line's that every job of the shared pipeline may call: deploy jobs, and the others under a separate holder, `ci-job:<repoId>`. */
export const ciPipelineOperation = <Args extends Arguments>(handler: Answers<Args>, checks: Checks<Args>): CiPipelineOperation => ({
  admits: "pipeline jobs",
  run: ciOperation(handler, checks),
});
/** An action only a deploy job of this organization's recorded infrastructure repository may call. */
export const ciOrganizationDeployOperation = <Args extends Arguments>(handler: Answers<Args>, checks: Checks<Args>): CiOrganizationDeployOperation => ({
  admits: "organization deploy jobs",
  run: ciOperation(handler, checks),
});

export interface CiHttpInput {
  readonly organization: string;
  /** The connectors the organization installs: only its git host connectors' pipeline tokens are verified. */
  readonly installed: ReadonlyArray<InstalledConnector>;
  /**
   * Optional CI HTTP operations by path. Pass `@deprecated` `connectorFunctions(...).ci` during cutover to keep
   * `/ci/connectors/{discover,on,call,issue}` available until `jive login --ci` (`POST /ci/session`) ships everywhere.
   */
  readonly operations: Readonly<Record<string, CiOperation | CiPipelineOperation | CiOrganizationDeployOperation>>;
  /** Is told of each deploy job that asks who it is or exchanges an OIDC token for a CI session, before it is answered. */
  readonly maybeObserveJob: Option.Option<(ctx: CiContext, job: PipelineJob) => Promise<unknown>>;
  /** This callback alone admits a signed workflow dispatch without a deploy environment. */
  readonly maybeLockPreparation: Option.Option<Answers<Record<string, unknown>>>;
  /** Where a test keeps the keys of its own jobs. With none, each connector's published keys are read on every call. */
  readonly maybePipelineJwks: Option.Option<string>;
}
/** An organization whose jobs are observed by nothing and prepare no lockfile, and whose git hosts publish their own keys. Spread it first. */
export const CI_HTTP_DEFAULTS: Pick<CiHttpInput, "operations" | "maybeObserveJob" | "maybeLockPreparation" | "maybePipelineJwks"> = {
  operations: {},
  maybeObserveJob: Option.none(),
  maybeLockPreparation: Option.none(),
  maybePipelineJwks: Option.none(),
};

type Admission = { readonly status: "allowed"; readonly run: CiOperation } | { readonly status: "refused"; readonly reason: string };

const NO_STORE = { "Cache-Control": "no-store" };
const refused = (status: number, reason: string): Response => Response.json({ status: "refused", reason }, { status, headers: NO_STORE });
/** A call's arguments, or none for a body that isn't a JSON object. An empty body reads as `{}` when allowed. */
const readArguments = async (request: Request, allowEmpty = false): Promise<Option.Option<Record<string, unknown>>> => {
  try {
    const text = await request.text();
    if (allowEmpty && text.trim().length === 0) return Option.some({});
    return Option.liftPredicate(Predicate.isObject)(JSON.parse(text));
  } catch {
    return Option.none();
  }
};

const finiteNumber = Option.liftPredicate((value: unknown): value is number => typeof value === "number" && Number.isFinite(value));

/**
 * Registers the organization's CI HTTP routes:
 * - `POST /ci/session`: exchanges a verified GitHub Actions OIDC JWT (`aud: jive-organization:<org>`) once per job for
 *   a short-lived, stateless signed CI session token (`{ status: "authenticated", sessionToken, expiresAt, kind, holder }`)
 *   used on session-only public connector functions (`connectors:discover`, `connectors:on`, `connectors:call`, `connectors:issue`).
 * - `POST /ci/caller`: deploy-time CI gate verification route.
 * - `POST /dependencies/lock-preparation` (when enabled): lock preparation callback.
 * - Any `operations` supplied (e.g. `@deprecated` `/ci/connectors/{discover,on,call,issue}` cutover compatibility shim).
 */
export const installCiHttp = (http: HttpRouter, input: CiHttpInput): void => {
  const { organization, operations, maybeObserveJob, maybeLockPreparation, maybePipelineJwks } = input;
  const pipelineIdentities = pipelineIdentitiesOf(input.installed);
  const expected = (): GateExpectation => ({ maybeGithubOwnerId: githubOwnerIdOfServer(), now: Date.now(), pipelineIdentities });

  const register = (path: string, admit: (maybeIdentity: Option.Option<UserIdentity>) => Admission): void => {
    http.route({
      path,
      method: "POST",
      handler: httpActionGeneric(async (ctx, request) => {
        const maybeIdentity = await findVerifiedIdentity(Option.fromNullOr(request.headers.get("Authorization")), {
          organization,
          pipelineIdentities,
          maybePipelineJwks,
        });
        if (Option.isNone(maybeIdentity)) return refused(401, "A valid pipeline token for this organization is required.");
        const admitted = admit(maybeIdentity);
        if (admitted.status === "refused") return refused(403, admitted.reason);
        const maybeArgs = await readArguments(request);
        if (Option.isNone(maybeArgs)) return refused(400, "Expected a JSON object.");
        const acting = pipelineContext(ctx, maybeIdentity.value);
        return Option.match(Option.fromUndefinedOr(await admitted.run(acting, maybeArgs.value)), {
          onNone: () => refused(400, "Invalid arguments."),
          onSome: (answer) => Response.json(answer, { headers: NO_STORE }),
        });
      }),
    });
  };

  for (const [path, operation] of Object.entries(operations)) {
    if (path === CI_CALLER_PATH || path === CI_SESSION_PATH) continue;
    const { admits, run } = typeof operation === "function" ? { admits: "deploy jobs" as const, run: operation } : operation;
    register(path, (maybeIdentity) => {
      if (admits === "organization deploy jobs") {
        const gate = organizationDeployJobOf(maybeIdentity, { ...expected(), maybeExpectedSourceRepositoryId: sourceRepositoryIdOfServer() });
        return gate.status === "refused" ? gate : { status: "allowed", run };
      }
      const deploys = pipelineJobOf(maybeIdentity, expected());
      const gate = deploys.status === "refused" && admits === "pipeline jobs" ? pipelineCiJobOf(maybeIdentity, expected()) : deploys;
      return gate.status === "refused" ? gate : { status: "allowed", run };
    });
  }

  http.route({
    path: CI_SESSION_PATH,
    method: "POST",
    handler: httpActionGeneric(async (ctx, request) => {
      const maybeIdentity = await findVerifiedIdentity(Option.fromNullOr(request.headers.get("Authorization")), {
        organization,
        pipelineIdentities,
        maybePipelineJwks,
      });
      if (Option.isNone(maybeIdentity)) return refused(401, "A valid pipeline token for this organization is required.");
      const maybeArgs = await readArguments(request, true);
      if (Option.isNone(maybeArgs) || Object.keys(maybeArgs.value).length > 0) return refused(400, "Expected an empty JSON object.");
      const now = Date.now();
      const expectation: GateExpectation = { maybeGithubOwnerId: githubOwnerIdOfServer(), now, pipelineIdentities };
      const maybeOidcTimes = Option.all({
        exp: Option.flatMap(Option.fromNullishOr(maybeIdentity.value["exp"]), finiteNumber),
        iat: Option.flatMap(Option.fromNullishOr(maybeIdentity.value["iat"]), finiteNumber),
      });
      if (Option.isNone(maybeOidcTimes)) return refused(401, "A valid pipeline token for this organization is required.");

      const deployGate = pipelineJobOf(maybeIdentity, expectation);
      if (deployGate.status === "allowed") {
        if (Option.isSome(maybeObserveJob)) await maybeObserveJob.value(ctx, deployGate.job);
        const minted = await mintCiSessionToken({
          organization,
          kind: "job",
          job: deployGate.job,
          oidcExpSeconds: maybeOidcTimes.value.exp,
          oidcIatSeconds: maybeOidcTimes.value.iat,
          now,
          maybeSecret: Option.none(),
        });
        if (minted.status === "refused") return refused(minted.httpStatus, minted.reason);
        return Response.json(minted, { headers: NO_STORE });
      }

      const ciGate = pipelineCiJobOf(maybeIdentity, expectation);
      if (ciGate.status === "refused") return refused(403, ciGate.reason);
      const minted = await mintCiSessionToken({
        organization,
        kind: "ci-job",
        job: ciGate.job,
        oidcExpSeconds: maybeOidcTimes.value.exp,
        oidcIatSeconds: maybeOidcTimes.value.iat,
        now,
        maybeSecret: Option.none(),
      });
      if (minted.status === "refused") return refused(minted.httpStatus, minted.reason);
      return Response.json(minted, { headers: NO_STORE });
    }),
  });

  register(CI_CALLER_PATH, (maybeIdentity) => {
    const gate = pipelineJobOf(maybeIdentity, expected());
    if (gate.status === "refused") return gate;
    return {
      status: "allowed",
      run: async (ctx, args) => {
        if (Object.keys(args).length > 0) return;
        if (Option.isSome(maybeObserveJob)) await maybeObserveJob.value(ctx, gate.job);
        return { status: "allowed", kind: "job", holder: jobHolder(gate.job) };
      },
    };
  });
  if (Option.isSome(maybeLockPreparation)) {
    const prepare = maybeLockPreparation.value;
    register(PREPARATION_CALLBACK, (maybeIdentity) => {
      const gate = lockPreparationJobOf(maybeIdentity, expected());
      return gate.status === "refused" ? gate : { status: "allowed", run: (ctx, args) => prepare(ctx, { ...args }) };
    });
  }
};
