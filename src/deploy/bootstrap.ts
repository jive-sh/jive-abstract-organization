import { makeFunctionReference } from "convex/server";
import { Effect, FileSystem, Option, Path, Redacted, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { buildOrganization, hasDeclarativeEntrypoint } from "../build/build-organization";
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE, ORGANIZATION_DEPLOY_KEY_VARIABLE } from "../shared/organization-ci";
import { SESSION_SYNC_SECRET_VARIABLE } from "../shared/session-sync";
import { SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE } from "../shared/source-repository";
import { writeBootstrapTemplate } from "./bootstrap-template";
import { runCommand } from "./command";
import { adminClient, CONNECTION_KEY_VARIABLE, convexCommand, newConnectionKey, pushConvex, type DeploymentTarget } from "./convex-deployer";

const BootstrapIdentity = "jiveBootstrap:organization";
const BootstrapIdentifier = "jiveBootstrap.js:organization";
const FunctionSpec = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    functions: Schema.Array(Schema.Struct({ identifier: Schema.OptionFromOptionalKey(Schema.String) })),
  }),
);
const ComponentPaths = Schema.Array(Schema.Struct({ path: Schema.String }));

/** Accept only credentials for the single deployment the worker was asked to initialize. */
export const bootstrapTarget = (input: {
  readonly maybeHosting: Option.Option<string>;
  readonly maybeUrl: Option.Option<string>;
  readonly maybeOrganization: Option.Option<string>;
  readonly maybeDeployKey: Option.Option<string>;
  readonly maybeAdminKey: Option.Option<string>;
}): Effect.Effect<{ readonly organization: string; readonly target: DeploymentTarget }, Error> =>
  Effect.gen(function* () {
    const maybeOrganization = Option.filter(input.maybeOrganization, (name) => /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(name));
    if (Option.isNone(maybeOrganization)) {
      return yield* Effect.fail(new Error("Expected an organization name of 3 to 64 lowercase letters, digits and inner hyphens."));
    }
    const url = yield* Effect.try({
      try: () => new URL(Option.getOrThrow(input.maybeUrl)),
      catch: () => new Error("Expected a Convex deployment URL."),
    });
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/" ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    ) {
      return yield* Effect.fail(new Error("Expected a Convex HTTPS origin or a loopback HTTP origin."));
    }
    const organization = maybeOrganization.value;
    const maybeDeployKey = Option.filter(input.maybeDeployKey, (key) => /^(prod|dev):[a-z0-9-]+\|\S+$/.test(key));
    if (Option.contains(input.maybeHosting, "managed") && Option.isNone(input.maybeAdminKey) && Option.isSome(maybeDeployKey)) {
      return { organization, target: { hosting: "managed", url: url.origin, deployKey: Redacted.make(maybeDeployKey.value) } };
    }
    const maybeAdminKey = Option.filter(input.maybeAdminKey, (key) => key.trim() !== "");
    if (Option.contains(input.maybeHosting, "self-hosted") && Option.isNone(input.maybeDeployKey) && Option.isSome(maybeAdminKey)) {
      return { organization, target: { hosting: "selfHosted", url: url.origin, adminKey: Redacted.make(maybeAdminKey.value) } };
    }
    return yield* Effect.fail(
      new Error("Expected a deployment-scoped CONVEX_DEPLOY_KEY for managed hosting or CONVEX_SELF_HOSTED_ADMIN_KEY for self-hosted hosting."),
    );
  });

interface BootstrapOrganizationBaseInput {
  readonly abstractDirectory: string;
  readonly organization: string;
  readonly target: DeploymentTarget;
  readonly base: { readonly PATH: string; readonly HOME: string };
}

interface BootstrapOrganizationSessionSyncInput {
  readonly maybeSessionSyncSecret: Option.Option<Redacted.Redacted<string>>;
  readonly maybeCreatorAccountId: Option.Option<string>;
}

interface BootstrapOrganizationKeylessInput {
  readonly maybeOrganizationDeployKey: Option.Option<Redacted.Redacted<string>>;
  readonly maybeSourceRepositoryId: Option.Option<string>;
  readonly maybeGithubOwnerId: Option.Option<string>;
}

export type BootstrapOrganizationInput =
  | BootstrapOrganizationBaseInput
  | (BootstrapOrganizationBaseInput & BootstrapOrganizationSessionSyncInput)
  | (BootstrapOrganizationBaseInput & BootstrapOrganizationKeylessInput)
  | (BootstrapOrganizationBaseInput & BootstrapOrganizationSessionSyncInput & BootstrapOrganizationKeylessInput);

const nonEmptyTrimmed = (maybeValue: Option.Option<string>): Option.Option<string> =>
  Option.filter(
    Option.map(maybeValue, (value) => value.trim()),
    (value) => value !== "",
  );

export const bootstrapOrganization = Effect.fn(function* (input: BootstrapOrganizationInput) {
  const maybeOrgDeployKey = "maybeOrganizationDeployKey" in input ? input.maybeOrganizationDeployKey : Option.none<Redacted.Redacted<string>>();
  const maybeSourceRepositoryId = nonEmptyTrimmed("maybeSourceRepositoryId" in input ? input.maybeSourceRepositoryId : Option.none<string>());
  const maybeGithubOwnerId = nonEmptyTrimmed("maybeGithubOwnerId" in input ? input.maybeGithubOwnerId : Option.none<string>());
  if (Option.isSome(maybeSourceRepositoryId) && !/^[0-9]+$/.test(maybeSourceRepositoryId.value)) {
    return yield* Effect.fail(new Error(`Expected a numeric GitHub repository ID for ${SOURCE_REPOSITORY_ID_VARIABLE}.`));
  }
  if (Option.isSome(maybeGithubOwnerId) && !/^[0-9]+$/.test(maybeGithubOwnerId.value)) {
    return yield* Effect.fail(new Error(`Expected a numeric GitHub owner ID for ${GITHUB_OWNER_ID_VARIABLE}.`));
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "jive-organization-bootstrap-" });
  yield* writeBootstrapTemplate({ abstractDirectory: input.abstractDirectory, destination: cwd, organization: input.organization });
  yield* runCommand({
    spawner,
    command: "bun",
    args: ["install", "--ignore-scripts"],
    cwd,
    env: input.base,
    stdoutMayBeShown: false,
    maybeStdin: Option.none(),
  }).pipe(Effect.mapError(() => new Error("Could not install the rendered organization template's dependencies.")));

  const isDeclarative = hasDeclarativeEntrypoint(cwd);
  if (isDeclarative) {
    yield* buildOrganization({
      spawner,
      root: cwd,
      env: input.base,
      maybeExpectedName: Option.some(input.organization),
    }).pipe(Effect.mapError((cause) => new Error(`Could not build the rendered organization template: ${cause.message}`)));
  }

  // This internal query is installed atomically with the app. A retry can tell whose app was pushed even when
  // the first worker lost its response. The regular repository deploy removes it along with the bootstrap source.
  const convexFunctionsDir = isDeclarative ? path.join(cwd, "dist", "convex") : path.join(cwd, "src", "convex");
  yield* fs.writeFileString(
    path.join(convexFunctionsDir, "jiveBootstrap.ts"),
    [
      'import { internalQueryGeneric } from "convex/server"',
      'import { organization as name } from "./organization"',
      "export const organization = internalQueryGeneric({ args: {}, handler: () => name })",
      "",
    ].join("\n"),
    { flag: "wx" },
  );

  const home = path.join(cwd, ".bootstrap-home");
  yield* fs.makeDirectory(home);
  const convex = convexCommand({ spawner, cwd, convex: path.join(cwd, "node_modules", ".bin", "convex"), base: { ...input.base, HOME: home } }, input.target);
  // Child diagnostics may echo credentials even when passed through the environment or stdin.
  const command = (args: ReadonlyArray<string>, description: string, maybeSecret: Option.Option<Redacted.Redacted<string>> = Option.none()) =>
    convex(args, maybeSecret).pipe(Effect.mapError(() => new Error(description)));

  const spec = yield* command(["function-spec"], "Could not inspect the Convex deployment's functions.").pipe(
    Effect.flatMap(({ stdout }) => Schema.decodeUnknownEffect(FunctionSpec)(stdout)),
    Effect.mapError(() => new Error("Could not read the Convex deployment's function spec.")),
  );
  if (input.target.hosting === "managed" && spec.url.replace(/\/$/, "") !== input.target.url) {
    return yield* Effect.fail(new Error("The managed deploy key selects a different Convex deployment."));
  }
  if (spec.functions.some(({ identifier }) => Option.contains(identifier, BootstrapIdentifier))) {
    const { stdout } = yield* command(["run", BootstrapIdentity, "{}"], "Could not verify the existing bootstrap.");
    if (stdout.trim() === JSON.stringify(input.organization)) return "already-bootstrapped" as const;
  }
  const occupied = new Error("The Convex deployment already contains an app or organization.");
  if (spec.functions.length !== 0) return yield* Effect.fail(occupied);
  const { stdout: tables } = yield* command(["data"], "Could not inspect the Convex deployment's tables.");
  const targetKey = input.target.hosting === "managed" ? input.target.deployKey : input.target.adminKey;
  const components = yield* Effect.tryPromise(() =>
    adminClient({ url: input.target.url, key: targetKey }).query(makeFunctionReference<"query">("_system/frontend/components:list"), {}),
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ComponentPaths)),
    Effect.mapError(() => new Error("Could not inspect the Convex deployment's components.")),
  );
  if (tables.trim() !== "" || components.some(({ path }) => path !== "")) return yield* Effect.fail(occupied);
  const { stdout: names } = yield* command(["env", "list", "--names-only"], "Could not list Convex environment variable names.");
  const variables = new Set(names.split(/\s+/));
  if (
    [GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE, SOURCE_REPOSITORY_VARIABLE, SOURCE_REPOSITORY_ID_VARIABLE, ORGANIZATION_DEPLOY_KEY_VARIABLE].some(
      (name) => variables.has(name),
    )
  ) {
    return yield* Effect.fail(occupied);
  }

  if (!variables.has(CONNECTION_KEY_VARIABLE)) {
    yield* command(["env", "set", CONNECTION_KEY_VARIABLE], "Could not initialize the Convex connection key.", Option.some(newConnectionKey()));
  }
  const maybeSyncSecret = "maybeSessionSyncSecret" in input ? input.maybeSessionSyncSecret : Option.none<Redacted.Redacted<string>>();
  if (Option.isSome(maybeSyncSecret)) {
    yield* command(["env", "set", SESSION_SYNC_SECRET_VARIABLE], "Could not configure the Convex session sync secret.", Option.some(maybeSyncSecret.value));
  }
  if (Option.isSome(maybeOrgDeployKey)) {
    yield* command(
      ["env", "set", ORGANIZATION_DEPLOY_KEY_VARIABLE],
      "Could not configure the Convex organization deploy key.",
      Option.some(maybeOrgDeployKey.value),
    );
  }
  if (Option.isSome(maybeGithubOwnerId)) {
    yield* command(
      ["env", "set", GITHUB_OWNER_ID_VARIABLE],
      "Could not configure the Convex GitHub owner ID.",
      Option.some(Redacted.make(maybeGithubOwnerId.value)),
    );
  }
  if (Option.isSome(maybeSourceRepositoryId)) {
    yield* command(
      ["env", "set", SOURCE_REPOSITORY_ID_VARIABLE],
      "Could not configure the Convex source repository ID.",
      Option.some(Redacted.make(maybeSourceRepositoryId.value)),
    );
  }
  yield* pushConvex(convex).pipe(Effect.mapError(() => new Error("Could not push the default organization template to Convex.")));
  const maybeCreator = Option.filter("maybeCreatorAccountId" in input ? input.maybeCreatorAccountId : Option.none<string>(), (id) => id.trim() !== "");
  if (Option.isSome(maybeCreator)) {
    yield* command(
      ["run", "teams:bootstrapAdmin", JSON.stringify({ account: maybeCreator.value.trim() })],
      "Could not bootstrap the initial organization admin team membership.",
    );
  }
  return "bootstrapped" as const;
}, Effect.scoped);
