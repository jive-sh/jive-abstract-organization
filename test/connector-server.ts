import {
  actionGeneric,
  componentsGeneric,
  defineSchema,
  httpRouter,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type GenericSchema,
} from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array, Option, Predicate, Record } from "effect";
import type { ConnectorConnectDeclaration } from "jive-abstract-connector";
import { githubIdentity } from "jive-connector-github";
import { CI_CALLER_PATH, CI_HTTP_DEFAULTS, CI_SESSION_PATH, installCiHttp } from "../app/ci-gate/http";
import { CI_DISCOVER_PATH, CI_ON_PATH, connectorCliTables } from "../app/connectors/cli-tables";
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions";
import type { InstalledConnector } from "../app/connectors/inventory";
import { repositoryAccountFunctions, repositoryAccountTables } from "../app/connectors/repository-accounts";
import { resourceTables } from "@jive-sh/workflow-platform";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { createTeamPolicy, teamFunctions, teamTables } from "../app/teams/index";
import { ORGANIZATION, NULL, owner, member } from "./callers";
import { PLAIN } from "./github-pipeline";
import { isTestSyncedCaller, seedSyncedCallerToken } from "./synced-session-fixture";

/**
 * An organization's server as the command line and CI jobs reach it: the organization's own functions over its tables,
 * and connectors that are components made here, which answer what a test says and record what they are asked to change.
 */
const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const keys = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"]);
const KEY = { alg: "RS256", kid: "ci-key-1" };
export const PIPELINE_KEYS = `data:application/json,${encodeURIComponent(JSON.stringify({ keys: [{ ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), ...KEY, use: "sig" }] }))}`;
const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** A job's token as GitHub Actions signs it for this organization. */
export const tokenOf = async ({ issuer, subject, ...claims }: Record<string, unknown> & { issuer: string; subject: string }): Promise<string> => {
  const unsigned = `${encoded({ ...KEY, typ: "JWT" })}.${encoded({ ...claims, iss: issuer, sub: subject, aud: `jive-organization:${ORGANIZATION}`, exp: Math.floor(Date.now() / 1000) + 300 })}`;
  return `${unsigned}.${Buffer.from(await crypto.subtle.sign(RSA.name, keys.privateKey, new TextEncoder().encode(unsigned))).toString("base64url")}`;
};

export const DEVICE_CODE: ConnectorConnectDeclaration = { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] };
export const CREDENTIAL: ConnectorConnectDeclaration = { inputs: [], steps: [{ kind: "done" }] };
export const REDIRECT: ConnectorConnectDeclaration = { inputs: [], steps: [{ kind: "oauth-pkce" }, { kind: "done" }] };
const accountConnector = (mount: string, system: string, name: string, declaration: ConnectorConnectDeclaration): InstalledConnector => ({
  ...PLAIN,
  mount,
  identity: { system, name, reach: "account", passkeySites: [], signIn: { _tag: "Offered", declaration } },
});
export const GITHUB: InstalledConnector = { ...PLAIN, mount: "github", identity: githubIdentity, requestedResources: true };
export const MAPLE: InstalledConnector = { ...accountConnector("observabilityMaple", "maple", "Maple", DEVICE_CODE), requestedResources: true };
export const DATADOG = accountConnector("observabilityDatadog", "datadog", "Datadog", CREDENTIAL);
export const JIRA = accountConnector("taskBoardJira", "jira", "Jira", REDIRECT);

export const resourceType = (name: string, module: string, operations: ReadonlyArray<object> = []) => ({
  name,
  module,
  label: `${name}s`,
  description: `Every ${name}`,
  permissions: ["read", "write"],
  requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
  spec: { type: "object", value: {} },
  resource: { type: "object", value: {} },
  changes: { type: "object", value: {} },
  parent: { type: "object", value: {} },
  operations: [...operations],
});
const INGEST = {
  name: "ingestBatch",
  requires: "write",
  authorizeAt: "createdIn",
  idArguments: [],
  args: { id: { fieldType: { type: "string" }, optional: false } },
  returns: { type: "object", value: {} },
};
const provided = (provider: string, resourceTypes: ReadonlyArray<ReturnType<typeof resourceType>>): Connector => ({
  types: resourceTypes.map(({ name, permissions }) => ({ provider, type: name, permissions })),
  maybeSchema: Option.some(() => [{ provider, resourceTypes }]),
  maybeOptions: Option.none(),
  maybeResolve: Option.none(),
  accounts: [],
  answer: { status: "done" },
  signIn: SIGN_IN,
  disconnect: { status: "disconnected" },
});

export interface Connector {
  readonly types: ReadonlyArray<
    | { readonly provider: string; readonly type: string }
    | {
        readonly provider: string;
        readonly type: string;
        readonly permissions: ReadonlyArray<string>;
      }
  >;
  /** What it answers to `connection.schema`: none for a connector that has no such function. */
  readonly maybeSchema: Option.Option<() => unknown>;
  /** What it answers to `connection.options`: none for a connector that has no such function. */
  readonly maybeOptions: Option.Option<() => unknown>;
  /** What its resource modules answer to `resolve({ connection, organization, name })`: none when not exported. */
  readonly maybeResolve: Option.Option<(args: Readonly<Record<string, unknown>>) => unknown>;
  /** The organization's accounts, as `connection.forOrganization` lists them. */
  readonly accounts: ReadonlyArray<object>;
  /** What every function of its resource types answers. */
  readonly answer: unknown;
  readonly signIn: SignIn;
  /** What it answers when an account is disconnected. */
  readonly disconnect: object;
}
/** What a connector answers while a person signs in to it. An account that connects is listed from then on. */
interface SignIn {
  readonly connect: object;
  readonly start: object;
  readonly poll: object;
  readonly present: object;
  /** Lets it take another account: none for a connector that has no such function. */
  readonly maybeActivate: Option.Option<() => unknown>;
}
export const STARTED = {
  status: "started",
  requestId: "req-1",
  verificationUrl: "https://auth.example.test/device",
  userCode: "ABCD",
  expiresAt: 1_900_000_000_000,
  pollAfterMs: 5000,
};
const SIGN_IN: SignIn = {
  connect: { status: "connected", connection: "new", account: { id: "id-new", name: "name-new" } },
  start: STARTED,
  poll: { status: "connected", account: "approved", connectionId: "new" },
  present: STARTED,
  maybeActivate: Option.none(),
};
const OBSERVABILITY = provided("observability", [resourceType("monitor", "monitors"), resourceType("metric", "metrics", [INGEST])]);
/** An account as its connector lists it. */
export const account = (connection: string) => ({ connection, account: { id: `id-${connection}`, name: `name-${connection}` }, expiresAt: NULL });

type Settings = Omit<Parameters<typeof connectorFunctions>[0], "organization" | "installed" | "components">;
export interface Server {
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly settings: Settings;
  readonly connectors: Readonly<Record<"github" | "observabilityMaple" | "observabilityDatadog" | "taskBoardJira", Connector>>;
  /** The organization's `dependencies` functions, which add a package: none for an organization without them. */
  readonly maybeDependencies: Option.Option<{ readonly additions: unknown; readonly add: unknown }>;
  /**
   * The connectors whose repositories can keep different accounts, for an organization that runs its own
   * `repositoryAccounts` over its own tables: none for one whose settings answer for them, or that keeps none.
   */
  readonly maybeAdditionalAccountMounts: Option.Option<ReadonlyArray<string>>;
  /** The rows the organization's tables hold to begin with, or none for a schema without those tables. */
  readonly maybeRows: Option.Option<Rows>;
}
interface Rows {
  readonly connectorConnectionAliases: ReadonlyArray<object>;
  readonly connectorProviderDefaults: ReadonlyArray<object>;
  readonly connectorRepositoryBindings: ReadonlyArray<object>;
  /** What each resource a workflow declares is bound to. */
  readonly resourceBindings: ReadonlyArray<object>;
  /** The device sign-ins that haven't ended. */
  readonly connectorPendingConnects: ReadonlyArray<object>;
}
export const NO_ROWS: Rows = {
  connectorConnectionAliases: [],
  connectorProviderDefaults: [],
  connectorRepositoryBindings: [],
  resourceBindings: [],
  connectorPendingConnects: [],
};
export const SERVER: Server = {
  installed: [GITHUB, MAPLE, DATADOG],
  settings: CONNECTOR_DEFAULTS,
  connectors: {
    github: { ...provided("git-host", [resourceType("repository", "repositories")]), accounts: [account("gh-1")] },
    observabilityMaple: { ...OBSERVABILITY, accounts: [account("m-1"), account("m-2")] },
    observabilityDatadog: { ...OBSERVABILITY, accounts: [account("dd-1")] },
    taskBoardJira: provided("task-board", [resourceType("board", "boards")]),
  },
  maybeDependencies: Option.none(),
  maybeAdditionalAccountMounts: Option.none(),
  maybeRows: Option.some(NO_ROWS),
};
/** The name the organization gave a connection when it was connected. */
export const alias = (connector: InstalledConnector, name: string, connection: string) => ({
  organization: ORGANIZATION,
  connector: connector.identity.system,
  mount: connector.mount,
  alias: name,
  connectionId: `${connector.mount}:${connection}`,
  createdAt: 0,
});
export const chosenDefault = (provider: string, connectionId: string) => ({ organization: ORGANIZATION, provider, connectionId, updatedAt: 0 });

export interface Call {
  readonly mount: string;
  readonly name: string;
  readonly args: unknown;
}
const RESOURCE_MODULES = ["repositories", "monitors", "metrics", "boards"];
const isTable = (name: string): name is keyof Rows => Predicate.hasProperty(NO_ROWS, name);

export const start = async (server: Server) => {
  const calls: Array<Call> = [];
  /** Each time a connector's component listed the organization's accounts. */
  const reads: Array<Call> = [];
  const maybeAccounts = Option.map(server.maybeAdditionalAccountMounts, (additionalAccountMounts) =>
    repositoryAccountFunctions({
      organization: ORGANIZATION,
      installed: server.installed,
      components: componentsGeneric(),
      module: "repositoryAccounts",
      additionalAccountMounts,
    }),
  );
  const functions = connectorFunctions({
    ...server.settings,
    ...Option.match(maybeAccounts, { onNone: () => ({}), onSome: (accounts) => ({ maybeRepositoryAccounts: Option.some(accounts) }) }),
    organization: ORGANIZATION,
    installed: server.installed,
    components: componentsGeneric(),
  });
  const routes = httpRouter();
  installCiHttp(routes, {
    ...CI_HTTP_DEFAULTS,
    organization: ORGANIZATION,
    installed: server.installed,
    operations: functions.ci,
    maybePipelineJwks: Option.some(PIPELINE_KEYS),
  });
  const tables: GenericSchema = {
    ...sessionSyncTables,
    ...teamTables,
    ...(Option.isSome(server.maybeRows) ? { ...connectorCliTables, ...resourceTables } : {}),
    ...(Option.isSome(maybeAccounts) ? repositoryAccountTables : {}),
  };
  const app = convexTest(defineSchema(tables), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/connectors.ts": () => Promise.resolve(functions),
    "./convex/sessionSync.ts": () => Promise.resolve(sessionSyncFunctions({ organization: ORGANIZATION })),
    "./convex/teams.ts": () =>
      Promise.resolve(
        teamFunctions({
          organization: ORGANIZATION,
          policy: Option.getOrElse(server.settings.maybeTeams, () => createTeamPolicy(ORGANIZATION, [])),
        }),
      ),
    "./convex/http.ts": () => Promise.resolve({ default: routes }),
    ...Option.match(maybeAccounts, {
      onNone: () => ({}),
      onSome: (accounts) => ({ "./convex/repositoryAccounts.ts": () => Promise.resolve(accounts) }),
    }),
    ...Record.getSomes({
      "./convex/dependencies.ts": Option.map(
        server.maybeDependencies,
        ({ additions, add }) =>
          () =>
            Promise.resolve({
              additions: queryGeneric({
                args: { sessionToken: v.string() },
                handler: () => additions,
              }),
              add: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
                calls.push({
                  mount: "dependencies",
                  name: "add",
                  args: { package: args["package"] },
                });
                return add;
              }),
            }),
      ),
    }),
  });
  for (const [mount, connector] of Object.entries(server.connectors)) {
    if (!server.installed.some((one) => one.mount === mount)) continue;
    const ended = new Set<unknown>();
    const added: Array<object> = [];
    const { signIn } = connector;
    const recording =
      (name: string, answer: (args: Readonly<Record<string, unknown>>) => unknown) => (_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
        calls.push({ mount, name, args });
        return answer(args);
      };
    const answering = (name: string, maybeAnswer: Option.Option<() => unknown>) =>
      Object.fromEntries(Array.fromOption(maybeAnswer).map((handler) => [name, queryGeneric({ args: {}, handler })]));
    app.registerComponent(mount, defineSchema({}), {
      [`./${mount}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${mount}/connection.ts`]: () =>
        Promise.resolve({
          types: queryGeneric({ args: {}, handler: () => [...connector.types] }),
          ...answering("schema", connector.maybeSchema),
          ...answering("options", connector.maybeOptions),
          forOrganization: queryGeneric((_ctx, { organization }: { readonly organization: string }) => {
            reads.push({ mount, name: "connection.forOrganization", args: { organization } });
            return organization === ORGANIZATION
              ? [...connector.accounts, ...added].filter((one) => Predicate.hasProperty(one, "connection") && !ended.has(one.connection))
              : [];
          }),
          allow: mutationGeneric(recording("allow", () => NULL)),
          ...Object.fromEntries(
            Array.fromOption(signIn.maybeActivate).map((activate) => [
              "activateAdditionalAccounts",
              mutationGeneric(recording("activateAdditionalAccounts", activate)),
            ]),
          ),
          connect: actionGeneric(
            recording("connect", () => {
              if (Predicate.hasProperty(signIn.connect, "connection")) added.push(account("new"));
              return signIn.connect;
            }),
          ),
          disconnect: actionGeneric(
            recording("disconnect", ({ connection }) => {
              if (Predicate.hasProperty(connector.disconnect, "status") && connector.disconnect.status === "disconnected") ended.add(connection);
              return connector.disconnect;
            }),
          ),
          issue: actionGeneric(recording("issue", () => ({ status: "issued", credential: "one-use" }))),
        }),
      [`./${mount}/deviceSignIn.ts`]: () =>
        Promise.resolve({
          start: actionGeneric(recording("start", () => signIn.start)),
          poll: actionGeneric(
            recording("poll", () => {
              if (Predicate.hasProperty(signIn.poll, "connectionId") && signIn.poll.connectionId === "new") added.push(account("new"));
              return signIn.poll;
            }),
          ),
          present: queryGeneric(recording("present", () => signIn.present)),
          diagnostics: queryGeneric(recording("diagnostics", () => ["one attempt"])),
        }),
      ...Object.fromEntries(
        RESOURCE_MODULES.map((module) => [
          `./${mount}/${module}.ts`,
          () =>
            Promise.resolve({
              ...Object.fromEntries(
                ["create", "get", "list", "update", "remove", "ingestBatch", "setup"].map((name) => [
                  name,
                  actionGeneric(recording(`${module}.${name}`, () => connector.answer)),
                ]),
              ),
              ...Object.fromEntries(
                Array.fromOption(connector.maybeResolve).map((handler) => ["resolve", actionGeneric(recording(`${module}.resolve`, handler))]),
              ),
            }),
        ]),
      ),
    });
  }
  if (Option.isSome(server.maybeRows)) {
    const rows = server.maybeRows.value;
    await app.run(async ({ db }) => {
      for (const table of Object.keys(rows).filter(isTable)) for (const row of rows[table]) await db.insert(table, { ...row });
    });
  }
  /** The functions as one caller reaches them: with their synced session or pipeline token, or with none. */
  const as = (maybeIdentity: Option.Option<object>) => {
    const ci = async (path: string, args: object) => {
      const identity = Option.getOrThrow(maybeIdentity);
      if (!("issuer" in identity && typeof identity.issuer === "string" && "subject" in identity && typeof identity.subject === "string"))
        return refusal("No pipeline job.");
      const token = await tokenOf({
        ...identity,
        issuer: identity.issuer,
        subject: identity.subject,
      });
      const response = await app.fetch(path, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(args),
      });
      return response.json();
    };
    const isJob = Option.exists(maybeIdentity, (one) => "repository_id" in one);
    const resolveCall = async (args: object) => {
      if (Option.isSome(maybeIdentity) && isTestSyncedCaller(maybeIdentity.value)) {
        const sessionToken = await seedSyncedCallerToken(app.run.bind(app), maybeIdentity.value, ORGANIZATION);
        return { caller: app, args: { ...args, sessionToken } };
      }
      return {
        caller: Option.match(maybeIdentity, {
          onNone: () => app,
          onSome: (identity) => app.withIdentity(identity),
        }),
        args: { ...args, sessionToken: "invalid" },
      };
    };
    return {
      discover: async (): Promise<unknown> => {
        if (isJob) return ci(CI_DISCOVER_PATH, {});
        const { caller, args } = await resolveCall({});
        return caller.query(makeFunctionReference<"query">("connectors:discover"), args);
      },
      change: async (name: "setProviderDefault" | "clearProviderDefault" | "setBinding" | "removeBinding", args: object): Promise<unknown> => {
        const { caller, args: withAuth } = await resolveCall(args);
        return caller.mutation(makeFunctionReference<"mutation">(`connectors:${name}`), withAuth);
      },
      act: async (name: "connect" | "pollConnect" | "disconnect" | "on", args: object): Promise<unknown> => {
        if (isJob && name === "on") return ci(CI_ON_PATH, args);
        const { caller, args: withAuth } = await resolveCall(args);
        return caller.action(makeFunctionReference<"action">(`connectors:${name}`), withAuth);
      },
      exchangeCiSession: async (): Promise<unknown> => ci(CI_SESSION_PATH, {}),
      ciCaller: async (): Promise<unknown> => ci(CI_CALLER_PATH, {}),
    };
  };
  /** The rows of one table, without what Convex adds and when they were written. */
  const rowsOf = async (table: keyof Rows): Promise<ReadonlyArray<unknown>> =>
    (await app.run(({ db }) => db.query(table).withIndex("by_creation_time").take(256))).map((row: Readonly<Record<string, unknown>>) =>
      Object.fromEntries(Object.entries(row).filter(([name]) => !["_id", "_creationTime", "createdAt", "updatedAt"].includes(name))),
    );
  return { functions, app, calls, reads, rowsOf, as, owner: as(Option.some(owner)), member: as(Option.some(member)) };
};
export const refusal = (reason: string) => ({ status: "refused", reason });
