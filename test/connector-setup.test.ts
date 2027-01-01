import { describe, expect, test } from "bun:test";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array, Option, Record, Schema } from "effect";
import { gitHost } from "jive-resource-provider-git-host";
import { connectorCliTables } from "../app/connectors/cli-tables";
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions";
import type { InstalledConnector } from "../app/connectors/inventory";
import { repositoryAccountFunctions, repositoryAccountTables } from "../app/connectors/repository-accounts";
import type { DeploySetupReport, DeploySetupResourceInput } from "../app/connectors/setup";
import { connector as declareConnector, resourceProvider, type OrganizationResource } from "../app/teams/index";
import { SIGNATURE_WARNINGS } from "../src/shared/repository-signatures";
import { NULL } from "./callers";
import { PLAIN } from "./github-pipeline";

/**
 * What `connectors:runDeploySetup` and `connectors:removeResource` ask of a connector and answer, as the deployment's
 * admin runs them. The functions are the organization's own; each connector is a component made here, which records what it is asked to do.
 */
const ORGANIZATION = "jive-sh";

/** What a connector says a resource type's `setup` takes, as its `connection.schema` answers it. */
const PACKAGE_SETUP = {
  requires: "publish",
  resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }],
  args: {
    access: {
      fieldType: {
        type: "union",
        value: [
          { type: "literal", value: "public" },
          { type: "literal", value: "restricted" },
        ],
      },
      optional: true,
    },
    workflowFile: { fieldType: { type: "string" }, optional: true },
  },
  returns: { type: "any" },
};
const TARGET_SETUP = {
  requires: "manage",
  resourceArguments: [{ argument: "upstream", provider: "custom-service", resourceType: "target", optional: true }],
  args: { region: { fieldType: { type: "string" }, optional: false } },
  returns: { type: "any" },
};

interface FakeConnector {
  readonly mount: string;
  readonly system: string;
  readonly provider: string;
  readonly resourceType: string;
  /** The component module of the resource type, which exports `setup` and/or `get`. */
  readonly module: string;
  /** What the resource type says of its `setup`: none for one without. */
  readonly maybeSetup: Option.Option<object>;
  /** What `requires.get` the resource type declares in `connection.schema`: none when `get` is omitted. */
  readonly maybeGetPermission: Option.Option<string>;
  /** Whether `connection.schema` omits the `requires` block altogether. */
  readonly omitsRequires: boolean;
  /** Whether the component module actually exports `get`. */
  readonly exportsGet: boolean;
  /** Whether the component module exports `resolve({ connection, organization, name })`. */
  readonly exportsResolve: boolean;
  /** Whether the connector was built with `connection.schema`. */
  readonly saysItsSchema: boolean;
  readonly connections: ReadonlyArray<string>;
}
const GITHUB: FakeConnector = {
  mount: "github",
  system: "github",
  provider: "git-host",
  resourceType: "repository",
  module: "repositories",
  maybeSetup: Option.none(),
  maybeGetPermission: Option.some("read"),
  omitsRequires: false,
  exportsGet: true,
  exportsResolve: false,
  saysItsSchema: true,
  connections: ["gh-1"],
};
const NPM: FakeConnector = {
  mount: "packageRegistryNpm",
  system: "npm",
  provider: "package-registry",
  resourceType: "package",
  module: "packages",
  maybeSetup: Option.some(PACKAGE_SETUP),
  maybeGetPermission: Option.some("manage"),
  omitsRequires: false,
  exportsGet: true,
  exportsResolve: false,
  saysItsSchema: true,
  connections: ["npm-1"],
};
const VENDOR: FakeConnector = {
  mount: "customVendor",
  system: "acme-cloud",
  provider: "custom-service",
  resourceType: "target",
  module: "targets",
  maybeSetup: Option.some(TARGET_SETUP),
  maybeGetPermission: Option.some("manage"),
  omitsRequires: false,
  exportsGet: true,
  exportsResolve: false,
  saysItsSchema: true,
  connections: ["acme-1"],
};

/** One call a connector got while the deploy set resources up. */
interface Call {
  readonly mount: string;
  readonly name: "allow" | "get" | "resolve" | "setup" | "remove" | "update";
  readonly args: Readonly<Record<string, unknown>>;
}
const idOf = ({ args }: Call): unknown => args["id"];
const COMPONENTS: Readonly<Record<string, object>> = componentsGeneric();
const SERVER = {
  connectors: [GITHUB, NPM, VENDOR],
  setupByConnection: new Map<string, ReadonlyArray<object>>(),
  declaredResources: Array.empty<OrganizationResource>(),
  maybePin: Option.none<{ mount: string; repositoryId: string; connection: string }>(),
  components: COMPONENTS,
  /** The names people gave connections, as `connect` stores them. */
  aliases: [
    { connector: "github", mount: "github", alias: "default", connectionId: "github:gh-1" },
    { connector: "npm", mount: "packageRegistryNpm", alias: "default", connectionId: "packageRegistryNpm:npm-1" },
    { connector: "acme-cloud", mount: "customVendor", alias: "default", connectionId: "customVendor:acme-1" },
  ],
  defaults: Array.empty<{ readonly provider: string; readonly connectionId: string }>(),
  /** What a connector does when it is called: `get`'s or `setup`'s answer, or the error it throws. An answer to `allow` is dropped. */
  answer: (call: Call): unknown =>
    call.name === "get"
      ? { status: "found", resource: { id: idOf(call), ...(call.mount === "github" ? { immutableId: "987654321" } : {}) } }
      : { status: "ready", resource: { id: idOf(call) } },
};

const installedOf = ({ mount, system }: FakeConnector): InstalledConnector => ({
  ...PLAIN,
  mount,
  identity: { system, name: system, reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } },
});
const schemaOf = ({ provider, resourceType, module, maybeSetup, maybeGetPermission, omitsRequires }: FakeConnector) => [
  {
    provider,
    resourceTypes: [
      {
        name: resourceType,
        module,
        label: resourceType,
        description: resourceType,
        permissions: ["read", "manage", "publish", "administer"],
        ...(omitsRequires
          ? {}
          : {
              requires: {
                create: "manage",
                list: "manage",
                update: "manage",
                remove: "administer",
                ...Record.getSomes({ get: maybeGetPermission }),
              },
            }),
        spec: {},
        resource: {},
        changes: {},
        parent: {},
        operations: [],
        ...Record.getSomes({ setup: maybeSetup }),
      },
    ],
  },
];

const AllowArgs = Schema.Struct({
  connection: Schema.String,
  holder: Schema.String,
  grants: Schema.Array(Schema.Unknown),
});

const start = async (server: typeof SERVER) => {
  const calls: Array<Call> = [];
  const activeGrants = new Map<string, ReadonlyArray<unknown>>();
  const answer = (call: Call): unknown => {
    calls.push(call);
    const reply = server.answer(call);
    if (call.name === "allow") {
      const { connection, holder, grants } = Schema.decodeUnknownSync(AllowArgs)(call.args);
      const key = `${call.mount}:${connection}:${holder}`;
      if (grants.length === 0) activeGrants.delete(key);
      else activeGrants.set(key, grants);
    }
    return reply;
  };
  const installation = {
    organization: ORGANIZATION,
    installed: server.connectors.map(installedOf),
    components: server.components,
  };
  const accounts = repositoryAccountFunctions({ ...installation, module: "repositoryAccounts", additionalAccountMounts: [GITHUB.mount] });
  const connectors = connectorFunctions({
    ...CONNECTOR_DEFAULTS,
    ...installation,
    declaredResources: server.declaredResources,
    maybeRepositoryAccounts: Option.as(server.maybePin, accounts),
  });
  const app = convexTest(defineSchema({ ...connectorCliTables, ...repositoryAccountTables }), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/connectors.ts": () => Promise.resolve(connectors),
    "./convex/repositoryAccounts.ts": () => Promise.resolve(accounts),
  });
  for (const connector of server.connectors) {
    const { mount, module, provider, resourceType } = connector;
    const connection = {
      types: queryGeneric({ args: {}, handler: () => [{ provider, type: resourceType }] }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: (_ctx, { organization }) => {
          if (organization !== ORGANIZATION) return [];
          return connector.connections.map((id) => ({
            connection: id,
            account: { id, name: id },
            ...Record.getSomes({ setup: Option.fromUndefinedOr(server.setupByConnection.get(id)) }),
          }));
        },
      }),
      allow: mutationGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
        answer({ mount, name: "allow", args });
      }),
      ...(connector.saysItsSchema ? { schema: queryGeneric({ args: {}, handler: () => schemaOf(connector) }) } : {}),
    };
    app.registerComponent(mount, defineSchema({}), {
      [`./${mount}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${mount}/connection.ts`]: () => Promise.resolve(connection),
      ...(module === "connection"
        ? {}
        : {
            [`./${mount}/${module}.ts`]: () =>
              Promise.resolve({
                setup: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => answer({ mount, name: "setup", args })),
                remove: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => answer({ mount, name: "remove", args })),
                update: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => answer({ mount, name: "update", args })),
                ...(connector.exportsGet
                  ? { get: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => answer({ mount, name: "get", args })) }
                  : {}),
                ...(connector.exportsResolve
                  ? { resolve: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => answer({ mount, name: "resolve", args })) }
                  : {}),
              }),
          }),
    });
  }
  await app.run(async ({ db }) => {
    if (Option.isSome(server.maybePin)) await db.insert("repositoryConnectorAccounts", server.maybePin.value);
    for (const alias of server.aliases) await db.insert("connectorConnectionAliases", { ...alias, organization: ORGANIZATION, createdAt: 0 });
    for (const one of server.defaults) await db.insert("connectorProviderDefaults", { ...one, organization: ORGANIZATION, updatedAt: 0 });
  });
  const reference = makeFunctionReference<"action", { readonly resources: ReadonlyArray<DeploySetupResourceInput> }, DeploySetupReport>(
    "connectors:runDeploySetup",
  );
  const setUp = (...resources: ReadonlyArray<DeploySetupResourceInput>) => app.action(reference, { resources });
  return { app, reference, connectors, calls, activeGrants, setUp };
};

const repository = { provider: "git-host", resourceType: "repository", id: "jive-sh/jive" };
const packageNamed = (id: string) => ({ name: id, provider: "package-registry", resourceType: "package", id });
const PACKAGE = { ...packageNamed("@jive-sh/jive"), setup: { resources: { repository } } };
const target = (id: string) => ({ name: id, provider: "custom-service", resourceType: "target", id, setup: { args: { region: "us-east" } } });
/** Each result as one line: why it was refused or skipped, or the state it is in. */
const outcomes = ({ results }: DeploySetupReport) =>
  results.map((one) => (one.status === "refused" || one.status === "skipped" ? `${one.status}: ${one.reason}` : one.status));
const named = (calls: ReadonlyArray<Call>, name: Call["name"]) => calls.filter((call) => call.name === name);
/** A server whose one connector declares this about its targets' `setup`. */
const withContract = (contract: object, module = "targets") => ({
  ...SERVER,
  connectors: [{ ...VENDOR, module, maybeSetup: Option.some({ ...TARGET_SETUP, args: {}, ...contract }) }],
});
const ONE = { name: "one", provider: "custom-service", resourceType: "target", id: "one" };

describe("connectors:reconcileDeclaredResources", () => {
  const action = makeFunctionReference<"action">("connectors:reconcileDeclaredResources");
  const git = resourceProvider(gitHost);
  const host = declareConnector(installedOf(GITHUB));
  const repo = (id: string) => git.resource("repository", { connector: host, id });
  const declared = repo("jive-sh/organization");
  const counts = { applied: 0, alreadyEnabled: 0, skipped: 0, warnings: [] };
  const ready = { status: "ready", resource: { requireSignedCommits: true } };

  test.each([
    { state: "disabled", fields: { requireSignedCommits: false } },
    { state: "omitted", fields: {} },
  ])("enables signed commits once when $state with { connection, organization, id } and zero connector grants", async ({ fields }) => {
    let enabled = false;
    const { app, connectors, calls, activeGrants } = await start({
      ...SERVER,
      declaredResources: [declared, repo("*"), git.resource("organization", { connector: host, id: "jive-sh" }), { ...declared, provider: "other" }],
      answer: (call) => {
        if (call.name === "update") enabled = true;
        if (call.name === "get") return { status: "found", resource: { id: idOf(call), immutableId: "42", ...(enabled ? ready.resource : fields) } };
        return ready;
      },
    });
    expect(connectors.reconcileDeclaredResources).toHaveProperty("isInternal", true);
    expect(connectors.reconcileDeclaredResources).not.toHaveProperty("isPublic", true);
    expect(await app.action(action, {})).toEqual({ ...counts, applied: 1 });
    expect(named(calls, "allow")).toEqual([]);
    expect(named(calls, "get")).toEqual([{ mount: GITHUB.mount, name: "get", args: { id: declared.id, connection: "gh-1", organization: ORGANIZATION } }]);
    expect(named(calls, "update")).toEqual([
      { mount: GITHUB.mount, name: "update", args: { id: "42", connection: "gh-1", organization: ORGANIZATION, changes: { requireSignedCommits: true } } },
    ]);
    expect(await app.action(action, {})).toEqual({ ...counts, alreadyEnabled: 1 });
    expect(named(calls, "get")).toHaveLength(2);
    expect(named(calls, "update")).toHaveLength(1);
    expect(activeGrants.size).toBe(0);
  });

  const sshKey = { _tag: "OrganizationSshKey", step: "Add the SSH key" };
  const assigned = { mount: GITHUB.mount, repositoryId: "987654321", connection: "gh-2" };

  test.each([
    { writer: "gh-1", maybePin: Option.none<typeof assigned>() },
    { writer: "gh-2", maybePin: Option.some(assigned) },
  ])("skips signed commits when writer $writer has incomplete SSH key setup", async ({ writer, maybePin }) => {
    const { app, calls, activeGrants } = await start({
      ...SERVER,
      connectors: [{ ...GITHUB, connections: ["gh-1", "gh-2"] }],
      declaredResources: [declared],
      maybePin,
      setupByConnection: new Map([[writer, [{ _tag: "FutureStep" }, sshKey]]]),
    });
    expect(await app.action(action, {})).toEqual({ ...counts, skipped: 1, warnings: [{ repository: declared.id, reason: SIGNATURE_WARNINGS.sshKey }] });
    expect(named(calls, "get").map(({ args }) => args["connection"])).toEqual(["gh-1"]);
    expect(named(calls, "update")).toEqual([]);
    expect(named(calls, "allow")).toEqual([]);
    expect(activeGrants.size).toBe(0);
  });

  test.each([
    { state: "completed SSH key setup", steps: [{ ...sshKey, completedAt: 1234 }] },
    { state: "no setup field", steps: [] },
    { state: "an incomplete passkey step", steps: [{ _tag: "OrganizationPasskey" }] },
    { state: "an unknown step", steps: [{ _tag: "FutureStep" }] },
  ])("enables signed commits for the assigned writer with $state even when the reader lacks an SSH key", async ({ steps }) => {
    const setupByConnection = new Map<string, ReadonlyArray<object>>([["gh-1", [sshKey]]]);
    if (steps.length > 0) setupByConnection.set(assigned.connection, steps);
    const { app, calls, activeGrants } = await start({
      ...SERVER,
      connectors: [{ ...GITHUB, connections: ["gh-1", "gh-2"] }],
      declaredResources: [declared],
      maybePin: Option.some(assigned),
      setupByConnection,
      answer: (call) => (call.name === "update" ? ready : SERVER.answer(call)),
    });
    expect(await app.action(action, {})).toEqual({ ...counts, applied: 1 });
    expect(named(calls, "update").map(({ args }) => args["connection"])).toEqual([assigned.connection]);
    expect(activeGrants.size).toBe(0);
  });

  test("reports already enabled without warning even when SSH key setup is incomplete", async () => {
    const { app, calls, activeGrants } = await start({
      ...SERVER,
      declaredResources: [declared],
      setupByConnection: new Map([["gh-1", [sshKey]]]),
      answer: (call) => (call.name === "get" ? { status: "found", resource: { id: declared.id, immutableId: "42", ...ready.resource } } : SERVER.answer(call)),
    });
    expect(await app.action(action, {})).toEqual({ ...counts, alreadyEnabled: 1 });
    expect(named(calls, "update")).toEqual([]);
    expect(activeGrants.size).toBe(0);
  });

  test("skips a disconnected mount even when another connector has an account", async () => {
    const { app, calls } = await start({ ...SERVER, connectors: [{ ...GITHUB, connections: [] }, NPM], declaredResources: [declared] });
    expect(await app.action(action, {})).toEqual({ ...counts, skipped: 1 });
    expect(calls).toEqual([]);
  });

  test("never updates a replacement repository under the declared name", async () => {
    const { app, calls } = await start({ ...SERVER, declaredResources: [{ ...declared, maybeImmutableId: Option.some("123") }] });
    expect(await app.action(action, {})).toEqual({ ...counts, skipped: 1, warnings: [{ repository: declared.id, reason: SIGNATURE_WARNINGS.identity }] });
    expect(named(calls, "update")).toEqual([]);
  });

  test.each([
    { state: "connected", connections: ["gh-1", "gh-2"], writers: ["gh-2"] },
    { state: "disconnected", connections: ["gh-1"], writers: [] },
  ])("uses only the repository's assigned writer when it is $state", async ({ connections, writers }) => {
    const { app, calls } = await start({
      ...SERVER,
      connectors: [{ ...GITHUB, connections }],
      declaredResources: [declared],
      maybePin: Option.some(assigned),
      answer: (call) => (call.name === "update" ? ready : SERVER.answer(call)),
    });
    const result = await app.action(action, {});
    expect(named(calls, "update").map(({ args }) => args["connection"])).toEqual([...writers]);
    const warning = { repository: declared.id, reason: SIGNATURE_WARNINGS.account };
    expect(result).toEqual(writers.length === 0 ? { ...counts, skipped: 1, warnings: [warning] } : { ...counts, applied: 1 });
  });

  test("keeps processing after a refusal, an older validator and a missing repository, without echoing credentials", async () => {
    const immutableOf = (name: unknown) => `imm:${String(name)}`;
    const { app, calls, activeGrants } = await start({
      ...SERVER,
      declaredResources: [repo("org/private"), repo("org/legacy"), repo("org/missing"), declared],
      answer: (call) => {
        if (call.name === "get" && idOf(call) === "org/missing") return { status: "missing" };
        if (call.name === "get") return { status: "found", resource: { id: idOf(call), immutableId: immutableOf(idOf(call)) } };
        if (call.name !== "update") return SERVER.answer(call);
        if (idOf(call) === immutableOf("org/private")) return { status: "refused", reason: "plan denied, token=secret" };
        if (idOf(call) === immutableOf("org/legacy")) throw new Error("ArgumentValidationError: requireSignedCommits, token=secret");
        return ready;
      },
    });
    expect(await app.action(action, {})).toEqual({
      applied: 1,
      alreadyEnabled: 0,
      skipped: 3,
      warnings: [
        { repository: "org/private", reason: SIGNATURE_WARNINGS.refused },
        { repository: "org/legacy", reason: SIGNATURE_WARNINGS.update },
        { repository: "org/missing", reason: SIGNATURE_WARNINGS.read },
      ],
    });
    expect(named(calls, "update").map(idOf)).toEqual([immutableOf("org/private"), immutableOf("org/legacy"), immutableOf(declared.id)]);
    expect(activeGrants.size).toBe(0);
  });
});

describe("what a connector is asked", () => {
  test("only the deployment's admin can run it", async () => {
    const { connectors } = await start(SERVER);
    expect(connectors.runDeploySetup).toHaveProperty("isInternal", true);
    expect(connectors.runDeploySetup).not.toHaveProperty("isPublic", true);
    expect(Object.keys(connectors.ci).filter((path) => path.toLowerCase().includes("setup"))).toEqual([]);
  });

  test("its setup directly with { connection, organization, ... } and zero connector grants or caller", async () => {
    const { setUp, calls, activeGrants } = await start(SERVER);
    const report = await setUp({
      ...PACKAGE,
      setup: { resources: { repository: { ...repository, parts: { owner: "jive-sh" } } }, args: { access: "public", workflowFile: "pipeline.yml" } },
    });
    expect(report).toEqual({
      status: "ready",
      results: [
        {
          ...packageNamed("@jive-sh/jive"),
          status: "ready",
          connection: {
            ref: "npm.default",
            connector: "npm",
            id: "default",
            mount: "packageRegistryNpm",
            connectionId: "packageRegistryNpm:npm-1",
            source: "default",
          },
          resource: { id: "@jive-sh/jive" },
        },
      ],
    });
    expect(calls).toEqual([
      { mount: "github", name: "get", args: { connection: "gh-1", organization: ORGANIZATION, id: "jive-sh/jive" } },
      {
        mount: "packageRegistryNpm",
        name: "setup",
        args: {
          connection: "npm-1",
          organization: ORGANIZATION,
          id: "@jive-sh/jive",
          repository: { ...repository, system: "github", parts: { owner: "jive-sh" }, immutableId: "987654321" },
          access: "public",
          workflowFile: "pipeline.yml",
        },
      },
    ]);
    expect(named(calls, "allow")).toEqual([]);
    expect(activeGrants.size).toBe(0);
  });

  test("nothing for no resources", async () => {
    const { setUp, calls } = await start(SERVER);
    expect(await setUp()).toEqual({ status: "ready", results: [] });
    expect(calls).toEqual([]);
  });

  test("fails closed when setup throws without leaking error text or writing connector grants", async () => {
    const { setUp, calls } = await start({
      ...SERVER,
      answer: ({ name }) => {
        if (name === "setup") throw new Error("secret-credential");
      },
    });
    const report = await setUp(target("one"));
    expect(outcomes(report)).toEqual(["refused: Running targets:setup on acme-cloud failed."]);
    expect(JSON.stringify(report)).not.toContain("secret-credential");
    expect(named(calls, "allow")).toEqual([]);
  });
});

describe("which connection is used", () => {
  const twoOfNpm = {
    ...SERVER,
    connectors: [GITHUB, { ...NPM, connections: ["npm-1", "npm-2"] }],
    aliases: [
      { connector: "npm", mount: "packageRegistryNpm", alias: "first", connectionId: "packageRegistryNpm:npm-1" },
      { connector: "npm", mount: "packageRegistryNpm", alias: "second", connectionId: "packageRegistryNpm:npm-2" },
    ],
  };
  const secondNpm = { ref: "npm.second", connector: "npm", id: "second", mount: "packageRegistryNpm", connectionId: "packageRegistryNpm:npm-2" };

  test.each([
    { connector: "npm.second" },
    { connector: "NPM.second" },
    { connector: "npm.npm-2" },
    { connector: "packageRegistryNpm.second" },
    { connector: "packageRegistryNpm:npm-2" },
  ])("the one the resource names, $connector", async ({ connector }) => {
    const { setUp, calls } = await start(twoOfNpm);
    expect((await setUp({ ...PACKAGE, connector })).results).toMatchObject([{ status: "ready", connection: { ...secondNpm, source: "explicit" } }]);
    expect(named(calls, "setup").map(({ args }) => args["connection"])).toEqual(["npm-2"]);
  });

  test("the provider's default, where the resource names none", async () => {
    const { setUp } = await start({ ...twoOfNpm, defaults: [{ provider: "package-registry", connectionId: "packageRegistryNpm:npm-2" }] });
    expect((await setUp(PACKAGE)).results).toMatchObject([{ status: "ready", connection: { ...secondNpm, source: "default" } }]);
  });

  test("none of several, with no default", async () => {
    const { setUp, calls } = await start(twoOfNpm);
    expect(outcomes(await setUp(PACKAGE))).toEqual([
      "refused: Multiple active connections provide package-registry.package; configure a default for package-registry or declare an explicit connector reference.",
    ]);
    expect(calls).toEqual([]);
  });

  test.each([
    { name: "has ended", connectionId: "packageRegistryNpm:gone" },
    { name: "doesn't provide the resource", connectionId: "github:gh-1" },
  ])("the only one there is, when the default $name", async ({ connectionId }) => {
    const { setUp } = await start({ ...SERVER, defaults: [{ provider: "package-registry", connectionId }] });
    expect((await setUp(PACKAGE)).results).toMatchObject([{ status: "ready", connection: { connectionId: "packageRegistryNpm:npm-1", source: "default" } }]);
  });

  test.each([
    { connector: "github.default", reason: "Connection github.default does not provide package-registry.package." },
    { connector: "npm.gone", reason: "Connection npm.gone is not an active connection of this organization." },
    { connector: "github.default more", reason: "Connection github.default more is not an active connection of this organization." },
    { connector: "npm", reason: "Connection npm is not an active connection of this organization." },
  ])("never $connector for a package", async ({ connector, reason }) => {
    const { setUp, calls } = await start(SERVER);
    expect(outcomes(await setUp({ ...PACKAGE, connector }))).toEqual([`refused: ${reason}`]);
    expect(calls).toEqual([]);
  });

  test("none, where the organization has no connection for the provider", async () => {
    const { setUp } = await start({ ...SERVER, connectors: [GITHUB, NPM, { ...VENDOR, connections: [] }] });
    expect(outcomes(await setUp(target("one")))).toEqual(["refused: No active connection provides custom-service.target for this organization."]);
  });
});

describe("the resources a setup links", () => {
  test("name their system where a connection tells it, and no system where none does", async () => {
    const { setUp, calls } = await start({ ...SERVER, connectors: [{ ...GITHUB, connections: [] }, NPM] });
    expect(outcomes(await setUp(PACKAGE))).toEqual(["ready"]);
    expect(named(calls, "setup").map(({ args }) => args["repository"])).toEqual([repository]);
  });

  test("are refused when the connection they name isn't there", async () => {
    const { setUp, calls } = await start({ ...SERVER, connectors: [{ ...GITHUB, connections: [] }, NPM] });
    expect(outcomes(await setUp({ ...PACKAGE, setup: { resources: { repository: { ...repository, connector: "github.default" } } } }))).toEqual([
      'refused: Setup resource argument "repository": Connection github.default is not an active connection of this organization.',
    ]);
    expect(calls).toEqual([]);
  });

  const linking = (resources: Readonly<Record<string, typeof repository>>) => ({ ...PACKAGE, setup: { resources } });
  test.each([
    {
      name: "one it needs is missing",
      resource: linking({}),
      reason: 'Missing required setup resource argument "repository" (git-host.repository) for package-registry.package.',
    },
    {
      name: "one isn't in the contract",
      resource: linking({ repository, other: repository }),
      reason: 'Unknown setup resource argument "other" for package-registry.package.',
    },
    {
      name: "one is of another kind",
      resource: linking({ repository: { provider: "package-registry", resourceType: "package", id: "@jive-sh/other" } }),
      reason: 'Setup resource argument "repository" expects git-host.repository, got package-registry.package.',
    },
    {
      name: "one's id has a space around it",
      resource: linking({ repository: { ...repository, id: "jive-sh/jive " } }),
      reason: 'Setup resource argument "repository" has an invalid resource id.',
    },
  ])("are refused when $name", async ({ resource, reason }) => {
    const { setUp, calls } = await start(SERVER);
    expect(outcomes(await setUp(resource))).toEqual([`refused: ${reason}`]);
    expect(calls).toEqual([]);
  });
});

describe("what is never run", () => {
  test.each([
    { name: "a resource with an id that isn't one", resource: { ...target("one"), name: "bad", id: "one\u0000" }, reason: 'Invalid resource id for "bad".' },
    { name: "a resource with a blank id", resource: { ...target("one"), name: "bad", id: " " }, reason: 'Invalid resource id for "bad".' },
    {
      name: "a provider of another form",
      resource: { ...target("one"), provider: "Custom service" },
      reason: 'Invalid resource provider or type "Custom service.target".',
    },
    {
      name: "a type of another form",
      resource: { ...target("one"), resourceType: "constructor" },
      reason: 'Invalid resource provider or type "custom-service.constructor".',
    },
    {
      name: "a resource whose type has no setup",
      resource: { ...repository, name: "bad", setup: {} },
      reason: "git-host.repository does not declare a setup operation on github.",
    },
  ])("$name", async ({ resource, reason }) => {
    const { setUp, calls } = await start(SERVER);
    expect(outcomes(await setUp(resource))).toEqual([`refused: ${reason}`]);
    expect(calls).toEqual([]);
  });

  test("a resource that declares no setup, which is no failure", async () => {
    const { setUp, calls } = await start(SERVER);
    expect(await setUp({ ...repository, name: "source" })).toEqual({
      status: "ready",
      results: [{ ...repository, name: "source", status: "skipped", reason: "No setup declared for this resource." }],
    });
    expect(calls).toEqual([]);
  });

  test.each([
    { name: "authorized in a way this server doesn't know", contract: { authorizeAt: "elsewhere" } },
    { name: "that needs no permission", contract: { requires: "" } },
    { name: "that lists no resources", contract: { resourceArguments: "none" } },
  ])("a setup $name", async ({ contract }) => {
    const { setUp, calls } = await start(withContract(contract));
    expect(outcomes(await setUp({ ...ONE, setup: {} }))).toEqual(["refused: Connector acme-cloud does not expose connection.schema."]);
    expect(calls).toEqual([]);
  });

  test("a setup of a connector that doesn't say what it takes", async () => {
    const { setUp, calls } = await start({ ...SERVER, connectors: [{ ...VENDOR, saysItsSchema: false }] });
    expect(outcomes(await setUp(target("one")))).toEqual(["refused: Connector acme-cloud does not expose connection.schema."]);
    expect(calls).toEqual([]);
  });

  test.each([{ module: "connection" }, { module: "deviceSignIn" }, { module: "passkeyReference" }, { module: "_targets" }])(
    "a setup in the module $module",
    async ({ module }) => {
      const { setUp, calls } = await start(withContract({}, module));
      expect(outcomes(await setUp({ ...ONE, setup: {} }))).toEqual([`refused: Module "${module}" is not a callable resource module.`]);
      expect(calls).toEqual([]);
    },
  );

  test("a setup the app's components don't have", async () => {
    // Convex's own components answer every name, so only an app that lists its components' functions can tell.
    const vendor = Option.getOrThrow(Option.fromUndefinedOr(componentsGeneric()["customVendor"]));
    const connection = Option.getOrThrow(Option.fromUndefinedOr(vendor["connection"]));
    const { setUp, calls } = await start({ ...SERVER, connectors: [VENDOR], components: { customVendor: { connection, targets: {} } } });
    expect(outcomes(await setUp(target("one")))).toEqual(["refused: Connector acme-cloud does not expose targets:setup for custom-service.target."]);
    expect(calls).toEqual([]);
  });

  test("a resource after one it depends on was refused, while the others go on", async () => {
    const { setUp, calls } = await start({
      ...SERVER,
      answer: (call) => (idOf(call) === "upstream" ? { status: "refused", reason: "No." } : { status: "ready" }),
    });
    const report = await setUp(
      target("upstream"),
      { ...target("downstream"), dependsOn: ["upstream"] },
      { ...target("last"), dependsOn: ["downstream"] },
      target("unrelated"),
    );
    expect(report.status).toBe("refused");
    expect(outcomes(report)).toEqual([
      "refused: No.",
      'refused: Dependency "upstream" failed setup.',
      'refused: Dependency "downstream" failed setup.',
      "ready",
    ]);
    expect(named(calls, "setup").map(idOf)).toEqual(["upstream", "unrelated"]);
  });
});

describe("the arguments a manifest gives", () => {
  test.each([
    { name: "one the contract needs is missing", args: {}, reason: 'Missing required setup argument "region" for custom-service.target.' },
    { name: "one isn't in the contract", args: { region: "x", zone: "y" }, reason: 'Unknown setup argument "zone" for custom-service.target.' },
    { name: "one is of another type", args: { region: 1 }, reason: 'Invalid value for setup argument "region" on custom-service.target.' },
    {
      name: "one is a resource the setup links",
      args: { region: "x", upstream: "y" },
      reason: 'Setup argument "upstream" is a resource argument and must be passed in setup.resources.',
    },
  ])("are refused when $name", async ({ args, reason }) => {
    const { setUp, calls } = await start(SERVER);
    expect(outcomes(await setUp({ ...target("one"), setup: { args } }))).toEqual([`refused: ${reason}`]);
    expect(calls).toEqual([]);
  });

  test.each([{ name: "caller" }, { name: "connection" }, { name: "organization" }, { name: "id" }, { name: "constructor" }])(
    "never stand in for the server's own $name, even in a contract that takes one",
    async ({ name }) => {
      const { setUp, calls } = await start(withContract({ args: { [name]: { fieldType: { type: "any" }, optional: true } } }));
      expect(outcomes(await setUp({ ...ONE, setup: { args: { [name]: "x" } } }))).toEqual([
        `refused: Setup argument "${name}" is reserved by the organization server.`,
      ]);
      expect(calls).toEqual([]);
    },
  );

  const text = { type: "string" };
  const PORT = { type: "object", value: { port: { fieldType: { type: "number" }, optional: false }, host: { fieldType: text, optional: true } } };
  test.each([
    { type: "null", fieldType: { type: "null" }, fits: [NULL], unfit: [0, "", false] },
    { type: "boolean", fieldType: { type: "boolean" }, fits: [true, false], unfit: [0, "true", NULL] },
    { type: "string", fieldType: text, fits: ["", "x"], unfit: [1, NULL, ["x"]] },
    { type: "id", fieldType: { type: "id", tableName: "x" }, fits: ["x"], unfit: [1] },
    { type: "number", fieldType: { type: "number" }, fits: [0, 1.5], unfit: ["1", NULL, Infinity, NaN, 1n] },
    { type: "bigint", fieldType: { type: "bigint" }, fits: [1n], unfit: [1, "1"] },
    { type: "literal", fieldType: { type: "literal", value: "a" }, fits: ["a"], unfit: ["b", NULL] },
    { type: "array", fieldType: { type: "array", value: text }, fits: [[], ["a"]], unfit: [["a", 1], "a", { 0: "a" }] },
    { type: "union", fieldType: { type: "union", value: [text, { type: "null" }] }, fits: ["a", NULL], unfit: [1] },
    {
      type: "record",
      fieldType: { type: "record", keys: text, values: { fieldType: text, optional: false } },
      fits: [{}, { a: "b" }],
      unfit: [{ a: 1 }, ["b"], NULL],
    },
    {
      type: "object",
      fieldType: PORT,
      fits: [{ port: 1 }, { port: 1, host: "x" }],
      unfit: [{}, { port: "1" }, { port: 1, host: 2 }, { port: 1, other: 2 }, [1], NULL],
    },
    { type: "any", fieldType: { type: "any" }, fits: [NULL, 1, { a: [] }], unfit: [] },
    { type: "a kind it doesn't know", fieldType: { type: "date" }, fits: [NULL, 1], unfit: [] },
  ])("fit the contract's type: $type", async ({ fieldType, fits, unfit }) => {
    const { setUp, calls } = await start(withContract({ args: { value: { fieldType, optional: false } } }));
    const giving = (value: unknown, index: number) => ({ ...ONE, name: `${index}`, setup: { args: { value } } });
    expect(outcomes(await setUp(...fits.map(giving)))).toEqual(fits.map(() => "ready"));
    expect(named(calls, "setup").map(({ args }) => args["value"])).toEqual([...fits]);
    expect(outcomes(await setUp(...unfit.map(giving)))).toEqual(unfit.map(() => 'refused: Invalid value for setup argument "value" on custom-service.target.'));
  });
});

describe("what a connector answers", () => {
  const invalid = (status: string) => `refused: Connector acme-cloud returned an invalid ${status} result.`;
  const unreadable = "refused: Connector acme-cloud returned an unreadable setup result for custom-service.target.";
  const approval = { status: "passkeyApproval", reason: "Approve", url: "https://example.test/passkey", rpId: "example.test" };
  const answers: ReadonlyArray<{ readonly answer: object; readonly report: string; readonly said: object }> = [
    { answer: { status: "ready" }, report: "ready", said: { status: "ready" } },
    { answer: { status: "ready", resource: { id: 1 }, more: 1 }, report: "ready", said: { status: "ready", resource: { id: 1 } } },
    { answer: { status: "inProgress", retryAfterSeconds: 30 }, report: "attention", said: { status: "inProgress", retryAfterSeconds: 30 } },
    {
      answer: { status: "personNeeded", reason: "Confirm", url: "https://example.test" },
      report: "attention",
      said: { status: "personNeeded", reason: "Confirm", url: "https://example.test" },
    },
    { answer: approval, report: "attention", said: approval },
    { answer: { ...approval, passkeyId: "pk-1" }, report: "attention", said: { ...approval, passkeyId: "pk-1" } },
    { answer: { status: "refused", reason: "No." }, report: "refused", said: { status: "refused", reason: "No." } },
    { answer: { status: "refused", reason: "" }, report: "refused", said: { status: "refused", reason: "Connector acme-cloud refused setup." } },
  ];
  test.each([...answers])("goes on to the deploy: $answer", async ({ answer, report, said }) => {
    const { setUp } = await start({ ...SERVER, answer: () => answer });
    const connection = {
      ref: "acme-cloud.default",
      connector: "acme-cloud",
      id: "default",
      mount: "customVendor",
      connectionId: "customVendor:acme-1",
      source: "default",
    };
    expect<unknown>(await setUp({ ...ONE, setup: { args: { region: "x" } } })).toEqual({ status: report, results: [{ ...ONE, connection, ...said }] });
  });

  test.each([
    { answer: NULL, outcome: unreadable },
    { answer: "ready", outcome: unreadable },
    { answer: { resource: { id: 1 } }, outcome: unreadable },
    { answer: { status: "done" }, outcome: 'refused: Connector acme-cloud returned unknown setup status "done".' },
    { answer: { status: "inProgress" }, outcome: invalid("inProgress") },
    { answer: { status: "inProgress", retryAfterSeconds: Infinity }, outcome: invalid("inProgress") },
    { answer: { status: "personNeeded", reason: "Confirm" }, outcome: invalid("personNeeded") },
    { answer: { status: "personNeeded", url: "https://example.test" }, outcome: invalid("personNeeded") },
    { answer: { status: "personNeeded", reason: "Confirm", url: 1 }, outcome: invalid("personNeeded") },
    { answer: { status: "passkeyApproval", reason: "Approve", url: "https://example.test" }, outcome: invalid("passkeyApproval") },
    { answer: { ...approval, rpId: 1 }, outcome: invalid("passkeyApproval") },
    { answer: { ...approval, passkeyId: 1 }, outcome: invalid("passkeyApproval") },
  ])("is a refusal when the deploy couldn't read it: $answer", async ({ answer, outcome }) => {
    const { setUp } = await start({ ...SERVER, answer: () => answer });
    const report = await setUp(target("one"));
    expect(report.status).toBe("refused");
    expect(outcomes(report)).toEqual([outcome]);
  });
});

describe("resolving a linked resource's immutable id", () => {
  test("omits immutableId when the linked resource's get returns found without one", async () => {
    const { setUp, calls, activeGrants } = await start({
      ...SERVER,
      answer: (call) => (call.name === "get" ? { status: "found", resource: { id: idOf(call) } } : { status: "ready", resource: { id: idOf(call) } }),
    });
    expect(outcomes(await setUp(PACKAGE))).toEqual(["ready"]);
    expect(named(calls, "setup").map(({ args }) => args["repository"])).toEqual([{ ...repository, system: "github" }]);
    expect(named(calls, "allow")).toEqual([]);
    expect(activeGrants.size).toBe(0);
  });

  test.each([
    { name: "a number", immutableId: 987654321, leaked: ["987654321"] },
    { name: "an object", immutableId: { raw: "secret-object-id" }, leaked: ["secret-object-id"] },
    { name: "an array", immutableId: ["secret-array-id"], leaked: ["secret-array-id"] },
    { name: "a boolean", immutableId: true, leaked: [] },
    { name: "null", immutableId: NULL, leaked: [] },
  ])("fails closed without leaking the value when linked get reports non-string immutableId ($name)", async ({ immutableId, leaked }) => {
    const { setUp, calls, activeGrants } = await start({
      ...SERVER,
      answer: (call) =>
        call.name === "get" ? { status: "found", resource: { id: idOf(call), immutableId } } : { status: "ready", resource: { id: idOf(call) } },
    });
    const report = await setUp(PACKAGE);
    expect(report.status).toBe("refused");
    expect(outcomes(report)).toEqual(['refused: Connector github returned an invalid immutableId for linked resource "repository" (git-host.repository).']);
    for (const fragment of leaked) expect(JSON.stringify(report)).not.toContain(fragment);
    expect(calls.filter(({ mount }) => mount === "packageRegistryNpm")).toEqual([]);
    expect(named(calls, "allow")).toEqual([]);
    expect(activeGrants.size).toBe(0);
  });

  test.each([
    { name: "blank", immutableId: "", leaked: [] },
    { name: "whitespace-only", immutableId: "   ", leaked: ["   "] },
    { name: "padded", immutableId: " 987654321 ", leaked: ["987654321"] },
    { name: "control characters", immutableId: "secret-987\u0000", leaked: ["secret-987"] },
    { name: "a newline", immutableId: "../secret-id\nforged", leaked: ["../secret-id", "forged"] },
    { name: "a format character", immutableId: "secret\u200bid", leaked: ["secret\u200bid"] },
  ])("fails closed without leaking the value when linked get reports unsafe string immutableId ($name)", async ({ immutableId, leaked }) => {
    const { setUp, calls, activeGrants } = await start({
      ...SERVER,
      answer: (call) =>
        call.name === "get" ? { status: "found", resource: { id: idOf(call), immutableId } } : { status: "ready", resource: { id: idOf(call) } },
    });
    const report = await setUp(PACKAGE);
    expect(report.status).toBe("refused");
    expect(outcomes(report)).toEqual(['refused: Connector github returned an invalid immutableId for linked resource "repository" (git-host.repository).']);
    for (const fragment of leaked) expect(JSON.stringify(report)).not.toContain(fragment);
    expect(calls.filter(({ mount }) => mount === "packageRegistryNpm")).toEqual([]);
    expect(named(calls, "allow")).toEqual([]);
    expect(activeGrants.size).toBe(0);
  });

  test.each([
    { name: "its schema omits requires.get", github: { ...GITHUB, maybeGetPermission: Option.none() } },
    { name: "its schema omits requires altogether", github: { ...GITHUB, omitsRequires: true } },
    { name: "its connector exposes no connection.schema", github: { ...GITHUB, saysItsSchema: false } },
  ])("skips lookup and omits immutableId when $name", async ({ github }) => {
    const { setUp, calls, activeGrants } = await start({ ...SERVER, connectors: [github, NPM] });
    expect(outcomes(await setUp(PACKAGE))).toEqual(["ready"]);
    expect(calls.filter(({ mount }) => mount === "github")).toEqual([]);
    expect(named(calls, "setup").map(({ args }) => args["repository"])).toEqual([{ ...repository, system: "github" }]);
    expect(activeGrants.size).toBe(0);
  });

  test.each([
    { name: "missing", reply: { status: "missing" }, reason: 'Linked resource "repository" (git-host.repository "jive-sh/jive") was not found on github.' },
    {
      name: "refused with reason",
      reply: { status: "refused", reason: "No repository access." },
      reason: 'Connector github refused reading linked resource "repository": No repository access.',
    },
    { name: "refused with empty reason", reply: { status: "refused", reason: "" }, reason: 'Connector github refused reading linked resource "repository".' },
    {
      name: "unreadable (null)",
      reply: NULL,
      reason: 'Connector github returned an unreadable lookup result for linked resource "repository" (git-host.repository).',
    },
    { name: "unknown status", reply: { status: "gone" }, reason: 'Connector github returned unknown lookup status "gone" for linked resource "repository".' },
    {
      name: "found without resource",
      reply: { status: "found" },
      reason: 'Connector github returned an invalid found result for linked resource "repository" (git-host.repository).',
    },
    {
      name: "found with null resource",
      reply: { status: "found", resource: NULL },
      reason: 'Connector github returned an invalid found result for linked resource "repository" (git-host.repository).',
    },
    {
      name: "found with array resource",
      reply: { status: "found", resource: [] },
      reason: 'Connector github returned an invalid found result for linked resource "repository" (git-host.repository).',
    },
  ])("fails closed and never calls setup when linked get returns $name", async ({ reply, reason }) => {
    const { setUp, calls, activeGrants } = await start({
      ...SERVER,
      answer: (call) => (call.name === "get" ? reply : { status: "ready" }),
    });
    const report = await setUp(PACKAGE);
    expect(report.status).toBe("refused");
    expect(outcomes(report)).toEqual([`refused: ${reason}`]);
    expect(calls.filter(({ mount }) => mount === "packageRegistryNpm")).toEqual([]);
    expect(named(calls, "allow")).toEqual([]);
    expect(activeGrants.size).toBe(0);
  });

  test("fails closed without leaking error text and never calls setup when linked get throws", async () => {
    const { setUp, calls, activeGrants } = await start({
      ...SERVER,
      answer: (call) => {
        if (call.name === "get") throw new Error("secret-github-token");
        return { status: "ready" };
      },
    });
    const report = await setUp(PACKAGE, { ...target("downstream"), dependsOn: [PACKAGE.name] });
    expect(report.status).toBe("refused");
    expect(outcomes(report)).toEqual([
      'refused: Reading linked resource "repository" via repositories:get on github failed.',
      `refused: Dependency "${PACKAGE.name}" failed setup.`,
    ]);
    expect(JSON.stringify(report)).not.toContain("secret-github-token");
    expect(named(calls, "setup")).toEqual([]);
    expect(named(calls, "allow")).toEqual([]);
    expect(activeGrants.size).toBe(0);
  });

  test("fails closed before calling anything when linked schema declares requires.get but components omit get", async () => {
    const github = Option.getOrThrow(Option.fromUndefinedOr(componentsGeneric()["github"]));
    const connection = Option.getOrThrow(Option.fromUndefinedOr(github["connection"]));
    const npmComponent = Option.getOrThrow(Option.fromUndefinedOr(componentsGeneric()["packageRegistryNpm"]));
    const { setUp, calls } = await start({
      ...SERVER,
      connectors: [GITHUB, NPM],
      components: {
        github: { connection, repositories: {} },
        packageRegistryNpm: npmComponent,
      },
    });
    const report = await setUp(PACKAGE);
    expect(report.status).toBe("refused");
    expect(outcomes(report)).toEqual([
      'refused: Setup resource argument "repository": connector github does not expose repositories:get for git-host.repository.',
    ]);
    expect(calls).toEqual([]);
  });

  test("fails closed when linked schema declares requires.get on a component that does not export get", async () => {
    const { setUp, calls, activeGrants } = await start({
      ...SERVER,
      connectors: [{ ...GITHUB, exportsGet: false }, NPM],
    });
    const report = await setUp(PACKAGE);
    expect(report.status).toBe("refused");
    expect(outcomes(report)).toEqual(['refused: Reading linked resource "repository" via repositories:get on github failed.']);
    expect(named(calls, "setup")).toEqual([]);
    expect(named(calls, "allow")).toEqual([]);
    expect(activeGrants.size).toBe(0);
  });

  test.each([{ module: "connection" }, { module: "deviceSignIn" }, { module: "passkeyReference" }, { module: "_repositories" }])(
    "fails closed when linked schema declares requires.get in module $module",
    async ({ module }) => {
      const { setUp, calls } = await start({
        ...SERVER,
        connectors: [{ ...GITHUB, module }, NPM],
      });
      const report = await setUp(PACKAGE);
      expect(report.status).toBe("refused");
      expect(outcomes(report)).toEqual([`refused: Setup resource argument "repository": module "${module}" is not a callable resource module.`]);
      expect(calls).toEqual([]);
    },
  );

  test("resolves multiple linked resources directly with { connection, organization }, propagating immutableId only where supplied", async () => {
    const SITE: FakeConnector = {
      mount: "pages",
      system: "pages-host",
      provider: "static-site-host",
      resourceType: "site",
      module: "sites",
      maybeSetup: Option.none(),
      maybeGetPermission: Option.some("publish"),
      omitsRequires: false,
      exportsGet: true,
      exportsResolve: false,
      saysItsSchema: true,
      connections: ["pages-1"],
    };
    const MULTI_SETUP = {
      ...PACKAGE_SETUP,
      resourceArguments: [
        { argument: "repository", provider: "git-host", resourceType: "repository", optional: false },
        { argument: "site", provider: "static-site-host", resourceType: "site", optional: false },
      ],
    };
    const { setUp, calls, activeGrants } = await start({
      ...SERVER,
      connectors: [GITHUB, SITE, { ...NPM, maybeSetup: Option.some(MULTI_SETUP) }],
      aliases: [...SERVER.aliases, { connector: "pages-host", mount: "pages", alias: "default", connectionId: "pages:pages-1" }],
    });
    const site = { provider: "static-site-host", resourceType: "site", id: "jive-sh/site" };
    const report = await setUp({ ...packageNamed("@jive-sh/jive"), setup: { resources: { repository, site } } });
    expect(report.status).toBe("ready");
    expect(named(calls, "setup").map(({ args }) => ({ repository: args["repository"], site: args["site"] }))).toEqual([
      {
        repository: { ...repository, system: "github", immutableId: "987654321" },
        site: { ...site, system: "pages-host" },
      },
    ]);
    expect(named(calls, "get")).toEqual([
      { mount: "github", name: "get", args: { connection: "gh-1", organization: ORGANIZATION, id: "jive-sh/jive" } },
      { mount: "pages", name: "get", args: { connection: "pages-1", organization: ORGANIZATION, id: "jive-sh/site" } },
    ]);
    expect(named(calls, "allow")).toEqual([]);
    expect(activeGrants.size).toBe(0);
  });

  test("fails closed with zero connector grants when the second of two linked lookups fails", async () => {
    const SITE: FakeConnector = {
      mount: "pages",
      system: "pages-host",
      provider: "static-site-host",
      resourceType: "site",
      module: "sites",
      maybeSetup: Option.none(),
      maybeGetPermission: Option.some("publish"),
      omitsRequires: false,
      exportsGet: true,
      exportsResolve: false,
      saysItsSchema: true,
      connections: ["pages-1"],
    };
    const MULTI_SETUP = {
      ...PACKAGE_SETUP,
      resourceArguments: [
        { argument: "repository", provider: "git-host", resourceType: "repository", optional: false },
        { argument: "site", provider: "static-site-host", resourceType: "site", optional: false },
      ],
    };
    const { setUp, calls, activeGrants } = await start({
      ...SERVER,
      connectors: [GITHUB, SITE, { ...NPM, maybeSetup: Option.some(MULTI_SETUP) }],
      aliases: [...SERVER.aliases, { connector: "pages-host", mount: "pages", alias: "default", connectionId: "pages:pages-1" }],
      answer: (call) => (call.mount === "pages" && call.name === "get" ? { status: "missing" } : SERVER.answer(call)),
    });
    const site = { provider: "static-site-host", resourceType: "site", id: "jive-sh/site" };
    const report = await setUp({ ...packageNamed("@jive-sh/jive"), setup: { resources: { repository, site } } });
    expect(report.status).toBe("refused");
    expect(outcomes(report)).toEqual(['refused: Linked resource "site" (static-site-host.site "jive-sh/site") was not found on pages-host.']);
    expect(calls.filter(({ mount }) => mount === "packageRegistryNpm")).toEqual([]);
    expect(activeGrants.size).toBe(0);
  });

  test("rejects caller-supplied immutableId in runDeploySetup arguments", async () => {
    const { app, reference, calls } = await start(SERVER);
    const rawAction = makeFunctionReference<"action", { readonly resources: ReadonlyArray<unknown> }, DeploySetupReport>("connectors:runDeploySetup");
    expect(rawAction).toBeDefined();
    expect(reference).toBeDefined();
    await expect(
      app.action(rawAction, {
        resources: [
          {
            ...packageNamed("@jive-sh/jive"),
            setup: { resources: { repository: { ...repository, immutableId: "forged-999" } } },
          },
        ],
      }),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});

describe("removing a resource as the organization", () => {
  const removal = makeFunctionReference<
    "action",
    { readonly connection: string; readonly provider: string; readonly resourceType: string; readonly id: string },
    unknown
  >("connectors:removeResource");
  const NEEDED = { status: "personNeeded", reason: "npm asks for its security key to unpublish old-package", url: "https://www.npmjs.com/login?next=/auth/x" };
  const REMOVING = { ...SERVER, answer: (call: Call): unknown => (call.name === "remove" ? NEEDED : SERVER.answer(call)) };
  const OLD_PACKAGE = { provider: "package-registry", resourceType: "package", id: "old-package" };
  /** The server with this in place of its npm connector. */
  const withNpm = (npm: FakeConnector): typeof SERVER => ({ ...SERVER, connectors: [GITHUB, npm, VENDOR] });

  test("only the deployment's admin can run it", async () => {
    const { connectors } = await start(SERVER);
    expect(connectors.removeResource).toHaveProperty("isInternal", true);
    expect(connectors.removeResource).not.toHaveProperty("isPublic", true);
  });

  test.each([{ connection: "packageRegistryNpm:npm-1" }, { connection: "npm.default" }])(
    "on $connection, invokes remove directly with { connection, organization, id } and zero connector grants or caller",
    async ({ connection }) => {
      const { app, calls, activeGrants } = await start(REMOVING);
      expect(await app.action(removal, { connection, ...OLD_PACKAGE })).toEqual(NEEDED);
      expect(calls).toEqual([{ mount: "packageRegistryNpm", name: "remove", args: { connection: "npm-1", organization: ORGANIZATION, id: "old-package" } }]);
      expect(activeGrants.size).toBe(0);
    },
  );

  test("propagates remove errors cleanly with zero connector grants", async () => {
    const { app, calls, activeGrants } = await start({
      ...SERVER,
      answer: (call) => {
        if (call.name === "remove") throw new Error("npm is down");
      },
    });
    await expect(app.action(removal, { connection: "npm.default", ...OLD_PACKAGE })).rejects.toThrow("npm is down");
    expect(named(calls, "allow")).toEqual([]);
    expect(activeGrants.size).toBe(0);
  });

  test.each([
    {
      name: "another organization's or an unknown connection",
      server: SERVER,
      connection: "packageRegistryNpm:npm-9",
      asked: OLD_PACKAGE,
      reason: "that is no connection of this organization's",
    },
    {
      name: "a connector the organization doesn't install",
      server: SERVER,
      connection: "jira.default",
      asked: OLD_PACKAGE,
      reason: "that is no connection of this organization's",
    },
    {
      name: "a type the connector doesn't provide",
      server: SERVER,
      connection: "npm.default",
      asked: { ...OLD_PACKAGE, resourceType: "organization" },
      reason: "Connector npm does not provide package-registry.organization.",
    },
    {
      name: "a connector without connection.schema",
      server: withNpm({ ...NPM, saysItsSchema: false }),
      connection: "npm.default",
      asked: OLD_PACKAGE,
      reason: "Connector npm does not expose connection.schema; upgrade it to jive-abstract-connector 0.12.0 or later.",
    },
    {
      name: "a type whose module is the connection's own",
      server: withNpm({ ...NPM, module: "connection" }),
      connection: "npm.default",
      asked: OLD_PACKAGE,
      reason: "connection.remove is not a resource function a caller may call",
    },
  ])("refuses $name before granting anything", async ({ server, connection, asked, reason }) => {
    const { app, calls } = await start(server);
    expect(await app.action(removal, { connection, ...asked })).toEqual({ status: "refused", reason });
    expect(calls).toEqual([]);
  });
});

describe("connector resolve({ connection, organization, name }) in deploy setup", () => {
  test("resolves linked and target immutable IDs through optional resolve and fails closed on not_found or refused", async () => {
    const resolvingGithub = { ...GITHUB, exportsResolve: true };
    const resolvingNpm = { ...NPM, exportsResolve: true };
    const pkg: DeploySetupResourceInput = {
      name: "pkg",
      provider: "package-registry",
      resourceType: "package",
      id: "@jive-sh/widget",
      setup: {
        resources: {
          repository: { provider: "git-host", resourceType: "repository", id: "jive-sh/widget" },
        },
        args: { access: "public" },
      },
    };
    const { setUp, calls } = await start({
      ...SERVER,
      connectors: [resolvingGithub, resolvingNpm, VENDOR],
      answer: (call) => {
        if (call.name === "resolve" && call.mount === "github") return { status: "resolved", immutableId: "imm-repo-77" };
        if (call.name === "resolve" && call.mount === "packageRegistryNpm") return { status: "resolved", immutableId: "imm-pkg-88" };
        return { status: "ready", resource: { id: idOf(call) } };
      },
    });
    const report = await setUp(pkg);
    expect(report.status).toBe("ready");
    expect(calls).toEqual([
      { mount: "github", name: "resolve", args: { connection: "gh-1", organization: ORGANIZATION, name: "jive-sh/widget" } },
      { mount: "packageRegistryNpm", name: "resolve", args: { connection: "npm-1", organization: ORGANIZATION, name: "@jive-sh/widget" } },
      {
        mount: "packageRegistryNpm",
        name: "setup",
        args: {
          access: "public",
          repository: { provider: "git-host", resourceType: "repository", id: "jive-sh/widget", system: "github", immutableId: "imm-repo-77" },
          connection: "npm-1",
          organization: ORGANIZATION,
          id: "imm-pkg-88",
        },
      },
    ]);

    for (const bad of [
      { reply: { status: "not_found" }, expected: 'Linked resource "repository" (git-host.repository "jive-sh/widget") was not found on github.' },
      { reply: { status: "refused", reason: "No access." }, expected: 'Connector github refused resolving linked resource "repository": No access.' },
    ]) {
      const failing = await start({
        ...SERVER,
        connectors: [resolvingGithub, NPM, VENDOR],
        answer: (call) => (call.name === "resolve" ? bad.reply : { status: "ready" }),
      });
      const failedReport = await failing.setUp(pkg);
      expect(failedReport.status).toBe("refused");
      expect(failedReport.results).toMatchObject([{ status: "refused", reason: bad.expected }]);
      expect(failing.calls.filter(({ name }) => name === "setup" || name === "get")).toEqual([]);
    }
  });
});

describe("a setup that makes its resource where its id says (authorizeAt createdIn)", () => {
  /** What a compute connector says a filesystem's `setup` takes: the place it is made in, with a size and a region. */
  const FILESYSTEM_SETUP = {
    requires: "administer",
    authorizeAt: "createdIn",
    resourceArguments: [],
    args: { sizeGib: { fieldType: { type: "number" }, optional: false }, region: { fieldType: { type: "string" }, optional: false } },
    returns: { type: "any" },
  };
  const COMPUTE: FakeConnector = {
    mount: "computeDigitalOcean",
    system: "digitalocean",
    provider: "compute",
    resourceType: "filesystem",
    module: "filesystems",
    maybeSetup: Option.some(FILESYSTEM_SETUP),
    maybeGetPermission: Option.some("read"),
    omitsRequires: false,
    exportsGet: true,
    exportsResolve: true,
    saysItsSchema: true,
    connections: ["do-1"],
  };
  const SHARE_ID = "40000000-0000-4000-8000-000000001000";
  const made = { id: "builders/mirrors", pool: "builders", name: "mirrors", sizeGib: 100, region: "nyc3", state: "creating" };
  /** A server whose compute connector answers `setup` with this, and resolves any name to another share, were it asked. */
  const answering = (setupAnswer: unknown) => ({
    ...SERVER,
    connectors: [COMPUTE],
    answer: (call: Call): unknown => (call.name === "resolve" ? { status: "resolved", immutableId: "another-share" } : setupAnswer),
  });
  const DECLARED = { name: "mirrors", provider: "compute", resourceType: "filesystem", id: "builders/mirrors" };
  const MIRRORS = { ...DECLARED, setup: { args: { sizeGib: 100, region: "nyc3" } } };
  const connection = {
    ref: "digitalocean.do-1",
    connector: "digitalocean",
    id: "do-1",
    mount: "computeDigitalOcean",
    connectionId: "computeDigitalOcean:do-1",
  };
  const INVALID_ID = 'Connector digitalocean returned an invalid immutableId for compute.filesystem "builders/mirrors".';

  test("is asked by the declared identity alone each deploy, looks nothing up by name first, and answers the immutable id it made", async () => {
    const { setUp, calls, activeGrants } = await start(answering({ status: "ready", resource: { ...made, immutableId: SHARE_ID } }));
    const first = await setUp(MIRRORS);
    expect(first).toEqual({
      status: "ready",
      results: [
        {
          ...DECLARED,
          status: "ready",
          connection: { ...connection, source: "default" },
          resource: { ...made, immutableId: SHARE_ID },
          immutableId: SHARE_ID,
        },
      ],
    });
    // A repeated or retried deploy asks with the same identity, which the connector finds its filesystem by.
    expect(await setUp(MIRRORS)).toEqual(first);
    const asked = { connection: "do-1", organization: ORGANIZATION, id: "builders/mirrors", sizeGib: 100, region: "nyc3" };
    expect(calls).toEqual([
      { mount: "computeDigitalOcean", name: "setup", args: asked },
      { mount: "computeDigitalOcean", name: "setup", args: asked },
    ]);
    expect(activeGrants.size).toBe(0);
  });

  test.each([
    {
      name: "no immutable id",
      resource: made,
      reason:
        'Connector digitalocean set up compute.filesystem "builders/mirrors" without answering its immutable id, so nothing could be bound to exactly that resource.',
    },
    { name: "an empty immutable id", resource: { ...made, immutableId: "" }, reason: INVALID_ID },
    { name: "an immutable id that is no text", resource: { ...made, immutableId: 7 }, reason: INVALID_ID },
  ])("fails the deploy where the connector says it made the resource with $name", async ({ resource, reason }) => {
    const report = await (await start(answering({ status: "ready", resource }))).setUp(MIRRORS);
    expect(report.status).toBe("refused");
    expect(outcomes(report)).toEqual([`refused: ${reason}`]);
  });

  test("fails the deploy with the connector's reason where it can't tell which resource the declared id is", async () => {
    const reason = "DigitalOcean has 2 shares named jive-builders-mirrors, so which one is builders/mirrors can't be told";
    const report = await (await start(answering({ status: "refused", reason }))).setUp(MIRRORS);
    expect(report.status).toBe("refused");
    expect(outcomes(report)).toEqual([`refused: ${reason}`]);
  });

  test.each([
    { name: "declares no size", args: { region: "nyc3" }, reason: 'Missing required setup argument "sizeGib" for compute.filesystem.' },
    { name: "declares no region", args: { sizeGib: 100 }, reason: 'Missing required setup argument "region" for compute.filesystem.' },
    {
      name: "declares a size that is no number",
      args: { sizeGib: "100", region: "nyc3" },
      reason: 'Invalid value for setup argument "sizeGib" on compute.filesystem.',
    },
  ])("asks the connector for nothing where the manifest $name", async ({ args, reason }) => {
    const { setUp, calls } = await start(answering({ status: "ready", resource: { ...made, immutableId: SHARE_ID } }));
    expect(outcomes(await setUp({ ...MIRRORS, setup: { args } }))).toEqual([`refused: ${reason}`]);
    expect(calls).toEqual([]);
  });

  test("passes on a resource still being made, with its connection, and calls nothing that removes one", async () => {
    const { setUp, calls } = await start(answering({ status: "inProgress", retryAfterSeconds: 30 }));
    expect(await setUp(MIRRORS)).toEqual({
      status: "attention",
      results: [{ ...DECLARED, status: "inProgress", connection: { ...connection, source: "default" }, retryAfterSeconds: 30 }],
    });
    expect(calls.map(({ name }) => name)).toEqual(["setup"]);
  });
});
