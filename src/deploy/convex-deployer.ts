import {
  bindingsByWorkflow,
  encodeDeploySetup,
  encodeWorkflowBindings,
  type BoundResource,
  type DeploySetupResource,
  type SetupBinding,
} from "./named-resources";
import { SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE, sourceRepositoryOf } from "../shared/source-repository";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { Array, Context, Data, Effect, Option, pipe, Predicate, Redacted, Result, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { gitHost } from "jive-resource-provider-git-host";
import { CONVEX_SELF_MOUNT, safeConvexRefusal } from "../shared/convex-self";
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../shared/organization-ci";
import { SIGNATURE_WARNINGS } from "../shared/repository-signatures";
import { SESSION_SYNC_SECRET_VARIABLE } from "../shared/session-sync";
import { WORKFLOW_FUNCTIONS_MODULE } from "../shared/organization-workflows";
import { resolveConvexDirectory } from "../build/build-organization";
import { runCommand } from "./command";
import { type DeploymentAccess, moveConnections } from "./connection-moves";
import { importPendingGitHostHandoff, NO_PENDING_HANDOFF, type IPendingConnectorHandoff } from "./pending-handoff";
import { COMPUTE_LAUNCHER_MODULE, runPostDeployReadback, type ExpectedComputeLauncher, type ExpectedConnector, type ExpectedWorkflow } from "./readback";

export type { ExpectedComputeLauncher, ExpectedConnector, ExpectedWorkflow };

export class DeployFailed extends Data.TaggedError("DeployFailed")<{ readonly url: string; readonly cause: unknown }> {
  override get message() {
    return `deploying to ${this.url} failed: ${String(this.cause)}`;
  }
}

/** The organization's Convex server, and the key the push proves it may with. */
export type DeploymentTarget =
  | { readonly hosting: "managed"; readonly url: string; readonly deployKey: Redacted.Redacted<string> }
  | { readonly hosting: "selfHosted"; readonly url: string; readonly adminKey: Redacted.Redacted<string> };

/** What a deploy sets up on the server besides pushing it. */
export interface DeploySetup {
  /** The organization, the name its connectors keep its connections under. */
  readonly organization: string;
  /**
   * The GitHub account whose repositories are the organization's: the CI gate lets only their jobs in, by its id, and a
   * shared GitHub sign-in reaches it, by its login.
   */
  readonly githubOwner: { readonly id: string; readonly login: string };
  /** The immutable source repository that Add connector and Add workflow operate on. None leaves what the server recorded. */
  readonly maybeSource: Option.Option<{ readonly name: string; readonly id: string }>;
  /** Topologically ordered generic named resources declaring deploy-time `setup`, invoked via `connectors:runDeploySetup`. */
  readonly setupResources: ReadonlyArray<DeploySetupResource>;
  /** The workflow resources the manifest binds, applied after the push. */
  readonly bindings: ReadonlyArray<BoundResource>;
  /** Those of `bindings` made by name to one of `setupResources`, each pinned to the immutable id its setup answers. */
  readonly setupBindings: ReadonlyArray<SetupBinding>;
  /** The connectors connected from the job's pipeline variables, each with the variable's value, after the push. */
  readonly connect: ReadonlyArray<{ readonly mount: string; readonly reach: ReadonlyArray<string>; readonly value: Redacted.Redacted<string> }>;
  /** The connector mounts the organization installs, read back after registration. */
  readonly connectors: ReadonlyArray<ExpectedConnector>;
  /** The workflows the organization installs, read back after registration at their pinned package versions. */
  readonly workflows: ReadonlyArray<ExpectedWorkflow>;
  /** The compute launcher installation the organization declares, read back after activation; none when absent. */
  readonly maybeComputeLauncher: Option.Option<ExpectedComputeLauncher>;
}

/** A deploy that sets up nothing the manifest could ask for. A caller spreads it before what it does set up. */
export const DEPLOY_SETUP_DEFAULTS: Omit<DeploySetup, "organization" | "githubOwner"> = {
  maybeSource: Option.none(),
  setupResources: [],
  bindings: [],
  setupBindings: [],
  connect: [],
  connectors: [],
  workflows: [],
  maybeComputeLauncher: Option.none(),
};

export interface IConvexDeployer {
  deploy(target: DeploymentTarget, setup: DeploySetup): Effect.fn.Return<void, DeployFailed>;
}

export class ConvexDeployer extends Context.Service<ConvexDeployer, IConvexDeployer>()("ConvexDeployer") {}

/** The key every connector seals its connections under: a server's own, made once and never printed. */
export const CONNECTION_KEY_VARIABLE = "CONNECTION_KEY";

/** A new `CONNECTION_KEY`: version 1 and 32 random bytes, `<version>:<base64>`, the form every connector reads. */
export const newConnectionKey = (): Redacted.Redacted<string> =>
  Redacted.make(`1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`);

/** What `connectors:serverEnvironment` answers: each variable the connectors need from this server's own address. */
const ServerEnvironment = Schema.fromJsonString(Schema.Array(Schema.Struct({ name: Schema.NonEmptyString, value: Schema.NonEmptyString })));

/** The result shared by `connection:connect` and `connectors:connectFromVariable`. */
const Connected = Schema.Union([
  Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
]);

const ConvexSelfTarget = Schema.Union([
  Schema.Struct({ status: Schema.Literal("ready"), mount: Schema.Literal(CONVEX_SELF_MOUNT) }),
  Schema.Struct({ status: Schema.Literals(["notInstalled", "unsupported", "alreadyConnected"]) }),
]);
const ConvexSelfResult = Schema.Union([Connected, Schema.Struct({ status: Schema.Literal("alreadyConnected") })]);

const SignatureReport = Schema.fromJsonString(
  Schema.Struct({
    applied: Schema.Int,
    alreadyEnabled: Schema.Int,
    skipped: Schema.Int,
    warnings: Schema.Array(
      Schema.Struct({
        repository: Schema.String.check(Schema.makeFilter((id: string) => Option.isSome(gitHost.resourceTypes.repository.id.parseId(id)))),
        reason: Schema.Literals(Object.values(SIGNATURE_WARNINGS)),
      }),
    ),
  }),
);

// Convex can echo the entire request in both the error message and its data.
class AdminCallFailed extends Data.TaggedError("AdminCallFailed")<{ readonly message: string }> {}

/** A scoped deploy key can call the app's internal functions. Only the app calls the component's public action. */
export function* connectConvexSelf(input: {
  readonly organization: string;
  readonly access: Pick<DeploymentAccess, "call">;
  readonly handoff: IPendingConnectorHandoff;
}): Effect.fn.Return<void> {
  const { organization, access, handoff } = input;
  const maybeTarget = yield* pipe(
    Effect.gen(() => access.call({ maybeComponent: Option.none(), name: "connectors:pendingConvexSelfConnectionTarget", args: {} })),
    Effect.flatMap(Schema.decodeUnknownEffect(ConvexSelfTarget)),
    Effect.option,
  );
  if (Option.isNone(maybeTarget) || maybeTarget.value.status !== "ready") return;

  const maybeClaim = yield* handoff.claimConvexSelfConnection({ organization });
  if (Option.isNone(maybeClaim)) return;
  const { method, reach, requested, blob } = maybeClaim.value;
  const warn = (why: string) => Effect.logWarning(`Could not connect the organization to its own Convex deployment (${why}). Continuing deploy.`);
  const call = yield* Effect.result(
    Effect.gen(() =>
      access.call({
        maybeComponent: Option.none(),
        name: "connectors:connectConvexSelf",
        args: { method, reach, requested, blob: Redacted.value(blob) },
      }),
    ),
  );
  if (Result.isFailure(call)) {
    return yield* warn(`admin call failed: ${call.failure instanceof AdminCallFailed ? call.failure.message : "call_failed"}`);
  }
  const result = yield* Effect.result(Schema.decodeUnknownEffect(ConvexSelfResult)(call.success));
  if (Result.isFailure(result)) return yield* warn("unexpected response shape");
  if (result.success.status === "refused") {
    yield* warn(`refused: ${safeConvexRefusal({ reason: result.success.reason, blob: Redacted.value(blob) })}`);
  }
}

/** What `connectors:runDeploySetup` answers on stdout. */
const DeploySetupItemResultSchema = Schema.Union([
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("ready"),
    /** The immutable id of the resource the setup acted on, where it named one. */
    immutableId: Schema.OptionFromOptionalKey(Schema.String),
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("inProgress"),
    retryAfterSeconds: Schema.Number,
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("personNeeded"),
    reason: Schema.String,
    url: Schema.String,
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("passkeyApproval"),
    reason: Schema.String,
    url: Schema.String,
    rpId: Schema.String,
    passkeyId: Schema.OptionFromOptionalKey(Schema.String),
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("refused"),
    reason: Schema.String,
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("skipped"),
    reason: Schema.String,
  }),
]);

const DeploySetupReportSchema = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.Literals(["ready", "attention", "refused"]),
    results: Schema.Array(DeploySetupItemResultSchema),
  }),
);
type DeploySetupItemResult = typeof DeploySetupItemResultSchema.Type;

/**
 * The manifest's bindings, each one made by name to a resource the deploy set up pinned to the immutable id its setup
 * answered, so the binding holds the resource the deploy made and never one that later takes its name. A setup that
 * answered `ready` without an immutable id leaves its bindings as the manifest gives them. Fails, naming each binding,
 * where such a resource's setup hasn't finished: it has no immutable id yet to pin a binding to.
 */
const pinToSetUpResources = (input: {
  readonly bindings: ReadonlyArray<BoundResource>;
  readonly setupBindings: ReadonlyArray<SetupBinding>;
  readonly results: ReadonlyArray<DeploySetupItemResult>;
}): Result.Result<ReadonlyArray<BoundResource>, string> => {
  const keyOf = ({ workflow, resource }: { readonly workflow: string; readonly resource: string }): string => JSON.stringify([workflow, resource]);
  const resultsByName = new Map(input.results.map((result) => [result.name, result]));
  const immutableIds = new Map<string, string>();
  const unfinished: Array<string> = [];
  for (const setupBinding of input.setupBindings) {
    const { name } = setupBinding;
    const what = `${setupBinding.workflow}.${setupBinding.resource}: ${name}`;
    const maybeResult = Option.fromUndefinedOr(resultsByName.get(name));
    if (Option.isNone(maybeResult)) {
      unfinished.push(`${what} was not set up`);
      continue;
    }
    const result = maybeResult.value;
    switch (result.status) {
      case "ready":
        if (Option.isSome(result.immutableId)) immutableIds.set(keyOf(setupBinding), result.immutableId.value);
        break;
      case "inProgress":
        unfinished.push(`${what} is still being set up; deploy again after ${result.retryAfterSeconds}s`);
        break;
      case "personNeeded":
      case "passkeyApproval":
        unfinished.push(`${what} waits for a person: ${result.reason} (${result.url})`);
        break;
      case "refused":
      case "skipped":
        unfinished.push(`${what} was not set up: ${result.reason}`);
        break;
    }
  }
  if (unfinished.length > 0) {
    return Result.fail(
      `The deploy binds and registers nothing, since these bindings name resources whose setup hasn't finished, which have no immutable id yet to pin them to: ${unfinished.join("; ")}`,
    );
  }
  return Result.succeed(
    input.bindings.map((binding) =>
      Option.match(Option.fromUndefinedOr(immutableIds.get(keyOf(binding))), {
        onNone: () => binding,
        onSome: (immutableId) => ({ ...binding, immutableId: Option.some(immutableId) }),
      }),
    ),
  );
};

/** What `workflows:bindingImmutableIds` takes, as JSON: a binding that states no immutable id leaves it out. */
const encodeBindingsToPin = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      bindings: Schema.Array(
        Schema.Struct({
          workflow: Schema.String,
          resource: Schema.String,
          connection: Schema.String,
          instance: Schema.String,
          immutableId: Schema.OptionFromOptionalKey(Schema.String),
        }),
      ),
    }),
  ),
);

/** What `workflows:bindingImmutableIds` answers on stdout: one answer per binding, in the order they were sent. */
const BindingImmutableIds = Schema.fromJsonString(
  Schema.Array(
    Schema.Union([
      Schema.Struct({
        workflow: Schema.String,
        resource: Schema.String,
        status: Schema.Literal("read"),
        provider: Schema.String,
        immutableId: Schema.String,
      }),
      Schema.Struct({ workflow: Schema.String, resource: Schema.String, status: Schema.Literal("given"), provider: Schema.String }),
      Schema.Struct({ workflow: Schema.String, resource: Schema.String, status: Schema.Literal("undeclared") }),
      Schema.Struct({ workflow: Schema.String, resource: Schema.String, status: Schema.Literal("refused"), reason: Schema.String }),
    ]),
  ),
);

/** A binding as the deploy applies it, with the provider its workflow declares the resource of, where the server said. */
interface PinnedBinding {
  readonly binding: BoundResource;
  readonly maybeProvider: Option.Option<string>;
}

/** The root functions listed by the deployment's `convex function-spec`. HTTP actions have no function identifier. */
const FunctionSpec = Schema.fromJsonString(
  Schema.Struct({
    functions: Schema.Array(
      Schema.Union([
        Schema.Struct({ functionType: Schema.Literal("HttpAction") }),
        Schema.Struct({
          identifier: Schema.String,
          functionType: Schema.Literals(["Query", "Mutation", "Action"]),
          visibility: Schema.Struct({ kind: Schema.Literals(["public", "internal"]) }),
        }),
      ]),
    ),
  }),
);

/**
 * What the launcher module exports before a deploy binds compute: the platform's internal functions, and the two a warm
 * machine calls with its own session, which are public.
 */
const computeExports = [
  { name: "prepare", functionType: "Mutation", visibility: "internal" },
  { name: "wake", functionType: "Mutation", visibility: "internal" },
  { name: "launch", functionType: "Action", visibility: "internal" },
  { name: "worker", functionType: "Action", visibility: "internal" },
  { name: "claim", functionType: "Mutation", visibility: "internal" },
  { name: "settle", functionType: "Mutation", visibility: "internal" },
  { name: "launched", functionType: "Query", visibility: "internal" },
  { name: "renew", functionType: "Mutation", visibility: "public" },
  { name: "waiting", functionType: "Query", visibility: "public" },
] as const;

const requiredMoveExports = [
  { identifier: "connectors.js:connectionMovePlan", functionType: "Query" },
  { identifier: "connectors.js:recordConnectionMove", functionType: "Mutation" },
  { identifier: "connectors.js:importMovedConnection", functionType: "Action" },
  { identifier: `${WORKFLOW_FUNCTIONS_MODULE}.js:moveBindings`, functionType: "Mutation" },
] as const;

// Convex's CLI requests one extra document and silently truncates JSONL output at this limit.
const migrationTableReadLimit = 1_000;

/** The admin half of ConvexHttpClient, marked internal: `convex run --component` calls `function` the same way. */
interface AdminHalf {
  setAdminAuth(key: string): void;
  /** `componentPath` is undefined for the app itself. */
  function(name: string, componentPath: unknown, args: Readonly<Record<string, unknown>>): Promise<unknown>;
}
const hasAdminHalf = (client: ConvexHttpClient): client is ConvexHttpClient & AdminHalf =>
  Predicate.hasProperty(client, "setAdminAuth") &&
  Predicate.isFunction(client.setAdminAuth) &&
  Predicate.hasProperty(client, "function") &&
  Predicate.isFunction(client.function);

/** A Convex HTTP client acting as the deployment's admin. A redirect would carry the key elsewhere, so none is followed. */
export const adminClient = (input: { readonly url: string; readonly key: Redacted.Redacted<string> }) => {
  const client = new ConvexHttpClient(input.url, {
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
  if (!hasAdminHalf(client)) throw new Error("this version of convex has no admin client");
  client.setAdminAuth(Redacted.value(input.key));
  return client;
};

/** Convex takes a component's path as an argument before the function's own, undefined for the app itself. */
const encodeAdminCall = Schema.encodeSync(
  Schema.Tuple([Schema.String, Schema.OptionFromUndefinedOr(Schema.String), Schema.Record(Schema.String, Schema.Unknown)]),
);

/** Runs any function of the app, or of the component at `maybeComponent`, internal ones included, as the deployment's admin. */
export const runAsAdmin = (
  input: { readonly url: string; readonly key: Redacted.Redacted<string> },
  call: { readonly maybeComponent: Option.Option<string>; readonly name: string; readonly args: Readonly<Record<string, unknown>> },
): Promise<unknown> => adminClient(input).function(...encodeAdminCall([call.name, call.maybeComponent, call.args]));

/** A deployment without the plan export cannot opt in to connector migration. */
const confirmMigrationPlanAbsent = (input: { readonly url: string; readonly key: Redacted.Redacted<string> }) =>
  Effect.tryPromise({
    try: async () => {
      try {
        await runAsAdmin(input, { maybeComponent: Option.none(), name: "connectors:connectionMovePlan", args: {} });
      } catch (error) {
        if (error instanceof Error && /(?:^|\n)Could not find function for 'connectors:connectionMovePlan'\./.test(error.message)) return false;
        throw error;
      }
      throw new Error("The migration plan exists");
    },
    catch: () => new Error("Could not read the deployed Convex function spec"),
  });

/**
 * Connects one connector from a pipeline variable's value through the server's internal `connectors:connectFromVariable`,
 * over HTTP with the deployment's key, so the value never reaches a command line, which a failure would repeat.
 */
const connectFromVariable = (input: {
  readonly url: string;
  readonly key: Redacted.Redacted<string>;
  readonly mount: string;
  readonly reach: ReadonlyArray<string>;
  readonly value: Redacted.Redacted<string>;
}) =>
  pipe(
    Effect.tryPromise({
      try: () => {
        const client = adminClient(input);
        return client.action(makeFunctionReference<"action">("connectors:connectFromVariable"), {
          mount: input.mount,
          reach: [...input.reach],
          value: Redacted.value(input.value),
        });
      },
      catch: () => new Error(`connecting ${input.mount} failed`),
    }),
    Effect.flatMap((answer) =>
      pipe(
        Schema.decodeUnknownEffect(Connected)(answer),
        Effect.mapError(() => new Error(`connecting ${input.mount} gave an answer this deploy can't read`)),
      ),
    ),
    // A provider's refusal can contain the submitted credential, just like a thrown backend error can.
    Effect.flatMap((answer) => (answer.status === "connected" ? Effect.void : Effect.fail(new Error(`${input.mount} refused the sign-in`)))),
  );

interface ConvexCli {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly convex: string;
  readonly cwd: string;
  readonly base: { readonly PATH: string; readonly HOME: string };
}

export const convexCommand = (input: ConvexCli, target: DeploymentTarget) => {
  // An empty CONVEX_DEPLOYMENT keeps a checkout's `.env.local` (which `convex dev` writes) from choosing the
  // deployment: the CLI loads that file without overriding variables already set.
  const env: Record<string, string> =
    target.hosting === "managed"
      ? { ...input.base, CONVEX_DEPLOYMENT: "", CONVEX_DEPLOY_KEY: Redacted.value(target.deployKey) }
      : { ...input.base, CONVEX_DEPLOYMENT: "", CONVEX_SELF_HOSTED_URL: target.url, CONVEX_SELF_HOSTED_ADMIN_KEY: Redacted.value(target.adminKey) };
  const convexCwd = resolveConvexDirectory(input.cwd);
  return (args: ReadonlyArray<string>, maybeStdin: Option.Option<Redacted.Redacted<string>> = Option.none()) =>
    runCommand({ spawner: input.spawner, command: input.convex, args, cwd: convexCwd, env, stdoutMayBeShown: false, maybeStdin });
};

export const pushConvex = (convex: ReturnType<typeof convexCommand>) => convex(["deploy", "--yes", "--typecheck", "disable"]);

/**
 * Deploys with the package's own `convex` CLI. The CLI gets only the variables naming the target, plus `PATH` and
 * `HOME`, so a `CONVEX_*` variable of the job never redirects it. Before the push it gives the server its own
 * `CONNECTION_KEY` when it has none (piped in, so no log or failure repeats it) and the organization's GitHub owner;
 * after it, the variables the connectors need from the server's own address, the manifest's bindings, then the
 * workflows' registration.
 */
export class ConvexCliDeployer implements IConvexDeployer {
  constructor(
    private readonly input: ConvexCli,
    private readonly pendingHandoff: IPendingConnectorHandoff = NO_PENDING_HANDOFF,
  ) {}

  *deploy(target: DeploymentTarget, setup: DeploySetup) {
    const convex = convexCommand(this.input, target);
    const key = target.hosting === "managed" ? target.deployKey : target.adminKey;
    const pendingHandoff = this.pendingHandoff;
    // A component's tables and internal functions, as the deployment's admin. Neither a table's rows nor a function's error
    // reaches a log: the rows hold sealed credentials, and Convex repeats the arguments a validator refused.
    const deploymentAccess: DeploymentAccess = {
      *readTable({ component, table }) {
        const { stdout } = yield* pipe(
          convex(["data", table, "--component", component, "--format", "jsonl", "--limit", String(migrationTableReadLimit)]),
          Effect.mapError(() => new Error(`Could not read ${component}'s ${table}`)),
        );
        const lines = stdout.split("\n").filter((line) => line.trim() !== "");
        if (lines.length >= migrationTableReadLimit) {
          return yield* Effect.fail(new Error(`${component}'s ${table} reaches the migration read limit of ${migrationTableReadLimit} rows`));
        }
        return yield* Effect.try({
          try: () => lines.map((line): unknown => JSON.parse(line)),
          catch: () => new Error(`${component}'s ${table} isn't JSON lines`),
        });
      },
      *call({ maybeComponent, name, args }) {
        return yield* Effect.tryPromise({
          try: () => runAsAdmin({ url: target.url, key }, { maybeComponent, name, args }),
          catch: (error) => {
            const prefix = Option.match(maybeComponent, { onNone: () => "", onSome: (component) => `${component}'s ` });
            return new AdminCallFailed({ message: `${prefix}${name} failed${error instanceof ConvexError ? " (Convex error)" : ""}` });
          },
        });
      },
    };
    // Convex errors can echo a value even when it was passed through stdin.
    const readVariableNames = () =>
      convex(["env", "list", "--names-only"]).pipe(Effect.mapError(() => new Error("Could not list Convex environment variable names")));
    const setVariable = (name: string, value: Redacted.Redacted<string>) =>
      convex(["env", "set", name], Option.some(value)).pipe(Effect.mapError(() => new Error(`Could not set Convex environment variable ${name}`)));
    /**
     * Each binding with the immutable id its resource's connector answers, where its type requires an immutable id or
     * its provider pins a permission the workflow declares, read before anything is bound
     * (`workflows:bindingImmutableIds`). A binding whose id the server can't read fails the deploy, naming each and why.
     */
    const pinBindings = (given: ReadonlyArray<BoundResource>) =>
      Effect.gen(function* () {
        if (given.length === 0) return [];
        const name = `${WORKFLOW_FUNCTIONS_MODULE}:bindingImmutableIds`;
        const { stdout } = yield* convex(["run", name, yield* encodeBindingsToPin({ bindings: given })]);
        const paired = yield* pipe(
          Schema.decodeUnknownEffect(BindingImmutableIds)(stdout.trim()),
          Effect.map((answers) => Array.zip(given, answers)),
          Effect.filterOrFail(
            (pairs) =>
              pairs.length === given.length && pairs.every(([binding, answer]) => binding.workflow === answer.workflow && binding.resource === answer.resource),
            () => new Error(),
          ),
          Effect.mapError(() => new Error(`${name} returned an answer this deploy can't read.`)),
        );
        const refusals = paired.flatMap(([, answer]) => (answer.status === "refused" ? [`${answer.workflow}.${answer.resource}: ${answer.reason}`] : []));
        if (refusals.length > 0) {
          return yield* Effect.fail(
            new Error(
              `The deploy binds and registers nothing, since it can't read the immutable id each of these bindings is pinned to: ${refusals.join("; ")}`,
            ),
          );
        }
        return paired.map(([binding, answer]): PinnedBinding => ({
          binding: answer.status === "read" ? { ...binding, immutableId: Option.some(answer.immutableId) } : binding,
          maybeProvider: answer.status === "read" || answer.status === "given" ? Option.some(answer.provider) : Option.none(),
        }));
      });
    const deploy = Effect.gen(function* () {
      if (!/^[0-9]+$/.test(setup.githubOwner.id)) return yield* Effect.fail(new Error("the organization's GitHub owner id is not a number"));
      if (!/^[A-Za-z0-9-]{1,39}$/.test(setup.githubOwner.login))
        return yield* Effect.fail(new Error("the organization's GitHub owner login is not a GitHub login"));
      const names = (yield* readVariableNames()).stdout.split(/\s+/);
      if (!names.includes(CONNECTION_KEY_VARIABLE)) yield* setVariable(CONNECTION_KEY_VARIABLE, newConnectionKey());
      // The key the server signs its compute workers' tokens with: made once, never replaced, so workers running keep theirs.
      let maybeCreatorAccountId = Option.none<string>();
      if (!names.includes(SESSION_SYNC_SECRET_VARIABLE)) {
        const maybeSessionSyncSetup = yield* Effect.gen(() => pendingHandoff.claimSessionSyncSetup({ organization: setup.organization }));
        if (Option.isSome(maybeSessionSyncSetup)) {
          yield* setVariable(SESSION_SYNC_SECRET_VARIABLE, maybeSessionSyncSetup.value.sessionSyncSecret);
          maybeCreatorAccountId = maybeSessionSyncSetup.value.maybeCreatorAccountId;
        }
      }
      yield* setVariable(GITHUB_OWNER_ID_VARIABLE, Redacted.make(setup.githubOwner.id));
      yield* setVariable(GITHUB_OWNER_LOGIN_VARIABLE, Redacted.make(setup.githubOwner.login));
      if (Option.isSome(setup.maybeSource)) {
        const source = sourceRepositoryOf({
          [SOURCE_REPOSITORY_VARIABLE]: setup.maybeSource.value.name,
          [SOURCE_REPOSITORY_ID_VARIABLE]: setup.maybeSource.value.id,
          [GITHUB_OWNER_ID_VARIABLE]: setup.githubOwner.id,
        });
        if (Result.isFailure(source)) return yield* Effect.fail(new Error(source.failure));
        if (!source.success.id.startsWith(`${setup.githubOwner.login.toLowerCase()}/`)) {
          return yield* Effect.fail(new Error("The source repository does not belong to the deploy's GitHub owner."));
        }
        yield* setVariable(SOURCE_REPOSITORY_VARIABLE, Redacted.make(source.success.id));
        yield* setVariable(SOURCE_REPOSITORY_ID_VARIABLE, Redacted.make(source.success.immutableId));
      }
      yield* pushConvex(convex);
      const { stdout } = yield* convex(["run", "connectors:serverEnvironment", "{}"]);
      const variables = yield* Schema.decodeUnknownEffect(ServerEnvironment)(stdout.trim());
      for (const variable of variables) yield* setVariable(variable.name, Redacted.make(variable.value));
      for (const one of setup.connect) yield* connectFromVariable({ url: target.url, key, ...one });
      const functions = yield* pipe(
        convex(["function-spec"]),
        Effect.flatMap(({ stdout }) => Schema.decodeUnknownEffect(FunctionSpec)(stdout)),
        Effect.map((spec) => spec.functions.flatMap((fn) => (fn.functionType === "HttpAction" ? [] : [fn]))),
        Effect.catch(() => pipe(confirmMigrationPlanAbsent({ url: target.url, key }), Effect.as([]))),
      );
      const exportsAs = (wanted: {
        readonly identifier: string;
        readonly functionType: "Query" | "Mutation" | "Action";
        readonly visibility: "public" | "internal";
      }) => functions.some((fn) => fn.identifier === wanted.identifier && fn.functionType === wanted.functionType && fn.visibility.kind === wanted.visibility);
      const exportsInternal = (wanted: { readonly identifier: string; readonly functionType: "Query" | "Mutation" | "Action" }) =>
        exportsAs({ ...wanted, visibility: "internal" });
      const prepares = functions.some((fn) => fn.identifier === "computeLauncher.js:prepare");
      // A workflows module built against a platform before 6.12.0 has no `bindResources`: fail before anything holds or binds.
      if (
        setup.bindings.length > 0 &&
        functions.some((fn) => fn.identifier.startsWith(`${WORKFLOW_FUNCTIONS_MODULE}.js:`)) &&
        !exportsInternal({ identifier: `${WORKFLOW_FUNCTIONS_MODULE}.js:bindResources`, functionType: "Mutation" })
      ) {
        return yield* Effect.fail(
          new Error(
            `Export ${WORKFLOW_FUNCTIONS_MODULE}:bindResources as an internal Mutation before binding resources: install @jive-sh/workflow-platform 6.12.0 or later. This deploy bound nothing.`,
          ),
        );
      }
      if (exportsInternal({ identifier: "keys.js:initialize", functionType: "Action" })) yield* convex(["run", "keys:initialize", "{}"]);
      if (exportsInternal({ identifier: "connectors.js:configurePasskeySigners", functionType: "Action" }))
        yield* convex(["run", "connectors:configurePasskeySigners", "{}"]);
      if (
        exportsInternal({ identifier: "connectors.js:pendingGitHostHandoffTarget", functionType: "Query" }) &&
        exportsInternal({ identifier: "connectors.js:importPendingHandoff", functionType: "Action" })
      ) {
        yield* importPendingGitHostHandoff({
          organization: setup.organization,
          access: {
            call: ({ name, args }) => deploymentAccess.call({ maybeComponent: Option.none(), name, args }),
          },
          handoff: pendingHandoff,
        });
      }
      if (
        pendingHandoff !== NO_PENDING_HANDOFF &&
        exportsInternal({ identifier: "connectors.js:pendingConvexSelfConnectionTarget", functionType: "Query" }) &&
        exportsInternal({ identifier: "connectors.js:connectConvexSelf", functionType: "Action" })
      ) {
        yield* connectConvexSelf({ organization: setup.organization, access: deploymentAccess, handoff: pendingHandoff });
      }
      if (Option.isSome(maybeCreatorAccountId) && exportsInternal({ identifier: "teams.js:bootstrapAdmin", functionType: "Mutation" })) {
        yield* convex(["run", "teams:bootstrapAdmin", JSON.stringify({ account: maybeCreatorAccountId.value.trim() })]);
      }
      let setUpResults: ReadonlyArray<DeploySetupItemResult> = [];
      if (setup.setupResources.length > 0) {
        if (!exportsInternal({ identifier: "connectors.js:runDeploySetup", functionType: "Action" })) {
          return yield* Effect.fail(new Error("Export connectors:runDeploySetup as an internal Action before declaring manifest resource setup."));
        }
        const setupReply = yield* convex(["run", "connectors:runDeploySetup", yield* encodeDeploySetup({ resources: setup.setupResources })]);
        const report = yield* pipe(
          Schema.decodeUnknownEffect(DeploySetupReportSchema)(setupReply.stdout.trim()),
          Effect.mapError(() => new Error("connectors:runDeploySetup returned an unreadable deploy setup report.")),
        );
        for (const item of report.results) {
          if (item.status === "inProgress") {
            yield* Effect.logWarning(
              `Deploy setup for ${item.name} (${item.provider}.${item.resourceType} "${item.id}") is in progress; retry after ${item.retryAfterSeconds}s.`,
            );
          } else if (item.status === "personNeeded") {
            yield* Effect.logWarning(
              `Deploy setup for ${item.name} (${item.provider}.${item.resourceType} "${item.id}") requires person action: ${item.reason} (${item.url})`,
            );
          } else if (item.status === "passkeyApproval") {
            yield* Effect.logWarning(
              `Deploy setup for ${item.name} (${item.provider}.${item.resourceType} "${item.id}") requires passkey approval on ${item.rpId}: ${item.reason} (${item.url})`,
            );
          }
        }
        if (report.status === "refused") {
          const refusedDetails = report.results
            .filter((item) => item.status === "refused")
            .map((item) => `${item.name} (${item.provider}.${item.resourceType} "${item.id}"): ${item.reason}`)
            .join("; ");
          return yield* Effect.fail(new Error(`Deploy resource setup refused: ${refusedDetails}`));
        }
        setUpResults = report.results;
      }
      const givenBindings = pinToSetUpResources({ bindings: setup.bindings, setupBindings: setup.setupBindings, results: setUpResults });
      if (Result.isFailure(givenBindings)) return yield* Effect.fail(new Error(givenBindings.failure));
      if (exportsInternal({ identifier: "connectors.js:reconcileDeclaredResources", functionType: "Action" })) {
        const result = yield* Effect.result(
          pipe(
            convex(["run", "connectors:reconcileDeclaredResources", "{}"]),
            Effect.flatMap(({ stdout }) => Schema.decodeUnknownEffect(SignatureReport)(stdout.trim())),
          ),
        );
        if (Result.isFailure(result)) {
          yield* Effect.logWarning("Could not confirm signed commit requirements. Check the organization deployment and redeploy.");
        } else {
          const { applied, alreadyEnabled, skipped, warnings } = result.success;
          yield* Effect.logInfo(`Signed commit requirements applied to ${applied}, already enabled on ${alreadyEnabled}, skipped ${skipped}.`);
          for (const { repository, reason } of warnings) yield* Effect.logWarning(`${repository}: ${reason}`);
        }
      }
      const bindings: ReadonlyArray<PinnedBinding> = exportsInternal({
        identifier: `${WORKFLOW_FUNCTIONS_MODULE}.js:bindingImmutableIds`,
        functionType: "Action",
      })
        ? yield* pinBindings(givenBindings.success)
        : givenBindings.success.map((binding) => ({ binding, maybeProvider: Option.none() }));
      // An organization that doesn't say which provider a binding is of pins only compute filesystems.
      const isCompute = ({ binding, maybeProvider }: PinnedBinding): boolean =>
        Option.contains(binding.provider, "compute") ||
        Option.contains(maybeProvider, "compute") ||
        (Option.isNone(maybeProvider) && Option.isSome(binding.immutableId));
      const compute = bindings.some(isCompute);
      if (prepares || compute) {
        for (const { name, functionType, visibility } of computeExports) {
          if (!exportsAs({ identifier: `computeLauncher.js:${name}`, functionType, visibility })) {
            return yield* Effect.fail(
              new Error(`Export computeLauncher:${name} as ${visibility === "public" ? "a public" : "an internal"} ${functionType} before binding compute.`),
            );
          }
        }
      }
      if (prepares) yield* convex(["run", "computeLauncher:prepare", JSON.stringify({ organization: setup.organization })]);
      const heldSteps = Effect.gen(function* () {
        for (const ofWorkflow of bindingsByWorkflow(bindings.map(({ binding }) => binding))) {
          yield* convex(["run", `${WORKFLOW_FUNCTIONS_MODULE}:bindResources`, yield* encodeWorkflowBindings(ofWorkflow)]);
        }
        // Organizations opt in by exporting the complete migration API. Older organizations still register normally.
        // Apply the manifest's bindings first so the migration can move bindings that still name a replaced connector.
        if (requiredMoveExports.every(exportsInternal)) yield* moveConnections({ organization: setup.organization, access: deploymentAccess });
        yield* convex(["run", `${WORKFLOW_FUNCTIONS_MODULE}:register`, "{}"]);
      });
      if (!prepares) {
        yield* Effect.asVoid(heldSteps);
      } else {
        const activate = convex(["run", "computeLauncher:prepare", JSON.stringify({ organization: setup.organization, activate: true })]);
        // Every failure switches starts back on. Each workflow's bindings and grants are written in one transaction, so
        // each workflow is wholly on its old bindings or wholly on its new ones, whichever call failed, committed or not;
        // the migration commits whole too. The platform starts no machine for a workflow whose registered graph differs
        // from the code this deploy pushed, and one whose graph is the same may run on either set of bindings, as an
        // owner's rebind lets it at any time.
        yield* pipe(
          heldSteps,
          Effect.onError(() =>
            pipe(
              activate,
              Effect.catch(() =>
                Effect.logError(
                  "This deploy failed after holding compute starts, and switching them back on failed too; the next deploy that completes switches them on",
                ),
              ),
            ),
          ),
        );
        yield* activate;
      }
      const computeLauncherModule = Option.match(setup.maybeComputeLauncher, {
        onNone: () => COMPUTE_LAUNCHER_MODULE,
        onSome: (launcher) => launcher.module,
      });
      const readback = yield* runPostDeployReadback({
        runConvex: (args) => convex(args),
        connectors: setup.connectors,
        workflows: setup.workflows,
        maybeComputeLauncher: setup.maybeComputeLauncher,
        hasConnectorReadbackAction: exportsInternal({ identifier: "connectors.js:readback", functionType: "Action" }),
        hasWorkflowModuleExports: functions.some((fn) => fn.identifier.startsWith(`${WORKFLOW_FUNCTIONS_MODULE}.js:`)),
        hasWorkflowQuery: exportsInternal({ identifier: `${WORKFLOW_FUNCTIONS_MODULE}.js:workflow`, functionType: "Query" }),
        hasWorkflowBudgetsQuery: exportsInternal({ identifier: `${WORKFLOW_FUNCTIONS_MODULE}.js:budgets`, functionType: "Query" }),
        hasComputeLauncherReadbackQuery: exportsInternal({ identifier: `${computeLauncherModule}.js:readback`, functionType: "Query" }),
      });
      if (readback.connectors > 0 || readback.workflows > 0 || readback.computeLauncher) {
        const launcher = readback.computeLauncher ? " and compute launcher readiness" : "";
        yield* Effect.logInfo(`Post-deploy readback verified ${readback.connectors} connector mount(s), ${readback.workflows} workflow(s)${launcher}.`);
      }
      yield* Effect.gen(() => pendingHandoff.markOrganizationDeployed({ organization: setup.organization }));
    });
    yield* pipe(
      deploy,
      Effect.mapError((cause) => new DeployFailed({ url: target.url, cause })),
    );
  }
}
