import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { Array, Option, Predicate, Record, Result, Schema } from "effect";
import { DEPENDENCIES_HOLDER } from "../app/dependencies/git-host";
import { CONVEX_CONFIG_FILE, INSTALLED_FILE, INSTALLED_WORKFLOWS_FILE, type PublishedPackage, type SourceFiles } from "../app/dependencies/kinds";
import { canonicalJson, PREPARATION_WORKFLOW, type LockAnswer, type LockDispatch } from "../app/dependencies/lock-preparation";
import { withDependency } from "../app/dependencies/source-edits";
import { SOURCE_REPOSITORY_ID_VARIABLE } from "../app/dependencies/source-repository";
import { sha256 } from "../app/dependencies/sha256";
import { JOBS, member, ORGANIZATION, owner, STRANGERS } from "./callers";
import { publishedConnector, TEMPLATE_FILES } from "./connector-versions";
import {
  answerDownloads,
  catalogOf,
  PACKAGES,
  replacedOnce,
  REPOSITORY,
  RETIRED,
  SERVER,
  start,
  TOKEN,
  useDependencyServer,
  VERSION_OF,
  WORKFLOW,
  WORKFLOW_WITHOUT_NAMES,
  type Repository,
  type Server,
} from "./dependency-server";

/** Adding a connector or a workflow as the organization's server does it, up to the commit it makes. */
useDependencyServer();
type Started = ReturnType<typeof start>;
const later = globalThis.setTimeout;
const JIRA = "jive-connector-jira";
const jira = publishedConnector(JIRA);
const LOCK = "bun.lock";
const [INSTALLED, CONFIG, INSTALLED_WORKFLOWS, MANIFEST] = [
  TEMPLATE_FILES[INSTALLED_FILE],
  TEMPLATE_FILES[CONVEX_CONFIG_FILE],
  TEMPLATE_FILES[INSTALLED_WORKFLOWS_FILE],
  TEMPLATE_FILES["package.json"],
];
const Manifest = Schema.fromJsonString(Schema.Struct({ dependencies: Schema.Record(Schema.String, Schema.String) }));
const dependenciesOf = (manifest: string) => Schema.decodeUnknownSync(Manifest)(manifest).dependencies;
const refused = (reason: unknown) => ({ status: "refused", reason });

/** The template's GitHub connector, as `installed.ts`, `convex.config.ts` and `package.json` wire it. */
const TEMPLATE_GITHUB = {
  identityImport: `import { githubIdentity } from "jive-connector-github"\n`,
  entry: `  { mount: "github", identity: githubIdentity, requestedResources: true, modelGroups: false, movesFrom: [] },\n`,
  componentImport: `import github from "jive-connector-github/convex.config.js"\nimport githubManifest from "jive-connector-github/package.json"\n`,
  mount: `  github: { component: github, manifest: githubManifest, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },\n`,
  dependency: `,\n    "jive-connector-github": "0.7.0"`,
};
/** An organization made from the template that has removed its GitHub connector. */
const WITHOUT_GITHUB: SourceFiles = {
  "package.json": replacedOnce(MANIFEST, TEMPLATE_GITHUB.dependency, ""),
  [INSTALLED_FILE]: replacedOnce(replacedOnce(INSTALLED, TEMPLATE_GITHUB.identityImport, ""), TEMPLATE_GITHUB.entry, ""),
  [CONVEX_CONFIG_FILE]: replacedOnce(replacedOnce(CONFIG, TEMPLATE_GITHUB.componentImport, ""), TEMPLATE_GITHUB.mount, ""),
};
/** An organization whose files are the template's but for these. */
const having = (files: SourceFiles): Server => ({ ...SERVER, files: { ...SERVER.files, ...files } });
const cataloged = (...packages: ReadonlyArray<PublishedPackage>): Server => ({
  ...SERVER,
  settings: (usual) => ({ ...usual, maybeCatalog: Option.some(catalogOf([...packages, ...PACKAGES])) }),
});
const expectNothingCommitted = async ({ repository, asked, rowsOf }: Started, head: string) => {
  expect(repository.head()).toBe(head);
  expect(asked("commitSource")).toEqual([]);
  expect(await rowsOf("dependencyAdditions")).toEqual([]);
};

describe("an owner adds a connector", () => {
  test("in one commit on main, which pins its latest version and lists it where the template installs it", async () => {
    const started = start(SERVER);
    const { repository, add, rowsOf } = started;
    const before = repository.head();
    const answer = await add(JIRA);
    expect(answer).toEqual({ status: "committed", package: JIRA, version: "0.1.1", commit: repository.head(), repository: REPOSITORY.id });
    expect(repository.git("rev-parse", "HEAD~1")).toBe(before);
    expect(repository.git("log", "-1", "--format=%s")).toBe("Add jive-connector-jira 0.1.1");
    expect(repository.changedInHead()).toEqual(["package.json", CONVEX_CONFIG_FILE, INSTALLED_FILE]);
    expect(Object.entries(dependenciesOf(repository.file("package.json")))).toEqual(
      Object.entries({ ...dependenciesOf(MANIFEST), [JIRA]: "0.1.1" }).toSorted(([one], [other]) => (one < other ? -1 : 1)),
    );
    expect(await rowsOf("dependencyAdditions")).toEqual([
      {
        package: JIRA,
        kind: "connector",
        version: "0.1.1",
        commit: repository.head(),
        repository: REPOSITORY.id,
        addedBy: owner.subject,
        addedAt: expect.any(Number),
      },
    ]);
  });

  test("holding a read and a write-source grant alone, both on its own repository by its id", async () => {
    const { add, asked } = start(SERVER);
    await add(JIRA);
    const pin = { instance: REPOSITORY.id, resourceType: "repository", immutableId: REPOSITORY.immutableId };
    expect(asked("allow")).toEqual([
      {
        connection: "connection-1",
        organization: ORGANIZATION,
        holder: DEPENDENCIES_HOLDER,
        grants: [
          { ...pin, permission: "read" },
          { ...pin, permission: "write-source" },
        ],
      },
    ]);
  });

  test("and the git host's token stays in its connector", async () => {
    const { add, calls, rowsOf } = start(SERVER);
    expect(JSON.stringify([await add(JIRA), await rowsOf("dependencyAdditions"), calls])).not.toContain(TOKEN);
  });

  const push = (repository: Repository) => {
    repository.commit("A person's push", { "README.md": `moved from ${repository.head()}\n` });
  };
  test("on the branch as it is by then, where it moves between reading and committing", async () => {
    const { repository, add } = start({ ...SERVER, beforeCommit: [push] });
    expect(await add(JIRA)).toMatchObject({ status: "committed", commit: repository.head() });
    expect(repository.git("log", "--format=%s").split("\n")).toEqual(["Add jive-connector-jira 0.1.1", "A person's push", "Initial commit"]);
    expect(repository.file("README.md")).toStartWith("moved from");
  });

  test("or not at all where the branch moves twice", async () => {
    const { repository, add, rowsOf } = start({ ...SERVER, beforeCommit: [push, push, push] });
    expect(await add(JIRA)).toEqual(refused(`${REPOSITORY.id}'s main kept moving while ${JIRA} was being added; try again`));
    expect(repository.git("log", "--format=%s").split("\n")).toEqual(["A person's push", "A person's push", "Initial commit"]);
    expect(await rowsOf("dependencyAdditions")).toEqual([]);
  });
});

/**
 * What Add connector writes for each connector of the redesign, from the `jive.connector` its version document declares:
 * the identity's import and its entry in `installed.ts`'s `connectors`, and the component's import and its entry in
 * `convex.config.ts`'s `components`. Each connector is mounted under the name its component gives itself.
 */
const ACTIVATED = `{ REQUIRE_ACCOUNT_ACTIVATION: "true" }`;
const WIRING = [
  { name: "jive-connector-github", identity: "githubIdentity", component: "github", env: ACTIVATED },
  { name: JIRA, identity: "jiraIdentity", component: "taskBoardJira", env: ACTIVATED },
  { name: "jive-connector-convex", identity: "convexIdentity", component: "backendHostConvex", env: "{}" },
  { name: "jive-connector-cloudflare", identity: "cloudflareIdentity", component: "cloudflare", env: ACTIVATED },
  { name: "jive-connector-digitalocean", identity: "digitalOceanIdentity", component: "computeDigitalocean", env: "{}" },
  { name: "jive-connector-npm", identity: "npmIdentity", component: "packageRegistryNpm", env: ACTIVATED },
];

describe("each connector of the redesign", () => {
  const LAST_INSTALLED_IMPORT = `import type { InstalledConnector } from "jive-abstract-organization/app/index.js"\n`;
  const LAST_CONFIG_IMPORT = `import { connectors, workflowNames } from "./installed"\n`;

  test.each(WIRING)(
    "adds $name with its identity in installed.ts and its component in convex.config.ts, and changes nothing else",
    async ({ name, identity, component, env }) => {
      const isGitHub = name === "jive-connector-github";
      // The template already installs GitHub, so GitHub is added to an organization that removed it.
      const files = isGitHub ? WITHOUT_GITHUB : TEMPLATE_FILES;
      const { repository, add } = start({ ...SERVER, files });
      const version = Option.getOrThrow(Record.get(VERSION_OF, name));
      expect(await add(name)).toMatchObject({ status: "committed", package: name, version });
      expect(repository.changedInHead()).toEqual(["package.json", CONVEX_CONFIG_FILE, INSTALLED_FILE]);
      expect(dependenciesOf(repository.file("package.json"))).toMatchObject({ [name]: version });

      const textOf = (path: string) => Option.getOrThrow(Record.get(files, path));
      const installed = replacedOnce(textOf(INSTALLED_FILE), LAST_INSTALLED_IMPORT, `${LAST_INSTALLED_IMPORT}import { ${identity} } from "${name}"\n`);
      const config = replacedOnce(
        textOf(CONVEX_CONFIG_FILE),
        LAST_CONFIG_IMPORT,
        `${LAST_CONFIG_IMPORT}import ${component} from "${name}/convex.config.js"\nimport ${component}Manifest from "${name}/package.json"\n`,
      );
      const entry = `{ mount: "${component}", identity: ${identity}, requestedResources: true, modelGroups: false, movesFrom: [] }`;
      const mount = `${component}: { component: ${component}, manifest: ${component}Manifest, env: ${env} }`;
      // The lists the template's GitHub connector left empty take the entry on their one line.
      const expected = isGitHub
        ? [replacedOnce(installed, "= [\n]", `= [${entry}]`), replacedOnce(config, "const components = {\n}", `const components = { ${mount} }`)]
        : [
            replacedOnce(installed, `${TEMPLATE_GITHUB.entry}]`, `${TEMPLATE_GITHUB.entry}  ${entry},\n]`),
            replacedOnce(config, `${TEMPLATE_GITHUB.mount}}`, `${TEMPLATE_GITHUB.mount}  ${mount},\n}`),
          ];
      expect([repository.file(INSTALLED_FILE), repository.file(CONVEX_CONFIG_FILE)]).toEqual(expected.map((text) => text.trimEnd()));
    },
  );
});

test("an owner adds a workflow by its names in installed.ts and its definitions in installedWorkflows.ts", async () => {
  const { repository, add, rowsOf } = start(SERVER);
  expect(await add(WORKFLOW.name)).toMatchObject({ status: "committed", version: "0.3.0" });
  expect(dependenciesOf(repository.file("package.json"))).toMatchObject({ [WORKFLOW.name]: "0.3.0" });
  const lastInstalledImport = `import type { InstalledConnector } from "jive-abstract-organization/app/index.js"\n`;
  const lastDefinitionsImport = `import type { Workflow } from "@jive-sh/workflow-platform"\n`;
  expect(repository.file(INSTALLED_FILE)).toBe(
    replacedOnce(
      replacedOnce(
        INSTALLED,
        lastInstalledImport,
        `${lastInstalledImport}import { workflowNames as skillRefinementWorkflowNames } from "${WORKFLOW.name}/workflow-names"\n`,
      ),
      "export const workflowNames: ReadonlyArray<string> = []",
      "export const workflowNames: ReadonlyArray<string> = [...skillRefinementWorkflowNames]",
    ).trimEnd(),
  );
  expect(repository.file(INSTALLED_WORKFLOWS_FILE)).toBe(
    replacedOnce(
      replacedOnce(
        INSTALLED_WORKFLOWS,
        lastDefinitionsImport,
        `${lastDefinitionsImport}import { workflows as skillRefinement } from "${WORKFLOW.name}/workflows"\n`,
      ),
      "= []",
      "= [...skillRefinement]",
    ).trimEnd(),
  );
  expect(repository.changedInHead()).toEqual(["package.json", INSTALLED_FILE, INSTALLED_WORKFLOWS_FILE]);
  expect(await rowsOf("dependencyAdditions")).toMatchObject([{ kind: "workflow" }]);
});

/** A forged JWT claiming to be an owner from another issuer. */
const FORGED = {
  name: "an owner by another issuer's word",
  maybeIdentity: Option.some({
    issuer: "https://issuer.example",
    subject: owner.subject,
    organization: ORGANIZATION,
    role: "owner",
  }),
};
describe("nothing is committed", () => {
  const NOT_OWNERS = [...STRANGERS, ...JOBS, FORGED, { name: "a member who is no owner", maybeIdentity: Option.some(member) }];
  test("for anyone who is no owner of the organization, whose call reaches no connector", async () => {
    const started = start(SERVER);
    const head = started.repository.head();
    for (const { name, maybeIdentity } of NOT_OWNERS) {
      expect({ name, answer: await started.as(maybeIdentity).act("add", { package: JIRA }) }).toEqual({
        name,
        answer: refused("Only an owner of the organization adds a connector or a workflow."),
      });
      expect({ name, answer: await started.as(maybeIdentity).act("installAvailability") }).toEqual({
        name,
        answer: { available: false, reason: "Owners only" },
      });
    }
    await expectNothingCommitted(started, head);
    expect(started.calls).toEqual([]);
  });

  test("for a legacy JWT that names a worker's purpose or a device beside an owner's role", async () => {
    for (const claim of [{ purpose: "work" }, { device: "device-1" }]) {
      const { as, calls } = start(SERVER);
      const legacy = {
        issuer: "https://api.jive.sh",
        subject: owner.subject,
        organization: ORGANIZATION,
        role: "owner",
        ...claim,
      };
      expect(await as(Option.some(legacy)).act("add", { package: JIRA })).toMatchObject({ status: "refused" });
      expect(calls).toEqual([]);
    }
  });

  const importing = (line: string, entry: string) =>
    replacedOnce(
      replacedOnce(INSTALLED, TEMPLATE_GITHUB.identityImport, `${TEMPLATE_GITHUB.identityImport}${line}\n`),
      TEMPLATE_GITHUB.entry,
      `${TEMPLATE_GITHUB.entry}${entry}`,
    );
  const configuring = (line: string, mount: string) =>
    replacedOnce(
      replacedOnce(CONFIG, TEMPLATE_GITHUB.componentImport, `${TEMPLATE_GITHUB.componentImport}${line}\n`),
      TEMPLATE_GITHUB.mount,
      `${TEMPLATE_GITHUB.mount}${mount}`,
    );
  const files = (...left: ReadonlyArray<string>) => Record.filter(SERVER.files, (_text, path) => !left.includes(path));
  const connectorWith = (maybeJive: Option.Option<unknown>) => cataloged({ ...jira, maybeJive });
  const lockfile = (path: string) =>
    refused(`${REPOSITORY.id} commits ${path}, which a commit of package.json alone would leave stale and its pipeline's frozen install would refuse`);
  test.each([
    {
      name: "a package that is neither a connector nor a workflow",
      server: SERVER,
      add: "left-pad",
      answer: refused("left-pad is neither a connector nor a workflow package"),
    },
    {
      name: "a prefix without a name",
      server: SERVER,
      add: "jive-connector-",
      answer: refused("jive-connector- is neither a connector nor a workflow package"),
    },
    {
      name: "a package Jive's public index doesn't list",
      server: { ...SERVER, settings: (usual) => ({ ...usual, maybeCatalog: Option.some(catalogOf(PACKAGES, [JIRA])) }) },
      add: JIRA,
      answer: refused(`${JIRA} isn't in Jive's public package index`),
    },
    {
      name: "a package that is a dependency already",
      server: SERVER,
      add: "jive-connector-github",
      answer: refused("jive-connector-github is already a dependency, at 0.7.0"),
    },
    { name: "a retired connector", server: SERVER, add: RETIRED.name, answer: refused(expect.stringContaining("isn't a connector of the connector redesign")) },
    {
      name: "a connector published before its build declared how to install it",
      server: connectorWith(Option.none()),
      add: JIRA,
      answer: refused(expect.stringContaining("'s manifest declares no jive.connector")),
    },
    {
      name: "a connector whose declaration this server can't read",
      server: connectorWith(Option.some({ connector: { identity: "jira-identity", component: "taskBoardJira", environment: [] } })),
      add: JIRA,
      answer: refused(expect.stringContaining("a jive.connector this server can't read")),
    },
    {
      name: "a connector whose identity's name is taken",
      server: having({ [INSTALLED_FILE]: importing(`import { jiraIdentity } from "./jira"`, "") }),
      add: JIRA,
      answer: refused(`${INSTALLED_FILE} already imports or declares jiraIdentity`),
    },
    {
      name: "a connector whose mount is taken",
      server: having({ [INSTALLED_FILE]: importing(`import { old } from "./old"`, `  { mount: "taskBoardJira", identity: old },\n`) }),
      add: JIRA,
      answer: refused(`${INSTALLED_FILE} already lists a connector mounted as taskBoardJira`),
    },
    {
      name: "a connector whose component's name is taken",
      server: having({
        [CONVEX_CONFIG_FILE]: configuring(`import taskBoardJira from "./task-board/convex.config"`, `  taskBoard: { component: taskBoardJira },\n`),
      }),
      add: JIRA,
      answer: refused(`${CONVEX_CONFIG_FILE} already imports or declares taskBoardJira`),
    },
    {
      name: "a connector whose manifest's name is taken",
      server: having({ [CONVEX_CONFIG_FILE]: configuring(`import taskBoardJiraManifest from "./other.json"`, "") }),
      add: JIRA,
      answer: refused(`${CONVEX_CONFIG_FILE} already imports or declares taskBoardJiraManifest`),
    },
    {
      name: "a workflow package that publishes no names",
      server: SERVER,
      add: WORKFLOW_WITHOUT_NAMES.name,
      answer: refused(expect.stringContaining(`publishes no ${WORKFLOW_WITHOUT_NAMES.name}/workflow-names`)),
    },
    {
      name: "an organization without installedWorkflows.ts",
      server: { ...SERVER, files: files(INSTALLED_WORKFLOWS_FILE) },
      add: WORKFLOW.name,
      answer: refused(`the repository has no ${INSTALLED_WORKFLOWS_FILE}`),
    },
    {
      name: "an organization without a package.json",
      server: { ...SERVER, files: files("package.json") },
      add: JIRA,
      answer: refused(`${REPOSITORY.id} has no package.json`),
    },
    { name: "a repository that commits bun.lock", server: having({ [LOCK]: "{}\n" }), add: JIRA, answer: lockfile(LOCK) },
    {
      name: "a repository that commits another lockfile, though it may track Bun's",
      server: { ...having({ "yarn.lock": "x\n" }), settings: (usual) => ({ ...usual, trackedLockAdd: true }) },
      add: JIRA,
      answer: lockfile("yarn.lock"),
    },
    {
      name: "an organization without a git host connection",
      server: { ...SERVER, connections: { github: [] } },
      add: JIRA,
      answer: { status: "needsGitHost", reason: `Needs a git-host account that can write to ${REPOSITORY.id}` },
    },
    {
      name: "an organization with two connections",
      server: { ...SERVER, connections: { github: ["connection-1", "connection-2"] } },
      add: JIRA,
      answer: refused("Choose one GitHub account for this repository."),
    },
  ] satisfies ReadonlyArray<{ readonly name: string; readonly server: Server; readonly add: string; readonly answer: object }>)(
    "for $name",
    async ({ server, add, answer }) => {
      const started = start(server);
      const head = started.repository.head();
      expect(await started.add(add)).toEqual(answer);
      await expectNothingCommitted(started, head);
    },
  );

  test("by a server whose deploy hasn't recorded its repository", async () => {
    Reflect.deleteProperty(process.env, SOURCE_REPOSITORY_ID_VARIABLE);
    const started = start(SERVER);
    expect(await started.add(JIRA)).toEqual(refused(expect.stringContaining(SOURCE_REPOSITORY_ID_VARIABLE)));
    expect(await started.act("proveLockPreparation", { package: JIRA })).toEqual(refused(expect.stringContaining(SOURCE_REPOSITORY_ID_VARIABLE)));
    expect(await started.as(Option.some(owner)).act("installAvailability")).toEqual({
      available: false,
      reason: "The organization’s deployment repository is unavailable.",
    });
    expect(started.calls).toEqual([]);
  });

  test.each([
    {
      name: "can't be downloaded",
      answer: () => Promise.resolve(new Response("no", { status: 502 })),
      reason: `the git host answered HTTP 502 for ${REPOSITORY.id}'s archive`,
    },
    { name: "never comes", answer: () => Promise.reject(new Error("timed out")), reason: `the git host didn't send ${REPOSITORY.id}'s archive` },
    { name: "is no archive", answer: () => Promise.resolve(new Response("x")), reason: "the repository's archive couldn't be read" },
  ])("where the repository's archive $name", async ({ answer, reason }) => {
    answerDownloads(answer);
    const started = start(SERVER);
    const head = started.repository.head();
    expect(await started.add(JIRA)).toEqual(refused(reason));
    await expectNothingCommitted(started, head);
  });
});

describe("the account that commits", () => {
  const accounts = (maybeConnection: Option.Option<string>) => (usual: Parameters<Server["settings"]>[0]) => {
    const unused = () => Promise.reject(new Error("unused"));
    const findAccount = (_ctx: unknown, mount: string) => Promise.resolve(Option.filter(maybeConnection, () => mount === "github"));
    return {
      ...usual,
      maybeRepositoryAccounts: Option.some({
        supportsMultipleAccounts: () => false,
        knownRepositories: unused,
        list: unused,
        observeJob: unused,
        reconcileSignIn: unused,
        movePins: unused,
        findAccount,
      }),
    };
  };
  const two = { github: ["connection-1", "connection-2"] };
  const committedBy = ({ asked }: Started) =>
    Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ connection: Schema.String })))(asked("commitSource")).map(({ connection }) => connection);

  test("is the one the repository keeps to, where each repository keeps to one", async () => {
    const started = start({ ...SERVER, connections: two, settings: accounts(Option.some("connection-2")) });
    expect(await started.add(JIRA)).toMatchObject({ status: "committed" });
    expect(committedBy(started)).toEqual(["connection-2"]);
    expect(await start({ ...SERVER, connections: two, settings: accounts(Option.none()) }).add(JIRA)).toMatchObject({ status: "needsGitHost" });
  });

  test("shows that it can write first, where that is asked, under a grant to read that ends with the answer", async () => {
    const settings: Server["settings"] = (usual) => ({ ...accounts(Option.some("connection-2"))(usual), checkWriteAccess: true });
    const started = start({ ...SERVER, connections: two, settings });
    expect(await started.add(JIRA)).toMatchObject({ status: "committed" });
    const [given, taken] = started.asked("allow");
    const holder = expect.stringMatching(new RegExp(`^${DEPENDENCIES_HOLDER}:access:[0-9a-f-]{36}$`));
    expect(given).toEqual({
      connection: "connection-2",
      organization: ORGANIZATION,
      holder,
      grants: [
        {
          resourceType: "repository",
          instance: REPOSITORY.id,
          permission: "read",
          immutableId: REPOSITORY.immutableId,
        },
      ],
    });
    expect(taken).toEqual({
      connection: "connection-2",
      organization: ORGANIZATION,
      holder,
      grants: [],
    });
    expect(started.asked("sourceWriteAccess")).toEqual([
      {
        connection: "connection-2",
        caller: { organization: ORGANIZATION, holder },
        id: REPOSITORY.id,
        repositoryImmutableId: REPOSITORY.immutableId,
        ownerImmutableId: REPOSITORY.ownerImmutableId,
      },
    ]);
  });

  test.each([
    { name: "says it can't", access: () => ({ writable: false }) },
    { name: "refuses to say", access: () => ({ status: "refused", reason: "no" }) },
    { name: "says neither", access: () => ({ writable: "yes" }) },
    {
      name: "fails",
      access: () => {
        throw new Error("no answer");
      },
    },
  ])("is none that $name, and its grant to read ends all the same", async ({ access }) => {
    const started = start({ ...SERVER, settings: (usual) => ({ ...accounts(Option.some("connection-1"))(usual), checkWriteAccess: true }), access });
    const head = started.repository.head();
    expect(await started.add(JIRA)).toEqual({ status: "needsGitHost", reason: `Needs a git-host account that can write to ${REPOSITORY.id}` });
    await expectNothingCommitted(started, head);
    expect([...started.grants.values()].flatMap(({ grants }) => grants)).toEqual([]);
  });

  test("is of a git host, and of the connector that replaces another once both can write", async () => {
    const replacing = { mount: "github", movesFrom: [{ mount: "legacy", covers: [] }] };
    const connectors =
      (...listed: ReadonlyArray<typeof replacing>): Server["settings"] =>
      (usual) => ({ ...usual, connectors: listed });
    const legacy = { mount: "legacy", movesFrom: [] };
    const both = start({
      ...SERVER,
      connections: { legacy: ["old"], github: ["new"], sites: ["site"] },
      settings: connectors(legacy, replacing, { mount: "sites", movesFrom: [] }),
    });
    expect(await both.add(JIRA)).toMatchObject({ status: "committed" });
    expect(committedBy(both)).toEqual(["new"]);
    const before = start({ ...SERVER, connections: { legacy: ["old"], github: [] }, settings: connectors(legacy, replacing) });
    expect(await before.add(JIRA)).toMatchObject({ status: "committed" });
    expect(committedBy(before)).toEqual(["old"]);
    expect(
      await start({ ...SERVER, connections: { legacy: ["old"], github: ["new"] }, settings: connectors(legacy, { mount: "github", movesFrom: [] }) }).add(JIRA),
    ).toEqual(refused("Choose one GitHub account for this repository."));
  });
});

describe("the deployed branch's head, read apart from the connector", () => {
  const headed = (head: (maybeRepository: Option.Option<Repository>) => Option.Option<string>) => {
    const repositories: Array<Repository> = [];
    const started = start({
      ...SERVER,
      settings: (usual) => ({ ...usual, maybeSourceHead: Option.some(() => Promise.resolve(head(Array.head(repositories)))) }),
    });
    repositories.push(started.repository);
    return started;
  };

  test("is the commit whose archive is read, held to the repository's own ids", async () => {
    const started = headed((maybeRepository) => Option.map(maybeRepository, (repository) => repository.head()));
    const head = started.repository.head();
    expect(await started.add(JIRA)).toMatchObject({ status: "committed" });
    expect(started.asked("archiveLink")).toMatchObject([
      { ref: head, pin: { repositoryImmutableId: REPOSITORY.immutableId, ownerImmutableId: REPOSITORY.ownerImmutableId } },
    ]);
    const byName = start(SERVER);
    await byName.add(JIRA);
    expect(byName.asked("archiveLink")).toEqual([
      { connection: "connection-1", caller: { holder: DEPENDENCIES_HOLDER, organization: ORGANIZATION }, id: REPOSITORY.id, ref: "main" },
    ]);
  });

  test.each([
    { name: "isn't known", head: Option.none() },
    { name: "is no commit", head: Option.some("main") },
  ])("commits nothing where it $name", async ({ head }) => {
    const started = headed(() => head);
    const before = started.repository.head();
    expect(await started.add(JIRA)).toEqual(refused("Could not verify the repository’s deployment branch."));
    await expectNothingCommitted(started, before);
  });

  test("commits nothing on an archive of any other commit", async () => {
    const started = headed((maybeRepository) => Option.map(maybeRepository, (repository) => repository.head()));
    const { repository } = started;
    const before = repository.head();
    const other = repository.archive(before);
    repository.commit("A person's push", { "README.md": "moved\n" });
    answerDownloads(() => Promise.resolve(new Response(other)));
    const head = repository.head();
    expect(await started.add(JIRA)).toEqual(refused("The archive does not match the verified deployment head."));
    await expectNothingCommitted(started, head);
  });
});

/** Adds the package on the answer the pipeline gives, as `change` leaves it. */
const answerFor = async (
  repository: Repository,
  dispatch: LockDispatch,
  one: PublishedPackage,
  more: { readonly oldLock: string; readonly newLock: string } = { oldLock: "old lock\n", newLock: "new lock\n" },
): Promise<LockAnswer> => {
  const manifest = Result.getOrThrow(
    withDependency({ manifest: repository.git("show", `${dispatch.expectedHead}:package.json`).concat("\n"), name: one.name, version: one.version }),
  );
  return {
    ...dispatch,
    manifest,
    jiveSha256: await sha256(canonicalJson(one.maybeJive)),
    manifestSha256: await sha256(manifest),
    baseLockSha256: await sha256(more.oldLock),
    lockfile: more.newLock,
  };
};
const TRACKING = having({ [LOCK]: "old lock\n" });

describe("a repository that tracks bun.lock", () => {
  /** Resolves a lockfile without a pipeline, as `change` leaves its answer. */
  const resolving = (change: (answer: LockAnswer) => LockAnswer | Promise<LockAnswer>, server: Server = TRACKING, one: PublishedPackage = jira) => {
    const repositories: Array<Repository> = [];
    const dispatches: Array<LockDispatch> = [];
    const started = start({
      ...server,
      settings: (usual) => ({
        ...server.settings(usual),
        maybeResolveBunLock: Option.some(async ({ dispatch, source }) => {
          dispatches.push(dispatch);
          expect(source).toEqual({ ...REPOSITORY, branch: "main" });
          const repository = Option.getOrThrow(Array.head(repositories));
          const oldLock = `${repository.file(LOCK)}\n`;
          return Result.succeed(await change(await answerFor(repository, dispatch, one, { oldLock, newLock: `new from ${oldLock}` })));
        }),
      }),
    });
    repositories.push(started.repository);
    return { ...started, dispatches };
  };

  test.each(
    [
      ...WIRING.map(({ name }) => ({
        one: Option.getOrThrow(Array.findFirst(PACKAGES, (published) => published.name === name)),
        files: name === "jive-connector-github" ? WITHOUT_GITHUB : TEMPLATE_FILES,
        lists: [CONVEX_CONFIG_FILE, INSTALLED_FILE],
      })),
      { one: WORKFLOW, files: TEMPLATE_FILES, lists: [INSTALLED_FILE, INSTALLED_WORKFLOWS_FILE] },
    ].map((entry) => ({ ...entry, name: entry.one.name })),
  )("gets $name and the lockfile in one commit", async ({ one, files, lists }) => {
    const { repository, add, dispatches } = resolving((answer) => answer, { ...SERVER, files: { ...files, [LOCK]: "old lock\n" } }, one);
    const head = repository.head();
    expect(await add(one.name)).toMatchObject({ status: "committed", commit: repository.head() });
    expect(dispatches).toEqual([{ package: one.name, version: one.version, expectedHead: head }]);
    expect(repository.git("rev-parse", "HEAD~1")).toBe(head);
    expect(repository.changedInHead()).toEqual([LOCK, "package.json", ...lists]);
    expect(repository.file(LOCK)).toBe("new from old lock");
  });

  test("gets one made from the lockfile the branch has by then, where it moves", async () => {
    const server = {
      ...TRACKING,
      beforeCommit: [
        (repository: Repository) => {
          repository.commit("A person's push", { [LOCK]: "moved lock\n" });
        },
      ],
    };
    const { repository, add, dispatches, rowsOf } = resolving((answer) => answer, server);
    expect(await add(JIRA)).toMatchObject({ status: "committed", commit: repository.head() });
    expect(dispatches.map(({ expectedHead }) => expectedHead)).toEqual([repository.git("rev-parse", "HEAD~2"), repository.git("rev-parse", "HEAD~1")]);
    expect(repository.file(LOCK)).toBe("new from moved lock");
    expect(await rowsOf("dependencyAdditions")).toHaveLength(1);
  });

  test("reads the package's jive block as the same whatever order npm gives its keys in", async () => {
    const maybeJive = Option.some({
      connector: {
        environment: ["REQUIRE_ACCOUNT_ACTIVATION"],
        component: "taskBoardJira",
        identity: "jiraIdentity",
      },
    });
    const maybeReordered = Option.some({
      connector: {
        identity: "jiraIdentity",
        component: "taskBoardJira",
        environment: ["REQUIRE_ACCOUNT_ACTIVATION"],
      },
    });
    const { add } = resolving(
      async (answer) => ({
        ...answer,
        jiveSha256: await sha256(canonicalJson(maybeReordered)),
      }),
      {
        ...cataloged({ ...jira, maybeJive }),
        files: TRACKING.files,
      },
    );
    expect(await add(JIRA)).toMatchObject({ status: "committed" });
  });

  const different = "the prepared lockfile was generated from different inputs";
  test.each([
    { name: "another package", change: (answer: LockAnswer) => ({ ...answer, package: "jive-connector-npm" }), reason: different },
    { name: "another version", change: (answer: LockAnswer) => ({ ...answer, version: "9.9.9" }), reason: different },
    { name: "another commit", change: (answer: LockAnswer) => ({ ...answer, expectedHead: "0".repeat(40) }), reason: different },
    {
      name: "another package.json",
      change: async (answer: LockAnswer) => ({ ...answer, manifest: `${answer.manifest}\n`, manifestSha256: await sha256(`${answer.manifest}\n`) }),
      reason: different,
    },
    {
      name: "another package.json under the right one's hash",
      change: (answer: LockAnswer) => ({ ...answer, manifest: `${answer.manifest}\n` }),
      reason: different,
    },
    {
      name: "another package.json than its hash says",
      change: async (answer: LockAnswer) => ({
        ...answer,
        manifestSha256: await sha256("other"),
      }),
      reason: different,
    },
    {
      name: "another old lockfile",
      change: async (answer: LockAnswer) => ({
        ...answer,
        baseLockSha256: await sha256("other lock\n"),
      }),
      reason: different,
    },
    {
      name: "another jive block",
      change: async (answer: LockAnswer) => ({ ...answer, jiveSha256: await sha256(canonicalJson(Option.some({ connector: {} }))) }),
      reason: different,
    },
    { name: "no jive block", change: async (answer: LockAnswer) => ({ ...answer, jiveSha256: await sha256("") }), reason: different },
    { name: "a hash that is none", change: (answer: LockAnswer) => ({ ...answer, manifestSha256: "x" }), reason: different },
    { name: "the old lockfile", change: (answer: LockAnswer) => ({ ...answer, lockfile: "old lock\n" }), reason: "Bun returned no updated lockfile" },
    { name: "a blank lockfile", change: (answer: LockAnswer) => ({ ...answer, lockfile: " \n" }), reason: "Bun returned no updated lockfile" },
  ])("gets nothing on an answer for $name", async ({ change, reason }) => {
    const started = resolving(change);
    const head = started.repository.head();
    expect(await started.add(JIRA)).toEqual(refused(reason));
    await expectNothingCommitted(started, head);
  });

  const NEEDS_MORE: ReadonlyArray<{ readonly name: string; readonly files: SourceFiles }> = [
    { name: "has workspaces", files: { "package.json": MANIFEST.replace("{", `{\n  "workspaces": [],`) } },
    { name: "patches a package", files: { "package.json": MANIFEST.replace("{", `{\n  "patchedDependencies": {},`) } },
    { name: "has a bunfig.toml", files: { "bunfig.toml": "" } },
    { name: "has an .npmrc", files: { ".npmrc": "" } },
  ];
  test.each([...NEEDS_MORE])("gets nothing where it $name, which the pipeline doesn't read", async ({ files }) => {
    const started = resolving((answer) => answer, having({ [LOCK]: "old lock\n", ...files }));
    const head = started.repository.head();
    expect(await started.add(JIRA)).toEqual(refused("updating bun.lock for this project requires its workspace, patches or install configuration"));
    expect(started.dispatches).toEqual([]);
    await expectNothingCommitted(started, head);
  });

  test("is proved by no lockfile that a pipeline didn't sign", async () => {
    const started = resolving((answer) => answer);
    const head = started.repository.head();
    expect(await started.act("proveLockPreparation", { package: JIRA })).toEqual(refused("No signed lockfile preparation result was received."));
    await expectNothingCommitted(started, head);
  });

  test("gets nothing where the lockfile can't be resolved", async () => {
    for (const { resolve, reason } of [
      { resolve: () => Promise.resolve(Result.fail("Bun resolution failed")), reason: "Bun resolution failed" },
      { resolve: () => Promise.reject(new Error("no answer")), reason: "Bun couldn't update the lockfile" },
    ]) {
      const started = start({ ...TRACKING, settings: (usual) => ({ ...usual, maybeResolveBunLock: Option.some(resolve) }) });
      const head = started.repository.head();
      expect(await started.add(JIRA)).toEqual(refused(reason));
      await expectNothingCommitted(started, head);
    }
  });
});

describe("a lockfile the organization's pipeline prepares", () => {
  const POLL_MS = 2_000;
  const tracked = (server: Server): Server => ({ ...server, settings: (usual) => ({ ...server.settings(usual), trackedLockAdd: true }) });
  /** Runs `each` whenever the server has waited for the pipeline, and moves the clock on by as long. */
  const whileWaiting = (each: () => Promise<unknown>) => {
    setSystemTime(new Date(1_800_000_000_000));
    const waitFor = async (run: () => void) => {
      await each();
      run();
    };
    globalThis.setTimeout = Object.assign((run: () => void, ms: number, ...more: ReadonlyArray<unknown>) => {
      if (ms !== POLL_MS) return later(run, ms, ...more);
      setSystemTime(new Date(Date.now() + ms));
      return later(waitFor, 0, run);
    }, later);
  };
  afterEach(() => {
    globalThis.setTimeout = later;
    setSystemTime();
  });

  const claimsOf = (head: string) => ({
    run_id: "321",
    run_attempt: "1",
    repository: "Acme/acme-organization",
    repository_id: REPOSITORY.immutableId,
    repository_owner_id: REPOSITORY.ownerImmutableId,
    workflow_ref: "Acme/acme-organization/.github/workflows/pipeline.yml@refs/heads/main",
    job_workflow_ref: PREPARATION_WORKFLOW,
    ref: "refs/heads/main",
    event_name: "workflow_dispatch",
    runner_environment: "github-hosted",
    sha: head,
  });
  const deliver = async ({ change, repository }: Started, head: string) =>
    change("acceptLockResult", {
      claims: claimsOf(head),
      result: await answerFor(repository, { package: JIRA, version: jira.version, expectedHead: head }, jira),
    });

  test("is waited for, committed with the package, and forgotten", async () => {
    const started = start(tracked(TRACKING));
    const head = started.repository.head();
    const said: Array<unknown> = [];
    whileWaiting(async () => {
      said.push((await started.rowsOf("dependencyLockRuns")).length, await deliver(started, head));
    });
    expect(await started.add(JIRA)).toMatchObject({ status: "committed" });
    expect(said).toEqual([1, { status: "accepted" }]);
    expect(started.asked("dispatchLockPreparation")).toEqual([
      {
        connection: "connection-1",
        caller: { holder: DEPENDENCIES_HOLDER, organization: ORGANIZATION },
        id: REPOSITORY.id,
        branch: "main",
        repositoryImmutableId: REPOSITORY.immutableId,
        ownerImmutableId: REPOSITORY.ownerImmutableId,
        package: JIRA,
        version: jira.version,
        expectedHead: head,
      },
    ]);
    expect(started.repository.file(LOCK)).toBe("new lock");
    expect(await started.rowsOf("dependencyLockRuns")).toEqual([]);
  });

  test("is prepared too where the server's variable says so", async () => {
    process.env["JIVE_TRACKED_LOCK_ADD"] = "enabled";
    try {
      const started = start(TRACKING);
      const head = started.repository.head();
      whileWaiting(() => deliver(started, head));
      expect(await started.add(JIRA)).toMatchObject({ status: "committed" });
    } finally {
      Reflect.deleteProperty(process.env, "JIVE_TRACKED_LOCK_ADD");
    }
  });

  test("that never comes commits nothing, is no longer waited for, and leaves no run behind", async () => {
    const started = start(tracked(TRACKING));
    const head = started.repository.head();
    const waits: Array<number> = [];
    whileWaiting(() => {
      waits.push(Date.now());
      return Promise.resolve();
    });
    expect(await started.add(JIRA)).toEqual(refused("the organization workflow did not return a prepared lock"));
    expect(waits).toHaveLength(115);
    await expectNothingCommitted(started, head);
    expect(await started.rowsOf("dependencyLockRuns")).toEqual([]);
  });

  test("that never comes because the branch had moved is asked for again on the new head", async () => {
    const started = start(tracked(TRACKING));
    const head = started.repository.head();
    const heads = () =>
      Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ expectedHead: Schema.String })))(started.asked("dispatchLockPreparation")).map(
        ({ expectedHead }) => expectedHead,
      );
    whileWaiting(async () => {
      if (started.repository.head() === head) started.repository.commit("A person's push", { "README.md": "moved\n" });
      if (heads().length === 2) await deliver(started, started.repository.head());
    });
    expect(await started.add(JIRA)).toMatchObject({ status: "committed" });
    expect(heads()).toEqual([head, started.repository.git("rev-parse", "HEAD~1")]);
  });

  test.each([
    { name: "the connector refuses", dispatched: { status: "refused", reason: "no" }, reason: "the organization workflow could not be dispatched" },
    { name: "the repository is gone", dispatched: { status: "missing" }, reason: "the organization workflow could not be dispatched" },
    {
      name: "the branch keeps moving",
      dispatched: { status: "conflict" },
      reason: `${REPOSITORY.id}'s main kept moving while ${JIRA} was being added; try again`,
    },
  ])("is never started where $name", async ({ dispatched, reason }) => {
    const started = start(tracked({ ...TRACKING, dispatched: () => dispatched }));
    const head = started.repository.head();
    expect(await started.add(JIRA)).toEqual(refused(reason));
    await expectNothingCommitted(started, head);
    expect(await started.rowsOf("dependencyLockRuns")).toEqual([]);
  });

  test("can be proved without a commit", async () => {
    const started = start(TRACKING);
    const head = started.repository.head();
    whileWaiting(() => deliver(started, head));
    expect(await started.act("proveLockPreparation", { package: JIRA })).toEqual({ status: "prepared", repository: REPOSITORY.id, head, runId: "321" });
    await expectNothingCommitted(started, head);
  });

  test.each([
    { name: "a repository without a lockfile", server: SERVER, add: JIRA, answer: refused("The repository has no tracked Bun lockfile.") },
    { name: "a package that is no connector or workflow", server: TRACKING, add: "left-pad", answer: refused("The package is not indexed.") },
    {
      name: "a package the index doesn't list",
      server: { ...TRACKING, settings: (usual) => ({ ...usual, maybeCatalog: Option.some(catalogOf(PACKAGES, [JIRA])) }) },
      add: JIRA,
      answer: refused("The package is not indexed."),
    },
    {
      name: "an organization without a connection",
      server: { ...TRACKING, connections: { github: [] } },
      add: JIRA,
      answer: { status: "needsGitHost", reason: `Needs a git-host account that can write to ${REPOSITORY.id}` },
    },
    {
      name: "an organization with two connections",
      server: { ...TRACKING, connections: { github: ["connection-1", "connection-2"] } },
      add: JIRA,
      answer: { status: "needsGitHost", reason: `Needs a git-host account that can write to ${REPOSITORY.id}` },
    },
    {
      name: "a branch that moved",
      server: { ...TRACKING, dispatched: () => ({ status: "conflict" }) },
      add: JIRA,
      answer: refused("The source branch changed during preparation."),
    },
    {
      name: "a lockfile that came from no pipeline",
      server: { ...TRACKING, settings: (usual) => ({ ...usual, maybeResolveBunLock: Option.some(() => Promise.resolve(Result.fail("resolved elsewhere"))) }) },
      add: JIRA,
      answer: refused("resolved elsewhere"),
    },
  ] satisfies ReadonlyArray<{ readonly name: string; readonly server: Server; readonly add: string; readonly answer: object }>)(
    "is not proved by $name",
    async ({ server, add, answer }) => {
      const started = start(server);
      const head = started.repository.head();
      expect(await started.act("proveLockPreparation", { package: add })).toEqual(answer);
      await expectNothingCommitted(started, head);
    },
  );
});

describe("whether an owner can add a package", () => {
  const available = async (server: Server, who: object = owner) => start(server).as(Option.some(who)).act("installAvailability");
  const blocked: Server = { ...SERVER, settings: (usual) => ({ ...usual, maybeInstallBlocked: Option.some("Lockfiles can't be prepared.") }) };

  test("is said with why not", async () => {
    expect(await available(SERVER)).toEqual({ available: true });
    expect(await available(SERVER, member)).toEqual({ available: false, reason: "Owners only" });
    expect(await available({ ...SERVER, connections: { github: [] } })).toEqual({
      available: false,
      reason: `Needs a git-host account that can write to ${REPOSITORY.id}`,
    });
    expect(await available(blocked)).toEqual({ available: false, reason: "Lockfiles can't be prepared." });
    expect(await available({ ...blocked, settings: (usual) => ({ ...blocked.settings(usual), trackedLockAdd: true }) })).toEqual({ available: true });
  });
});

describe("the packages owners added", () => {
  test("are read by a member, each as deploying until the server was built with its version", async () => {
    const read = async (dependencies: Readonly<Record<string, string>>) => {
      const { add, as } = start({ ...SERVER, settings: (usual) => ({ ...usual, dependencies }) });
      await add(JIRA);
      return as(Option.some(member)).read("additions");
    };
    const addition = {
      package: JIRA,
      kind: "connector",
      version: "0.1.1",
      commit: expect.stringMatching(/^[0-9a-f]{40}$/),
      repository: REPOSITORY.id,
      addedBy: owner.subject,
      addedAt: expect.any(Number),
    };
    expect(await read({})).toEqual({ status: "read", additions: [{ ...addition, deployed: false }] });
    expect(await read({ [JIRA]: "0.1.0" })).toMatchObject({ additions: [{ deployed: false }] });
    expect(await read({ [JIRA]: "0.1.1" })).toMatchObject({ additions: [{ deployed: true }] });
  });

  test("come newest first, fifty at most", async () => {
    const { app, as } = start(SERVER);
    await app.run(async ({ db }) => {
      for (const index of Array.range(1, 51))
        await db.insert("dependencyAdditions", {
          package: `p${index}`,
          kind: "connector",
          version: "1.0.0",
          commit: "c",
          repository: "r",
          addedBy: "a",
          addedAt: index,
        });
    });
    const { additions } = Schema.decodeUnknownSync(Schema.Struct({ additions: Schema.Array(Schema.Struct({ package: Schema.String })) }))(
      await as(Option.some(member)).read("additions"),
    );
    expect(additions.map((one) => one.package)).toEqual(
      Array.range(2, 51)
        .toReversed()
        .map((index) => `p${index}`),
    );
  });

  test("are read by no one else", async () => {
    const { as } = start(SERVER);
    for (const { name, maybeIdentity } of [...STRANGERS, ...JOBS, FORGED])
      expect({ name, answer: await as(maybeIdentity).read("additions") }).toEqual({
        name,
        answer: refused("Only a member of the organization reads its additions."),
      });
  });
});

test("a browser reaches only the functions a person calls", () => {
  const isPublic = (fn: unknown): boolean => Predicate.hasProperty(fn, "isPublic") && fn.isPublic === true;
  expect(
    Object.entries(start(SERVER).functions)
      .filter(([, fn]) => isPublic(fn))
      .map(([name]) => name)
      .toSorted(),
  ).toEqual(["add", "additions", "installAvailability"]);
});
