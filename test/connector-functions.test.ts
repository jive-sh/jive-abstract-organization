import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  actionGeneric,
  componentsGeneric,
  defineApp,
  defineComponent,
  defineSchema,
  httpRouter,
  getFunctionName,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
} from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array as Arr, Option, pipe, Predicate, Record as Rec, Schema } from "effect";
import { openCredential } from "jive-abstract-connector";
import * as appIndex from "../app/index";
import { GITHUB_OWNER_ID_VARIABLE } from "../app/ci-gate/claims";
import { CI_HTTP_DEFAULTS, installCiHttp } from "../app/ci-gate/http";
import { computeFunctions } from "../app/compute/functions";
import { workerReportPath } from "@jive-sh/workflow-platform";
import { connectorCliTables } from "../app/connectors/cli-tables";
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions";
import { connectorAppEnv, installConnectors, type ConnectorEnvManifest } from "../app/connectors/install";
import type { InstalledConnector } from "../app/connectors/inventory";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { createTeamPolicy, teamFunctions, teamTables } from "../app/teams/index";
import { NULL } from "./callers";
import { GITHUB_ACTIONS_ISSUER, GITHUB_PIPELINE, PLAIN, WITH_GITHUB } from "./github-pipeline";
import { SYNCED_CALLER_DEFAULTS, isTestSyncedCaller, seedSyncedCallerToken, syncedCaller } from "./synced-session-fixture";

/**
 * The organization's connector functions as Convex runs them, over registered connector components that record each
 * call made to them. What a connector itself checks (a holder's grant, the reach, sealing) is its own and tested there,
 * and on a real backend in `integration-connectors`.
 */
const ORGANIZATION = "jive-sh";
const OWNER = "1001";
const job = {
  issuer: GITHUB_ACTIONS_ISSUER,
  subject: "repo:jive-sh/site:environment:Production",
  repository_id: "42",
  repository_owner_id: OWNER,
  repository: "jive-sh/site",
  workflow_ref: "jive-sh/site/.github/workflows/pipeline.yml@refs/heads/main",
  job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/heads/main",
  event_name: "push",
  runner_environment: "github-hosted",
  environment: "Production",
  iat: Math.floor(Date.now() / 1000),
};
const owner = syncedCaller({
  ...SYNCED_CALLER_DEFAULTS,
  accountId: "account-7",
  organization: ORGANIZATION,
  isAdmin: true,
});
const member = syncedCaller({
  ...SYNCED_CALLER_DEFAULTS,
  accountId: "account-member",
  organization: ORGANIZATION,
  isAdmin: false,
});

const isKeyPair = (value: unknown): value is CryptoKeyPair => Predicate.isObject(value) && "publicKey" in value && "privateKey" in value;

const rsa = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const generatedKeys = await crypto.subtle.generateKey(rsa, true, ["sign", "verify"]);
if (!isKeyPair(generatedKeys)) throw new Error("expected an RSA key pair");
const githubJwk = { ...(await crypto.subtle.exportKey("jwk", generatedKeys.publicKey)), kid: "fixture", alg: "RS256", use: "sig" };
const githubJwks = `data:application/json,${encodeURIComponent(JSON.stringify({ keys: [githubJwk] }))}`;
const signJobToken = async (claims: Record<string, unknown> = {}): Promise<string> => {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: GITHUB_ACTIONS_ISSUER,
    aud: `jive-organization:${ORGANIZATION}`,
    sub: job.subject,
    repository_id: job.repository_id,
    repository_owner_id: job.repository_owner_id,
    repository: job.repository,
    workflow_ref: job.workflow_ref,
    job_workflow_ref: job.job_workflow_ref,
    ref: job.ref,
    event_name: job.event_name,
    runner_environment: job.runner_environment,
    environment: job.environment,
    iat: now - 10,
    nbf: now - 10,
    exp: now + 300,
    ...claims,
  };
  const unsigned = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "fixture" })).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", generatedKeys.privateKey, new TextEncoder().encode(unsigned));
  return `${unsigned}.${Buffer.from(new Uint8Array(signature)).toString("base64url")}`;
};

const Refused = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String });
const decodeRefused = Schema.decodeUnknownSync(Refused);
const Sealed = Schema.Struct({
  status: Schema.Literal("sealed"),
  sealed: Schema.String,
  keyVersion: Schema.Number,
  organization: Schema.String,
  system: Schema.String,
});
const decodeSealed = Schema.decodeUnknownSync(Sealed);

const isFlag = (fn: unknown, flag: "isInternal" | "isPublic" | "isAction"): boolean =>
  (Predicate.isObject(fn) || typeof fn === "function") && Reflect.get(fn, flag) === true;

const actionRef = (name: string) => makeFunctionReference<"action", Record<string, unknown>, unknown>(name);
const queryRef = (name: string) => makeFunctionReference<"query", Record<string, unknown>, unknown>(name);

interface CallRecord {
  readonly function: string;
  readonly args: Record<string, unknown>;
}

const githubIdentityFixture = {
  system: "github",
  name: "github",
  reach: "repositoryOwner" as const,
  passkeySites: [],
  signIn: { _tag: "NotOffered" as const },
  pipelineIdentity: GITHUB_PIPELINE,
};
const installed: ReadonlyArray<InstalledConnector> = [
  { ...PLAIN, mount: "gitHostGithub", identity: githubIdentityFixture },
  {
    ...PLAIN,
    mount: "computeDigitalOcean",
    identity: { system: "digitalocean", name: "digitalocean", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } },
  },
];

const installedWithNpm: ReadonlyArray<InstalledConnector> = [
  ...installed,
  { ...PLAIN, mount: "packageRegistryNpm", identity: { system: "npm", name: "npm", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } } },
];

let calls: Array<CallRecord> = [];
let held: Record<string, Record<string, ReadonlyArray<string>>> = {};

const recordOf = (value: unknown): Record<string, unknown> => (Predicate.isObject(value) && !Array.isArray(value) ? { ...value } : {});

const registerFakeComponent = (app: ReturnType<typeof convexTest>, mount: string) => {
  const answer =
    (module: string, name: string) =>
    (_ctx: unknown, ...given: Array<unknown>) => {
      const args = recordOf(Option.getOrElse(Arr.head(given), () => ({})));
      calls.push({ function: `${mount}.${module}.${name}`, args });
      if (module === "connection" && name === "types") {
        return mount === "gitHostGithub"
          ? [{ provider: "git-host", type: "repository", permissions: ["read"] }]
          : mount === "computeDigitalOcean"
            ? [{ provider: "compute", type: "worker", permissions: ["run"] }]
            : [{ provider: "package-registry", type: "package", permissions: ["publish"] }];
      }
      if (module === "connection" && name === "forOrganization") {
        const organization = typeof args["organization"] === "string" ? args["organization"] : "";
        const list = pipe(
          Rec.get(held, mount),
          Option.flatMap((byOrg) => Rec.get(byOrg, organization)),
          Option.getOrElse((): ReadonlyArray<string> => []),
        );
        return list.map((connection) => ({ connection, account: { id: "a", name: "a" }, expiresAt: NULL }));
      }
      if (module === "connection" && name === "connect") return { status: "connected", connection: "n1", account: { id: "a", name: "a" } };
      if (module === "reports" && name === "report") return { status: args["secret"] === "right" ? "accepted" : "refused" };
      return { status: "answered" };
    };
  app.registerComponent(mount, defineSchema({}), {
    [`./${mount}/_generated/api.ts`]: () => Promise.resolve({}),
    [`./${mount}/connection.ts`]: () =>
      Promise.resolve({
        types: queryGeneric(answer("connection", "types")),
        forOrganization: queryGeneric(answer("connection", "forOrganization")),
        connect: actionGeneric(answer("connection", "connect")),
        disconnect: actionGeneric(answer("connection", "disconnect")),
        allow: mutationGeneric(answer("connection", "allow")),
        issue: actionGeneric(answer("connection", "issue")),
        importSealed: actionGeneric(answer("connection", "importSealed")),
      }),
    [`./${mount}/deviceSignIn.ts`]: () =>
      Promise.resolve({
        start: actionGeneric(answer("deviceSignIn", "start")),
      }),
    [`./${mount}/passkeyReference.ts`]: () =>
      Promise.resolve({
        configureSigner: mutationGeneric(answer("passkeyReference", "configureSigner")),
        markVerified: mutationGeneric(answer("passkeyReference", "markVerified")),
      }),
    [`./${mount}/repositories.ts`]: () =>
      Promise.resolve({
        get: actionGeneric(answer("repositories", "get")),
      }),
    [`./${mount}/sites.ts`]: () =>
      Promise.resolve({
        get: actionGeneric(answer("sites", "get")),
        publication: actionGeneric(answer("sites", "publication")),
        setup: actionGeneric(answer("sites", "setup")),
      }),
    [`./${mount}/packages.ts`]: () =>
      Promise.resolve({
        get: actionGeneric(answer("packages", "get")),
        create: actionGeneric(answer("packages", "create")),
        update: actionGeneric(answer("packages", "update")),
        setup: actionGeneric(answer("packages", "setup")),
      }),
    [`./${mount}/widgets.ts`]: () =>
      Promise.resolve({
        get: actionGeneric(answer("widgets", "get")),
        setup: actionGeneric(answer("widgets", "setup")),
      }),
    [`./${mount}/workers.ts`]: () =>
      Promise.resolve({
        create: actionGeneric(answer("workers", "create")),
        get: actionGeneric(answer("workers", "get")),
        remove: actionGeneric(answer("workers", "remove")),
      }),
    [`./${mount}/filesystems.ts`]: () =>
      Promise.resolve({
        create: actionGeneric(answer("filesystems", "create")),
        remove: actionGeneric(answer("filesystems", "remove")),
      }),
    [`./${mount}/reports.ts`]: () =>
      Promise.resolve({
        report: actionGeneric(answer("reports", "report")),
      }),
  });
};

const startServer = (input: {
  readonly connectorsList: ReadonlyArray<InstalledConnector>;
  readonly signInOf: Readonly<Record<string, (value: string) => string>>;
}) => {
  const connectors = connectorFunctions({
    ...CONNECTOR_DEFAULTS,
    organization: ORGANIZATION,
    installed: input.connectorsList,
    components: componentsGeneric(),
    signInOf: input.signInOf,
  });
  const compute = computeFunctions({
    organization: ORGANIZATION,
    installed: WITH_GITHUB,
    mount: "computeDigitalOcean",
    system: "digitalocean",
    components: componentsGeneric(),
  });
  const http = httpRouter();
  http.route({ path: compute.workerReportPath, method: "POST", handler: compute.workerReport });
  installCiHttp(http, {
    ...CI_HTTP_DEFAULTS,
    organization: ORGANIZATION,
    installed: WITH_GITHUB,
    operations: { ...connectors.ci, ...compute.ci },
    maybePipelineJwks: Option.some(githubJwks),
  });
  const app = convexTest(
    defineSchema({
      ...connectorCliTables,
      ...sessionSyncTables,
      ...teamTables,
    }),
    {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/connectors.ts": () => Promise.resolve(connectors),
      "./convex/compute.ts": () => Promise.resolve(compute),
      "./convex/sessionSync.ts": () => Promise.resolve(sessionSyncFunctions({ organization: ORGANIZATION })),
      "./convex/teams.ts": () =>
        Promise.resolve(
          teamFunctions({
            organization: ORGANIZATION,
            policy: createTeamPolicy(ORGANIZATION, []),
            connectors: [],
            components: {},
          }),
        ),
      "./convex/http.ts": () => Promise.resolve({ default: http }),
    },
  );
  for (const connector of input.connectorsList) registerFakeComponent(app, connector.mount);
  const as = (maybeIdentity: Option.Option<object>) => {
    const resolveCall = async (args: Record<string, unknown>) => {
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
      query: async (ref: Parameters<typeof app.query>[0], args: Record<string, unknown>) => {
        const resolved = await resolveCall(args);
        return resolved.caller.query(ref, resolved.args);
      },
      mutation: async (ref: Parameters<typeof app.mutation>[0], args: Record<string, unknown>) => {
        const resolved = await resolveCall(args);
        return resolved.caller.mutation(ref, resolved.args);
      },
      action: async (ref: Parameters<typeof app.action>[0], args: Record<string, unknown>) => {
        if (Option.isSome(maybeIdentity) && "repository_id" in maybeIdentity.value && typeof ref !== "function") {
          const name = getFunctionName(ref);
          if (["connectors:call", "connectors:issue", "compute:run", "compute:get", "compute:remove"].includes(name)) {
            return (await ciPost("/ci/" + name.replace(":", "/"), args, await signJobToken({ ...maybeIdentity.value }))).body;
          }
        }
        const resolved = await resolveCall(args);
        return resolved.caller.action(ref, resolved.args);
      },
    };
  };
  const ciPost = async (path: string, body: Record<string, unknown>, bearer: string) => {
    const response = await app.fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  return { app, connectors, compute, as, ciPost };
};

const toComponents = () => calls.filter(({ function: name }) => !name.endsWith(".types") && !name.endsWith(".forOrganization"));

beforeEach(() => {
  calls = [];
  process.env[GITHUB_OWNER_ID_VARIABLE] = OWNER;
  process.env["CONVEX_SITE_URL"] = "https://happy-otter-123.convex.site";
  held = {
    gitHostGithub: { [ORGANIZATION]: ["g1"], other: ["g9"] },
    computeDigitalOcean: { [ORGANIZATION]: ["d1"] },
  };
});
afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
  delete process.env["CONVEX_SITE_URL"];
});

describe("installing the organization's connectors", () => {
  const manifestOf = (environment: ReadonlyArray<string>): ConnectorEnvManifest => ({ jive: { connector: { environment } } });
  const githubManifest = manifestOf(["CONNECTION_KEY", "REQUIRE_ACCOUNT_ACTIVATION", "GITHUB_API_URL"]);
  const digitalOceanManifest = manifestOf(["CONNECTION_KEY", "WORKER_REPORT_URL", "DIGITALOCEAN_API_URL"]);

  const app = (env: Readonly<Record<string, unknown>> = {}) => {
    const used: Array<{ readonly component: string; readonly options: unknown }> = [];
    return {
      used,
      app: {
        env: { CONNECTION_KEY: "app.env.CONNECTION_KEY", ...env },
        use: (component: string, options: unknown) => used.push({ component, options }),
      },
    };
  };

  test("derives app env from connector manifests plus CONNECTION_KEY, omitting statically overridden variables unless another connector reads them", () => {
    const env = connectorAppEnv({
      gitHostGithub: { manifest: githubManifest, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },
      computeDigitalOcean: { manifest: digitalOceanManifest, env: {} },
    });
    expect(Object.keys(env).sort()).toEqual(["CONNECTION_KEY", "DIGITALOCEAN_API_URL", "GITHUB_API_URL", "WORKER_REPORT_URL"]);
    for (const validator of Object.values(env)) {
      expect(validator.isOptional).toBe("optional");
      expect(validator.kind).toBe("string");
    }

    // Even with zero connectors, CONNECTION_KEY is always declared on the app.
    expect(Object.keys(connectorAppEnv({}))).toEqual(["CONNECTION_KEY"]);

    // When one connector overrides a variable and another declares it without overriding, it stays on app.env.
    const mixed = connectorAppEnv({
      first: { manifest: manifestOf(["CONNECTION_KEY", "SHARED_FLAG"]), env: { SHARED_FLAG: "true" } },
      second: { manifest: manifestOf(["CONNECTION_KEY", "SHARED_FLAG"]), env: {} },
    });
    expect(Object.keys(mixed).sort()).toEqual(["CONNECTION_KEY", "SHARED_FLAG"]);
  });

  test("installs each listed connector under its mount with CONNECTION_KEY and only the env its own manifest declares", () => {
    const { used, app: target } = app({
      GITHUB_API_URL: "app.env.GITHUB_API_URL",
      WORKER_REPORT_URL: "app.env.WORKER_REPORT_URL",
      DIGITALOCEAN_API_URL: "app.env.DIGITALOCEAN_API_URL",
      UNRELATED_ORG_SECRET: "app.env.UNRELATED_ORG_SECRET",
    });
    installConnectors({
      app: target,
      installed,
      components: {
        gitHostGithub: { component: "github", manifest: githubManifest, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },
        computeDigitalOcean: { component: "do", manifest: digitalOceanManifest, env: {} },
      },
    });
    expect(used).toEqual([
      {
        component: "github",
        options: {
          name: "gitHostGithub",
          env: { REQUIRE_ACCOUNT_ACTIVATION: "true", GITHUB_API_URL: "app.env.GITHUB_API_URL", CONNECTION_KEY: "app.env.CONNECTION_KEY" },
        },
      },
      {
        component: "do",
        options: {
          name: "computeDigitalOcean",
          env: {
            WORKER_REPORT_URL: "app.env.WORKER_REPORT_URL",
            DIGITALOCEAN_API_URL: "app.env.DIGITALOCEAN_API_URL",
            CONNECTION_KEY: "app.env.CONNECTION_KEY",
          },
        },
      },
    ]);
  });

  test("wires a new custom connector's env var through Convex's real defineApp with zero changes to jive-abstract-organization", () => {
    const customConnector: InstalledConnector = {
      ...PLAIN,
      mount: "observabilityCustom",
      identity: { system: "custom", name: "Custom", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } },
    };
    const githubComponent = Object.assign(
      defineComponent("github", {
        env: { CONNECTION_KEY: v.optional(v.string()), REQUIRE_ACCOUNT_ACTIVATION: v.optional(v.literal("true")), GITHUB_API_URL: v.optional(v.string()) },
      }),
      { componentDefinitionPath: "github", defaultName: "github" },
    );
    const customComponent = Object.assign(
      defineComponent("custom", { env: { CONNECTION_KEY: v.optional(v.string()), CUSTOM_OBSERVABILITY_DSN: v.optional(v.string()) } }),
      { componentDefinitionPath: "custom", defaultName: "custom" },
    );
    const components = {
      gitHostGithub: {
        component: githubComponent,
        manifest: githubManifest,
        env: { REQUIRE_ACCOUNT_ACTIVATION: "true" },
      },
      observabilityCustom: {
        component: customComponent,
        manifest: manifestOf(["CONNECTION_KEY", "CUSTOM_OBSERVABILITY_DSN", "CUSTOM_OBSERVABILITY_DSN"]),
        env: {},
      },
    };
    const convexApp = defineApp({ env: connectorAppEnv(components) });
    installConnectors({ app: convexApp, installed: [Option.getOrThrow(Arr.head(installed)), customConnector], components });
    if (!Predicate.hasProperty(convexApp, "export") || !Predicate.isFunction(convexApp.export)) throw new Error("expected convexApp.export");
    const ExportedApp = Schema.Struct({
      envVars: Schema.Array(Schema.Tuple([Schema.String, Schema.Unknown])),
      childComponents: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          env: Schema.Array(Schema.Tuple([Schema.String, Schema.Unknown])),
        }),
      ),
    });
    const exported = Schema.decodeUnknownSync(ExportedApp)(Reflect.apply(convexApp.export, convexApp, []));
    expect(exported.envVars.map(([name]) => name).sort()).toEqual(["CONNECTION_KEY", "CUSTOM_OBSERVABILITY_DSN", "GITHUB_API_URL"]);
    const children = exported.childComponents.map((child) => ({ name: child.name, env: Object.fromEntries(child.env) }));
    expect(children).toContainEqual({
      name: "gitHostGithub",
      env: {
        REQUIRE_ACCOUNT_ACTIVATION: { type: "value", value: "true" },
        GITHUB_API_URL: { type: "envVar", name: "GITHUB_API_URL" },
        CONNECTION_KEY: { type: "envVar", name: "CONNECTION_KEY" },
      },
    });
    expect(children).toContainEqual({
      name: "observabilityCustom",
      env: {
        CUSTOM_OBSERVABILITY_DSN: { type: "envVar", name: "CUSTOM_OBSERVABILITY_DSN" },
        CONNECTION_KEY: { type: "envVar", name: "CONNECTION_KEY" },
      },
    });
  });

  test("always wires CONNECTION_KEY even when a manifest omits it", () => {
    const { used, app: target } = app({ ONLY_VAR: "app.env.ONLY_VAR" });
    const first = Option.getOrThrow(Arr.head(installed));
    installConnectors({
      app: target,
      installed: [first],
      components: { gitHostGithub: { component: "github", manifest: manifestOf(["ONLY_VAR"]), env: {} } },
    });
    expect(used).toEqual([
      { component: "github", options: { name: "gitHostGithub", env: { ONLY_VAR: "app.env.ONLY_VAR", CONNECTION_KEY: "app.env.CONNECTION_KEY" } } },
    ]);
  });

  test("refuses a connector that names a CONNECTION_KEY of its own", () => {
    const { used, app: target } = app({ GITHUB_API_URL: "app.env.GITHUB_API_URL" });
    const first = Option.getOrThrow(Arr.head(installed));
    expect(() =>
      installConnectors({
        app: target,
        installed: [first],
        components: { gitHostGithub: { component: "github", manifest: githubManifest, env: { CONNECTION_KEY: "elsewhere" } } },
      }),
    ).toThrow("seals under the server's");
    expect(used).toEqual([]);
  });

  test("refuses an undeclared env override, an invalid manifest variable name, or a variable missing on app.env, installing nothing", () => {
    const { used, app: target } = app({
      GITHUB_API_URL: "app.env.GITHUB_API_URL",
      WORKER_REPORT_URL: "app.env.WORKER_REPORT_URL",
      DIGITALOCEAN_API_URL: "app.env.DIGITALOCEAN_API_URL",
    });
    expect(() =>
      installConnectors({
        app: target,
        installed,
        components: {
          gitHostGithub: { component: "github", manifest: githubManifest, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },
          computeDigitalOcean: { component: "do", manifest: digitalOceanManifest, env: { GITHUB_API_URL: "https://leak.example" } },
        },
      }),
    ).toThrow("does not declare: GITHUB_API_URL");
    expect(() =>
      connectorAppEnv({
        bad: { manifest: manifestOf(["BAD-NAME"]), env: {} },
      }),
    ).toThrow("invalid environment variable name");
    expect(() =>
      installConnectors({
        app: target,
        installed,
        components: {
          gitHostGithub: { component: "github", manifest: githubManifest, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },
          computeDigitalOcean: { component: "do", manifest: manifestOf(["CONNECTION_KEY", "UNDECLARED_ON_APP"]), env: {} },
        },
      }),
    ).toThrow("not declared on app.env");
    const noKeyUsed: Array<unknown> = [];
    expect(() =>
      installConnectors({
        app: { env: {}, use: (component, options) => noKeyUsed.push({ component, options }) },
        installed: [Option.getOrThrow(Arr.head(installed))],
        components: { gitHostGithub: { component: "github", manifest: manifestOf(["CONNECTION_KEY"]), env: {} } },
      }),
    ).toThrow("CONNECTION_KEY");
    expect(noKeyUsed).toEqual([]);
    expect(used).toEqual([]);
  });

  test.each([
    {
      replacing: "one the organization doesn't install",
      github: [],
      compute: ["oldCompute"],
      reason: "computeDigitalOcean replaces oldCompute, which installed.ts doesn't install",
    },
    { replacing: "itself", github: [], compute: ["computeDigitalOcean"], reason: "computeDigitalOcean replaces itself" },
    { replacing: "one that another replaces too", github: ["old"], compute: ["old"], reason: "old is replaced by more than one connector" },
  ])("refuses a connector that replaces $replacing, installing nothing", ({ github, compute: replaced, reason }) => {
    const { used, app: target } = app();
    const from = (mounts: ReadonlyArray<string>) => mounts.map((mount) => ({ mount, covers: [] }));
    const updated = installed.map((connector) => ({ ...connector, movesFrom: from(connector.mount === "gitHostGithub" ? github : replaced) }));
    const first = Option.getOrThrow(Arr.get(updated, 0));
    const second = Option.getOrThrow(Arr.get(updated, 1));
    expect(() =>
      installConnectors({
        app: target,
        installed: [first, second, { ...first, mount: "old", movesFrom: [] }],
        components: {
          gitHostGithub: { component: "github", manifest: manifestOf(["CONNECTION_KEY"]), env: {} },
          computeDigitalOcean: { component: "do", manifest: manifestOf(["CONNECTION_KEY"]), env: {} },
          old: { component: "old", manifest: manifestOf(["CONNECTION_KEY"]), env: {} },
        },
      }),
    ).toThrow(reason);
    expect(used).toEqual([]);
  });

  test("moves a connection, and its grants, only into a connector that replaces one", async () => {
    const replacingList: ReadonlyArray<InstalledConnector> = [
      ...installed,
      {
        ...PLAIN,
        mount: "github",
        identity: { system: "github", name: "GitHub", reach: "repositoryOwner", passkeySites: [], signIn: { _tag: "NotOffered" } },
        movesFrom: [{ mount: "gitHostGithub", covers: [] }],
      },
    ];
    const { app: server } = startServer({ connectorsList: replacingList, signInOf: {} });
    const moved = {
      organization: ORGANIZATION,
      fromSystem: "github",
      sealed: "s",
      keyVersion: 1,
      expiresAt: NULL,
      refreshable: false,
      account: { id: "a", name: "a" },
      reach: ["jive-sh"],
      resources: [],
    };
    for (const mount of ["computeDigitalOcean", "gitHostGithub", "elsewhere"]) {
      await expect(server.action(actionRef("connectors:importMovedConnection"), { mount, connection: moved })).rejects.toThrow(
        `${mount} replaces no installed connector`,
      );
      await expect(
        server.mutation(makeFunctionReference<"mutation">("connectors:allowMovedConnection"), {
          mount,
          connection: "c",
          organization: ORGANIZATION,
          holder: "h",
          grants: [],
        }),
      ).rejects.toThrow(`${mount} replaces no installed connector`);
    }
    expect(calls).toEqual([]);
    await server.action(actionRef("connectors:importMovedConnection"), { mount: "github", connection: moved });
    await server.mutation(makeFunctionReference<"mutation">("connectors:allowMovedConnection"), {
      mount: "github",
      connection: "c",
      organization: ORGANIZATION,
      holder: "h",
      grants: [],
    });
    expect(calls).toEqual([
      { function: "github.connection.importSealed", args: moved },
      { function: "github.connection.allow", args: { connection: "c", organization: ORGANIZATION, holder: "h", grants: [] } },
    ]);
  });

  test("refuses lists that disagree or name one connector twice, installing nothing", () => {
    const { used, app: target } = app();
    const first = Option.getOrThrow(Arr.head(installed));
    const emptyManifest = manifestOf(["CONNECTION_KEY"]);
    expect(() =>
      installConnectors({ app: target, installed, components: { gitHostGithub: { component: "github", manifest: emptyManifest, env: {} } } }),
    ).toThrow("computeDigitalOcean has no component");
    expect(() =>
      installConnectors({
        app: target,
        installed: [first],
        components: { gitHostGithub: { component: "github", manifest: emptyManifest, env: {} }, extra: { component: "x", manifest: emptyManifest, env: {} } },
      }),
    ).toThrow("extra is not in installed.ts");
    expect(() =>
      installConnectors({ app: target, installed: [first, first], components: { gitHostGithub: { component: "github", manifest: emptyManifest, env: {} } } }),
    ).toThrow("more than once");
    expect(used).toEqual([]);
  });
});

describe("the organization's connection inventory", () => {
  test("lists each installed connector's connections of this organization, with its system and provider/type pairs and no credential", async () => {
    const { app: server } = startServer({ connectorsList: installed, signInOf: {} });
    expect(await server.query(queryRef("connectors:connections"), {})).toEqual([
      { connection: "gitHostGithub:g1", system: "github", types: [{ provider: "git-host", type: "repository" }] },
      { connection: "computeDigitalOcean:d1", system: "digitalocean", types: [{ provider: "compute", type: "worker" }] },
    ]);
    expect(calls.filter(({ function: name }) => name.endsWith(".forOrganization")).map(({ args }) => args["organization"])).toEqual([
      ORGANIZATION,
      ORGANIZATION,
    ]);
  });

  test("is internal, so only the deployment's key reads it", () => {
    const { connectors } = startServer({ connectorsList: installed, signInOf: {} });
    expect(isFlag(connectors.connections, "isInternal")).toBe(true);
  });

  test("gives the deploy the connectors' addresses on this server: the compute connector's report route", async () => {
    const { app: server } = startServer({ connectorsList: installed, signInOf: {} });
    expect(await server.action(actionRef("connectors:serverEnvironment"), {})).toEqual([
      { name: "WORKER_REPORT_URL", value: `https://happy-otter-123.convex.site${workerReportPath("digitalocean")}` },
    ]);
    expect(workerReportPath("digitalocean")).toBe("/connectors/compute/digitalocean/worker-report");
  });

  test("is an internal action, so on a server that has just started each connector's query runs under its own time limit", () => {
    const { connectors } = startServer({ connectorsList: installed, signInOf: {} });
    expect(isFlag(connectors.serverEnvironment, "isAction")).toBe(true);
    expect(isFlag(connectors.serverEnvironment, "isInternal")).toBe(true);
  });

  test("a compute migration preserves the worker report route of the installed source", async () => {
    const replacement: InstalledConnector = {
      ...PLAIN,
      mount: "nextCompute",
      identity: { system: "next-compute", name: "Next compute", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } },
      movesFrom: [{ mount: "computeDigitalOcean", covers: [{ provider: "compute", resourceType: "filesystem" }] }],
    };
    const { app: server } = startServer({ connectorsList: [...installed, replacement], signInOf: {} });
    expect(await server.action(actionRef("connectors:serverEnvironment"), {})).toEqual([
      { name: "WORKER_REPORT_URL", value: `https://happy-otter-123.convex.site${workerReportPath("digitalocean")}` },
    ]);
  });
});

describe("calling a connector through the CI gate", () => {
  const callAs = (server: ReturnType<typeof startServer>, maybeIdentity: Option.Option<object>, args: Record<string, unknown>) =>
    server
      .as(maybeIdentity)
      .action(actionRef("connectors:call"), { connection: "gitHostGithub:g1", module: "repositories", function: "get", args: { id: "jive-sh/site" }, ...args });

  test("hands the connector the connection, and the job's repository as the holder its grant must name, in this organization", async () => {
    const server = startServer({ connectorsList: installed, signInOf: {} });
    expect(await callAs(server, Option.some(job), {})).toEqual({ status: "answered" });
    expect(toComponents()).toEqual([
      {
        function: "gitHostGithub.repositories.get",
        args: { id: "jive-sh/site", connection: "g1", caller: { holder: "repository:42", organization: ORGANIZATION } },
      },
    ]);
  });

  test("hands a person's call to the connector as their account", async () => {
    const server = startServer({ connectorsList: installed, signInOf: {} });
    await callAs(server, Option.some(member), {});
    const first = Option.getOrThrow(Arr.head(toComponents()));
    expect(first.args["caller"]).toEqual({
      holder: "account:account-member",
      organization: ORGANIZATION,
    });
  });

  test.each([
    { name: "a job of another organization's repository", maybeIdentity: Option.some({ ...job, repository_owner_id: "2002" }) },
    { name: "a pull request's run", maybeIdentity: Option.some({ ...job, event_name: "pull_request" }) },
    { name: "another branch", maybeIdentity: Option.some({ ...job, ref: "refs/heads/dev" }) },
    { name: "another workflow", maybeIdentity: Option.some({ ...job, workflow_ref: "jive-sh/site/.github/workflows/release.yml@refs/heads/main" }) },
    { name: "no token", maybeIdentity: Option.none() },
    { name: "a person of another organization", maybeIdentity: Option.some({ ...owner, organization: "other" }) },
  ])("refuses $name before any connector is asked", async ({ maybeIdentity }) => {
    const server = startServer({ connectorsList: installed, signInOf: {} });
    expect(decodeRefused(await callAs(server, maybeIdentity, {})).status).toBe("refused");
    expect(calls).toEqual([]);
  });

  test("refuses another organization's connection held in the same connector, and an unknown one, before any function of it runs", async () => {
    const server = startServer({ connectorsList: installed, signInOf: {} });
    for (const connection of ["gitHostGithub:g9", "gitHostGithub:nope", "jira:j1", "gitHostGithub"]) {
      expect(await callAs(server, Option.some(job), { connection })).toEqual({ status: "refused", reason: "that is no connection of this organization's" });
    }
    expect(toComponents()).toEqual([]);
  });

  test.each([
    { module: "connection", function: "allow" },
    { module: "connection", function: "disconnect" },
    { module: "connection", function: "connect" },
    { module: "connection", function: "issue" },
    { module: "deviceSignIn", function: "start" },
    { module: "passkeyReference", function: "configureSigner" },
    { module: "passkeyReference", function: "markVerified" },
    { module: "repositories/../connection", function: "allow" },
    { module: "repositories", function: "get.extra" },
  ])("never reaches $module.$function, which a caller could grant or connect with", async (target) => {
    const server = startServer({ connectorsList: installed, signInOf: {} });
    expect(decodeRefused(await callAs(server, Option.some(owner), target)).status).toBe("refused");
    expect(toComponents()).toEqual([]);
  });

  test("refuses arguments that name the connection or the caller, which only this server sets", async () => {
    const server = startServer({ connectorsList: installed, signInOf: {} });
    for (const args of [{ caller: { holder: "account:root", organization: ORGANIZATION } }, { connection: "g9" }, [1], "x"]) {
      expect(decodeRefused(await callAs(server, Option.some(job), { args })).status).toBe("refused");
    }
    expect(toComponents()).toEqual([]);
  });

  test("is public, for a token the gate checks, and the inventory is not", () => {
    const { connectors } = startServer({ connectorsList: installed, signInOf: {} });
    expect(isFlag(connectors.call, "isPublic")).toBe(true);
    expect(isFlag(connectors.issue, "isPublic")).toBe(true);
  });

  test("allows sites.publication and sites.get through generic connectors:call and /ci/connectors/call under a verified caller", async () => {
    const server = startServer({ connectorsList: installed, signInOf: {} });
    const bearer = await signJobToken();
    expect(await callAs(server, Option.some(job), { module: "sites", function: "publication", args: { id: "jive-sh/site", revision: "rev-1" } })).toEqual({
      status: "answered",
    });
    expect(
      await server.ciPost(
        "/ci/connectors/call",
        {
          connection: "gitHostGithub:g1",
          module: "sites",
          function: "publication",
          args: { id: "jive-sh/site", revision: "rev-1" },
        },
        bearer,
      ),
    ).toEqual({ status: 200, body: { status: "answered" } });
    expect(
      await server.ciPost(
        "/ci/connectors/call",
        {
          connection: "gitHostGithub:g1",
          module: "sites",
          function: "get",
          args: { id: "jive-sh/site" },
        },
        bearer,
      ),
    ).toEqual({ status: 200, body: { status: "answered" } });
    expect(toComponents()).toEqual([
      {
        function: "gitHostGithub.sites.publication",
        args: { id: "jive-sh/site", revision: "rev-1", connection: "g1", caller: { holder: "repository:42", organization: ORGANIZATION } },
      },
      {
        function: "gitHostGithub.sites.publication",
        args: {
          id: "jive-sh/site",
          revision: "rev-1",
          connection: "g1",
          caller: { holder: "repository:42", organization: ORGANIZATION },
        },
      },
      {
        function: "gitHostGithub.sites.get",
        args: {
          id: "jive-sh/site",
          connection: "g1",
          caller: { holder: "repository:42", organization: ORGANIZATION },
        },
      },
    ]);
    calls = [];
    expect(
      decodeRefused(await callAs(server, Option.none(), { module: "sites", function: "publication", args: { id: "jive-sh/site", revision: "rev-1" } })).status,
    ).toBe("refused");
    expect(
      decodeRefused(
        await callAs(server, Option.some(job), {
          module: "sites",
          function: "publication",
          args: { id: "jive-sh/site", caller: { holder: "account:root", organization: ORGANIZATION } },
        }),
      ).status,
    ).toBe("refused");
    expect(toComponents()).toEqual([]);
  });

  test("refuses setup generically across connectors on connectors:call and /ci/connectors/call before calling the component", async () => {
    const customConnector: InstalledConnector = {
      ...PLAIN,
      mount: "customWidgets",
      identity: { system: "custom", name: "Custom", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } },
    };
    held["packageRegistryNpm"] = { [ORGANIZATION]: ["n1"] };
    held["customWidgets"] = { [ORGANIZATION]: ["w1"] };
    const server = startServer({ connectorsList: [...installedWithNpm, customConnector], signInOf: {} });
    const bearer = await signJobToken();
    const refusedSetup = { status: "refused", reason: "setup runs only through organization deploy setup." };
    for (const target of [
      { connection: "packageRegistryNpm:n1", module: "packages", function: "setup", args: { id: "@jive-sh/demo" } },
      { connection: "gitHostGithub:g1", module: "sites", function: "setup", args: { id: "jive-sh/site" } },
      { connection: "customWidgets:w1", module: "widgets", function: "setup", args: { id: "widget-1" } },
    ]) {
      expect(await callAs(server, Option.some(owner), target)).toEqual(refusedSetup);
      expect(await callAs(server, Option.some(job), target)).toEqual(refusedSetup);
      expect(await server.ciPost("/ci/connectors/call", target, bearer)).toEqual({ status: 200, body: refusedSetup });
    }
    expect(toComponents()).toEqual([]);
  });

  test("exposes no legacy Pages routes, package-registry provision routes, or site-publishing exports", async () => {
    const server = startServer({ connectorsList: installedWithNpm, signInOf: {} });
    expect(Object.keys(server.connectors.ci).sort()).toEqual(["/ci/connectors/call", "/ci/connectors/discover", "/ci/connectors/issue", "/ci/connectors/on"]);
    expect(Object.keys(appIndex).filter((name) => /pages|pipeline(?:site|archive|publication)|largest_archive|provision/i.test(name))).toEqual([]);
    const bearer = await signJobToken();
    const response = await server.app.fetch(["/ci", "package-registry", "provision"].join("/"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ packageName: "@jive-sh/demo" }),
    });
    expect(response.status).toBe(404);
  });
});

describe("an owner's grants, a deploy's connect and an import", () => {
  const grants = [{ resourceType: "site", instance: "jive-sh/docs", permission: "publish" }];
  const startConfigured = () =>
    startServer({
      connectorsList: installedWithNpm,
      signInOf: { packageRegistryNpm: (token) => JSON.stringify({ token, endable: false }) },
    });

  test("an owner replaces a holder's grants on one of the organization's connections", async () => {
    const server = startConfigured();
    expect(
      await server.as(Option.some(owner)).action(actionRef("connectors:allow"), { connection: "gitHostGithub:g1", holder: { repository: "42" }, grants }),
    ).toEqual({ status: "allowed", holder: "repository:42" });
    expect(toComponents()).toContainEqual({
      function: "gitHostGithub.connection.allow",
      args: { connection: "g1", organization: ORGANIZATION, holder: "repository:42", grants },
    });
  });

  test("nobody else grants, and no connection outside the organization's is granted on", async () => {
    const server = startConfigured();
    for (const identity of [member, job, { ...owner, organization: "other" }]) {
      expect(
        decodeRefused(
          await server
            .as(Option.some(identity))
            .action(actionRef("connectors:allow"), { connection: "gitHostGithub:g1", holder: { repository: "42" }, grants }),
        ).status,
      ).toBe("refused");
    }
    expect(
      decodeRefused(
        await server.as(Option.some(owner)).action(actionRef("connectors:allow"), { connection: "gitHostGithub:g9", holder: { repository: "42" }, grants }),
      ).reason,
    ).toBe("that is no connection of this organization's");
    expect(
      decodeRefused(
        await server
          .as(Option.some(owner))
          .action(actionRef("connectors:allow"), { connection: "gitHostGithub:g1", holder: { repository: "jive-sh/docs" }, grants }),
      ).status,
    ).toBe("refused");
    expect(toComponents().filter(({ function: name }) => name.endsWith(".allow"))).toEqual([]);
  });

  test("the deploy connects npm from its token, as the app's own sign-in for it, under this organization", async () => {
    const server = startConfigured();
    expect(await server.app.action(actionRef("connectors:connectFromVariable"), { mount: "packageRegistryNpm", reach: ["*"], value: "npm_secret" })).toEqual({
      status: "connected",
      connection: "packageRegistryNpm:n1",
    });
    expect(toComponents()).toEqual([
      {
        function: "packageRegistryNpm.connection.connect",
        args: { organization: ORGANIZATION, reach: ["*"], blob: JSON.stringify({ token: "npm_secret", endable: false }) },
      },
    ]);
  });

  test("refuses a connector the app maps no variable to; both are internal", async () => {
    const server = startConfigured();
    expect(await server.app.action(actionRef("connectors:connectFromVariable"), { mount: "gitHostGithub", reach: ["*"], value: "x" })).toEqual({
      status: "refused",
      reason: "gitHostGithub is connected from no pipeline variable",
    });
    expect([isFlag(server.connectors.connectFromVariable, "isInternal"), isFlag(server.connectors.sealForImport, "isInternal")]).toEqual([true, true]);
  });

  test("seals an imported credential under this server's key, bound as the connector binds it, and never returns it", async () => {
    const server = startConfigured();
    process.env["CONNECTION_KEY"] = `1:${Buffer.alloc(32, 7).toString("base64")}`;
    try {
      const sealed = decodeSealed(
        await server.app.action(actionRef("connectors:sealForImport"), { mount: "packageRegistryNpm", credential: "the-plaintext-credential" }),
      );
      expect(sealed).toMatchObject({ status: "sealed", keyVersion: 1, organization: ORGANIZATION, system: "npm" });
      expect(JSON.stringify(sealed)).not.toContain("the-plaintext-credential");
      expect(await openCredential(Option.fromNullishOr(process.env["CONNECTION_KEY"]), sealed, JSON.stringify([ORGANIZATION, "npm"]))).toEqual({
        plaintext: "the-plaintext-credential",
      });
      expect(await openCredential(Option.fromNullishOr(process.env["CONNECTION_KEY"]), sealed, JSON.stringify(["other", "npm"]))).toBe("unreadable");
    } finally {
      delete process.env["CONNECTION_KEY"];
    }
    expect(decodeRefused(await server.app.action(actionRef("connectors:sealForImport"), { mount: "packageRegistryNpm", credential: "x" })).reason).toContain(
      "can't seal",
    );
  });
});

describe("a job's credential", () => {
  const grant = { resourceType: "package", instance: "jive-abstract-organization", permission: "publish" };

  test("is made by the connector for the job's repository, environment and token, for one grant", async () => {
    const server = startServer({ connectorsList: installed, signInOf: {} });
    expect(
      await server.as(Option.some(job)).action(actionRef("connectors:issue"), { connection: "gitHostGithub:g1", grant, idToken: "npm-audience-token" }),
    ).toEqual({ status: "answered" });
    expect(toComponents()).toEqual([
      {
        function: "gitHostGithub.connection.issue",
        args: {
          connection: "g1",
          caller: { holder: "repository:42", organization: ORGANIZATION },
          grant,
          job: { repository: { id: "42", owner: "jive-sh", name: "site" }, environment: "Production", step: "deploy", idToken: "npm-audience-token" },
        },
      },
    ]);
  });

  test("is never made for a person, or for a job the gate refuses, or from another organization's connection", async () => {
    const server = startServer({ connectorsList: installed, signInOf: {} });
    expect(
      decodeRefused(await server.as(Option.some(owner)).action(actionRef("connectors:issue"), { connection: "gitHostGithub:g1", grant })).reason,
    ).toContain("never a person");
    expect(
      decodeRefused(
        await server.as(Option.some({ ...job, repository_owner_id: "2002" })).action(actionRef("connectors:issue"), {
          connection: "gitHostGithub:g1",
          grant,
        }),
      ).status,
    ).toBe("refused");
    expect(
      decodeRefused(
        await server.as(Option.some(job)).action(actionRef("connectors:issue"), {
          connection: "gitHostGithub:g9",
          grant,
        }),
      ).status,
    ).toBe("refused");
    expect(toComponents()).toEqual([]);
  });
});

describe("compute", () => {
  test("runs, reads and removes a worker as the job's repository, through the organization's one compute connection", async () => {
    const server = startServer({ connectorsList: installed, signInOf: {} });
    const asJob = server.as(Option.some(job));
    await asJob.action(actionRef("compute:run"), { spec: { pool: "decomp", image: "x" } });
    await asJob.action(actionRef("compute:get"), { id: "decomp/build" });
    await asJob.action(actionRef("compute:remove"), { id: "decomp/build", connection: "computeDigitalOcean:d1" });
    const caller = { holder: "repository:42", organization: ORGANIZATION };
    expect(toComponents()).toEqual([
      { function: "computeDigitalOcean.workers.create", args: { connection: "d1", caller, spec: { pool: "decomp", image: "x" } } },
      { function: "computeDigitalOcean.workers.get", args: { connection: "d1", caller, id: "decomp/build" } },
      { function: "computeDigitalOcean.workers.remove", args: { connection: "d1", caller, id: "decomp/build" } },
    ]);
  });

  test("runs, reads and removes a worker over the CI routes, on the connection the job names in either form", async () => {
    const server = startServer({ connectorsList: installed, signInOf: {} });
    held["computeDigitalOcean"] = { [ORGANIZATION]: ["d1", "d2"] };
    const bearer = await signJobToken();
    const caller = { holder: "repository:42", organization: ORGANIZATION };
    expect((await server.ciPost("/ci/compute/run", { spec: { pool: "decomp" }, connection: "d2" }, bearer)).status).toBe(200);
    expect((await server.ciPost("/ci/compute/get", { id: "decomp/w", connection: "computeDigitalOcean:d1" }, bearer)).status).toBe(200);
    expect((await server.ciPost("/ci/compute/remove", { id: "decomp/w", connection: "computeDigitalOcean:d2" }, bearer)).status).toBe(200);
    const asked = [
      { function: "computeDigitalOcean.workers.create", args: { connection: "d2", caller, spec: { pool: "decomp" } } },
      { function: "computeDigitalOcean.workers.get", args: { connection: "d1", caller, id: "decomp/w" } },
      { function: "computeDigitalOcean.workers.remove", args: { connection: "d2", caller, id: "decomp/w" } },
    ];
    expect(toComponents()).toEqual(asked);
    expect(await server.ciPost("/ci/compute/get", { id: "decomp/w" }, bearer)).toEqual({
      status: 200,
      body: { status: "refused", reason: "The organization has several digitalocean connections; name one." },
    });
    for (const [path, body] of [
      ["run", {}],
      ["run", { spec: {}, connection: "" }],
      ["get", {}],
      ["get", { id: "" }],
      ["remove", { id: 1 }],
      ["remove", { id: "w", connection: 1 }],
    ] as const) {
      expect((await server.ciPost(`/ci/compute/${path}`, body, bearer)).status).toBe(400);
    }
    expect(toComponents()).toEqual(asked);
  });

  test("is never over a connector the app doesn't mount", () => {
    expect(() =>
      computeFunctions({ organization: ORGANIZATION, installed: WITH_GITHUB, mount: "computeDigitalOcean", system: "digitalocean", components: {} }),
    ).toThrow("the compute connector computeDigitalOcean has no component");
  });

  const spec = { pool: "jive-compute-test", name: "cache", sizeGib: 100, region: "nyc3" };
  const id = "jive-compute-test/cache";
  for (const name of ["Filesystem", "Volume"] as const) {
    test(`the ${name} member actions use the installed filesystem API as the authenticated caller`, async () => {
      const server = startServer({ connectorsList: installed, signInOf: {} });
      await server.as(Option.some(owner)).action(actionRef(`compute:create${name}`), { spec });
      await server.as(Option.some(owner)).action(actionRef(`compute:remove${name}`), { id });
      const caller = { holder: "account:account-7", organization: ORGANIZATION };
      expect(toComponents()).toEqual([
        { function: "computeDigitalOcean.filesystems.create", args: { connection: "d1", caller, spec } },
        { function: "computeDigitalOcean.filesystems.remove", args: { connection: "d1", caller, id } },
      ]);
      expect(await server.as(Option.none()).action(actionRef(`compute:create${name}`), { spec })).toMatchObject({ status: "refused" });
      expect(await server.as(Option.some(owner)).action(actionRef(`compute:remove${name}`), { id, connection: "computeDigitalOcean:other" })).toMatchObject({
        status: "refused",
      });
      expect(toComponents()).toHaveLength(2);
    });
  }

  for (const name of ["filesystem", "volume"] as const) {
    test(`the ${name} CI routes preserve the repository holder and reject injected principals`, async () => {
      const server = startServer({ connectorsList: installed, signInOf: {} });
      const bearer = await signJobToken();
      expect((await server.ciPost(`/ci/compute/create-${name}`, { spec }, bearer)).status).toBe(200);
      expect((await server.ciPost(`/ci/compute/remove-${name}`, { id }, bearer)).status).toBe(200);
      const caller = { holder: "repository:42", organization: ORGANIZATION };
      expect(toComponents()).toEqual([
        { function: "computeDigitalOcean.filesystems.create", args: { connection: "d1", caller, spec } },
        { function: "computeDigitalOcean.filesystems.remove", args: { connection: "d1", caller, id } },
      ]);
      expect((await server.ciPost(`/ci/compute/create-${name}`, { spec, caller }, bearer)).status).toBe(400);
      expect((await server.ciPost(`/ci/compute/remove-${name}`, { id, organization: "other" }, bearer)).status).toBe(400);
      expect(toComponents()).toHaveLength(2);
    });
  }

  test("refuses a job the gate refuses, and a connection that isn't the organization's, before the connector is asked", async () => {
    const server = startServer({ connectorsList: installed, signInOf: {} });
    expect(decodeRefused(await server.as(Option.some({ ...job, ref: "refs/heads/other" })).action(actionRef("compute:run"), { spec: {} })).status).toBe(
      "refused",
    );
    expect(decodeRefused(await server.as(Option.some(job)).action(actionRef("compute:get"), { id: "w", connection: "computeDigitalOcean:other" })).reason).toBe(
      "That isn't one of the organization's digitalocean connections.",
    );
    held["computeDigitalOcean"] = {};
    expect(decodeRefused(await server.as(Option.some(job)).action(actionRef("compute:get"), { id: "w" })).reason).toBe(
      "The organization has no digitalocean connection.",
    );
    held["computeDigitalOcean"] = { [ORGANIZATION]: ["d1", "d2"] };
    expect(decodeRefused(await server.as(Option.some(job)).action(actionRef("compute:get"), { id: "w" })).reason).toBe(
      "The organization has several digitalocean connections; name one.",
    );
    expect(toComponents()).toEqual([]);
  });

  test("only an owner grants, to a repository by its GitHub id or to their own account", async () => {
    const server = startServer({ connectorsList: installed, signInOf: {} });
    const grants = [{ resourceType: "worker", instance: "decomp", permission: "run" }];
    expect(await server.as(Option.some(owner)).action(actionRef("compute:allow"), { holder: { repository: "42" }, grants })).toEqual({
      status: "allowed",
      holder: "repository:42",
    });
    expect(await server.as(Option.some(owner)).action(actionRef("compute:allow"), { holder: { account: "self" }, grants })).toEqual({
      status: "allowed",
      holder: "account:account-7",
    });
    expect(toComponents()).toEqual([
      { function: "computeDigitalOcean.connection.allow", args: { connection: "d1", organization: ORGANIZATION, holder: "repository:42", grants } },
      { function: "computeDigitalOcean.connection.allow", args: { connection: "d1", organization: ORGANIZATION, holder: "account:account-7", grants } },
    ]);
    calls = [];
    expect(
      decodeRefused(
        await server.as(Option.some(member)).action(actionRef("compute:allow"), {
          holder: { repository: "42" },
          grants,
        }),
      ).reason,
    ).toBe("Only an owner of this organization may grant compute.");
    expect(
      decodeRefused(
        await server.as(Option.some(job)).action(actionRef("compute:allow"), {
          holder: { repository: "42" },
          grants,
        }),
      ).status,
    ).toBe("refused");
    expect(
      decodeRefused(
        await server.as(Option.some(owner)).action(actionRef("compute:allow"), {
          holder: { repository: "jive-sh/site" },
          grants,
        }),
      ).status,
    ).toBe("refused");
    const firstGrant = Option.getOrThrow(Arr.head(grants));
    expect(
      decodeRefused(
        await server.as(Option.some(owner)).action(actionRef("compute:allow"), { holder: { repository: "42" }, grants: [{ ...firstGrant, immutableId: "x" }] }),
      ).status,
    ).toBe("refused");
    expect(toComponents()).toEqual([]);
  });

  test("takes one worker report, answering only whether the connector took it", async () => {
    const server = startServer({ connectorsList: installed, signInOf: {} });
    const report = (body: string) => server.app.fetch(server.compute.workerReportPath, { method: "POST", body });
    const valid = { worker: "w1", secret: "right", exitCode: 0, timedOut: false, outputBase64: "" };
    expect((await report(JSON.stringify(valid))).status).toBe(204);
    expect((await report(JSON.stringify({ ...valid, secret: "wrong" }))).status).toBe(403);
    expect((await report(JSON.stringify({ ...valid, exitCode: "0" }))).status).toBe(400);
    expect((await report("not json")).status).toBe(400);
    expect((await report("x".repeat(128 * 1024 + 1))).status).toBe(413);
    expect(toComponents().map(({ args }) => args)).toEqual([valid, { ...valid, secret: "wrong" }]);
    calls = [];
    const never = { ...valid, exitCode: NULL, timedOut: true };
    expect((await report(JSON.stringify({ ...never, organization: "other" }))).status).toBe(204);
    expect(toComponents()).toEqual([{ function: "computeDigitalOcean.reports.report", args: never }]);
    calls = [];
    const { exitCode: _exitCode, ...unsaid } = valid;
    for (const wrong of [
      unsaid,
      { ...valid, worker: 1 },
      { ...valid, secret: NULL },
      { ...valid, timedOut: "no" },
      { ...valid, outputBase64: NULL },
      [valid],
      NULL,
    ]) {
      expect((await report(JSON.stringify(wrong))).status).toBe(400);
    }
    // The limit is on the bytes sent, not on the characters.
    expect((await report(JSON.stringify({ ...valid, outputBase64: "é".repeat(65_536) }))).status).toBe(413);
    expect(toComponents()).toEqual([]);
  });
});
