import { pipelineContext } from "../app/ci-gate/http";
import { afterAll, afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  actionGeneric,
  componentsGeneric,
  defineSchema,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type GenericActionCtx,
  type GenericDataModel,
} from "convex/server";
import { convexTest } from "convex-test";
import { Array, Option, Record, Result, Schema } from "effect";
import { DEPENDENCY_DEFAULTS, dependencyFunctions, type DependencyInput } from "../app/dependencies/functions";
import type { PublishedPackage, SourceFiles } from "../app/dependencies/kinds";
import { lockCallback } from "../app/dependencies/lock-callback";
import type { PackageCatalog } from "../app/dependencies/package-catalog";
import { SOURCE_OWNER_ID_VARIABLE, SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE } from "../app/dependencies/source-repository";
import { dependencyTables } from "../app/dependencies/tables";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { createTeamPolicy, teamFunctions, teamTables } from "../app/teams/index";
import { NULL, ORGANIZATION, owner } from "./callers";
import { PUBLISHED_CONNECTORS, publishedConnector, TEMPLATE_FILES } from "./connector-versions";
import { isTestSyncedCaller, seedSyncedCallerToken } from "./synced-session-fixture";

/**
 * An organization's server that adds packages, over a git host made here: a real git repository in a scratch folder,
 * whose archives `git archive` makes (so they carry git's own commit id) and whose commits are real commits. It keeps the
 * git host contract's checks: a call needs its holder's grant, pinned to the repository's id, and a commit is made only
 * on the head it expects.
 */
const scratch = join(process.cwd(), ".scratch");
const folders: Array<string> = [];
const newFolder = (): string => {
  mkdirSync(scratch, { recursive: true });
  const folder = mkdtempSync(join(scratch, "repository-"));
  folders.push(folder);
  return folder;
};

export const REPOSITORY = { id: "acme/acme-organization", immutableId: "1000", ownerImmutableId: "84" };
export const SOURCE = {
  [SOURCE_REPOSITORY_VARIABLE]: "Acme/acme-organization",
  [SOURCE_REPOSITORY_ID_VARIABLE]: REPOSITORY.immutableId,
  [SOURCE_OWNER_ID_VARIABLE]: REPOSITORY.ownerImmutableId,
};
/** What the git host's archive links carry, as a private repository's do. */
export const TOKEN = "gho_the-connections-own-token";

const spawn = (cwd: string, command: ReadonlyArray<string>) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync([...command], {
    cwd,
    env: { PATH: Option.getOrElse(Option.fromUndefinedOr(process.env["PATH"]), () => ""), HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (exitCode !== 0) throw new Error(`${command.join(" ")}: ${stderr.toString()}`);
  return stdout;
};

/** The one repository of the git host. */
export class Repository {
  readonly folder = newFolder();
  constructor(files: SourceFiles) {
    this.git("init", "-q", "-b", "main");
    this.commit("Initial commit", files);
  }
  git(...args: ReadonlyArray<string>): string {
    return spawn(this.folder, ["git", "-c", "user.name=test", "-c", "user.email=test@example.com", ...args])
      .toString()
      .trim();
  }
  commit(title: string, files: SourceFiles): string {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(this.folder, path)), { recursive: true });
      writeFileSync(join(this.folder, path), text);
    }
    this.git("add", "-A");
    this.git("commit", "-q", "-m", title);
    return this.head();
  }
  head(): string {
    return this.git("rev-parse", "HEAD");
  }
  /** A file as it is committed, without the newline at its end, which `git show` drops. */
  file(path: string): string {
    return this.git("show", `HEAD:${path}`);
  }
  changedInHead(): ReadonlyArray<string> {
    return this.git("diff", "--name-only", "HEAD~1", "HEAD").split("\n").toSorted();
  }
  archive(commit: string): Uint8Array<ArrayBuffer> {
    return new Uint8Array(spawn(this.folder, ["git", "archive", "--format=tar.gz", `--prefix=acme-acme-organization-${commit.slice(0, 7)}/`, commit]));
  }
}

/** The `exports` a workflow package's build publishes: its workflows, and since jive-abstract-agentic-workflow 0.5.0 their names. */
const workflowExports = (more: object) => ({
  ".": { types: "./src/index.ts", import: "./dist/index.js" },
  "./README.md": "./README.md",
  "./workflows": "./src/generated/workflows.ts",
  ...more,
});
const PLAIN = { version: "0.3.0", dependencies: {}, maybeJive: Option.none(), maybeExports: Option.none() };
export const WORKFLOW: PublishedPackage = {
  ...PLAIN,
  name: "jive-agentic-workflow-skill-refinement",
  maybeExports: Option.some(workflowExports({ "./workflow-names": "./src/generated/workflow-names.ts" })),
};
/** A workflow package built before its build wrote the names module. */
export const WORKFLOW_WITHOUT_NAMES: PublishedPackage = {
  ...PLAIN,
  name: "jive-agentic-workflow-comment-answering",
  maybeExports: Option.some(workflowExports({})),
};
/** A retired connector, still in the index, which lists every `jive-connector-` name. */
export const RETIRED: PublishedPackage = {
  ...PLAIN,
  name: "jive-connector-task-board-jira",
  version: "0.2.1",
  dependencies: { "jive-abstract-connector": "0.8.1", "jive-abstract-connector-task-board": "0.1.3" },
};
const NAMES = [
  "jive-connector-github",
  "jive-connector-cloudflare",
  "jive-connector-jira",
  "jive-connector-convex",
  "jive-connector-digitalocean",
  "jive-connector-npm",
] as const;
export const PACKAGES: ReadonlyArray<PublishedPackage> = [...NAMES.map(publishedConnector), WORKFLOW, WORKFLOW_WITHOUT_NAMES, RETIRED];

/** Jive's public index and npm, as fixed answers: every package given, but for those the index leaves out. */
export const catalogOf = (packages: ReadonlyArray<PublishedPackage>, unlisted: ReadonlyArray<string> = []): PackageCatalog => ({
  listed: ({ name, kind }) =>
    Promise.resolve(Result.succeed(!unlisted.includes(name) && packages.some((one) => one.name === name && name.startsWith(kind.prefix)))),
  latest: (name) =>
    Promise.resolve(
      Result.fromOption(
        Array.findFirst(packages, (one) => one.name === name),
        () => `npm has no package ${name}`,
      ),
    ),
});

export interface Server {
  readonly files: SourceFiles;
  readonly settings: (usual: DependencyInput) => DependencyInput;
  /** The connections the organization has of each git host connector. */
  readonly connections: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Runs before each commit the server makes, in turn, as a person's push would. */
  readonly beforeCommit: ReadonlyArray<(repository: Repository) => void>;
  /** What the connector answers when the server starts the pipeline to prepare a lockfile. */
  readonly dispatched: () => unknown;
  /** What it answers when it is asked whether an account can write. */
  readonly access: (connection: string) => unknown;
}
export const GITHUB = { mount: "github", movesFrom: [] };
export const SERVER: Server = {
  files: { ...TEMPLATE_FILES, "README.md": "acme\n" },
  settings: (usual) => usual,
  connections: { github: ["connection-1"] },
  beforeCommit: [],
  dispatched: () => ({ status: "dispatched", runId: "321" }),
  access: () => ({ writable: true }),
};

export interface Call {
  readonly name: string;
  readonly args: unknown;
}
const Grant = Schema.Struct({ instance: Schema.String, permission: Schema.String, immutableId: Schema.String });
const Allowed = Schema.Struct({ holder: Schema.String, connection: Schema.String, organization: Schema.String, grants: Schema.Array(Grant) });
const Asked = Schema.Struct({ connection: Schema.String, id: Schema.String, caller: Schema.Struct({ holder: Schema.String, organization: Schema.String }) });
const Commit = Schema.Struct({
  branch: Schema.String,
  expectedHead: Schema.String,
  title: Schema.String,
  repositoryImmutableId: Schema.String,
  ownerImmutableId: Schema.String,
  files: Schema.Array(Schema.Struct({ path: Schema.String, contents: Schema.String })),
});
const Tables = defineSchema({
  ...dependencyTables,
  ...sessionSyncTables,
  ...teamTables,
});

/** The archives a test's server may download, by address. */
const archives = new Map<string, () => Uint8Array<ArrayBuffer>>();
const before = Record.map(SOURCE, (_value, name) => Option.fromUndefinedOr(process.env[name]));
// Assigned, not spied on: once any convex-test handler has run in this process, `fetch` is its accessor, which `spyOn` can't wrap.
const realFetch = globalThis.fetch;
/** Has every download answered by `answer`, until the test ends. */
export const answerDownloads = (answer: (url: string) => Promise<Response>): void => {
  globalThis.fetch = Object.assign((url: string | URL | Request) => answer(String(url)), { preconnect: realFetch.preconnect });
};
/** Sets the server's own repository and its downloads for each test of a file, and puts everything back. Each file that uses this server calls it. */
export const useDependencyServer = (): void => {
  beforeEach(() => {
    Object.assign(process.env, SOURCE);
    answerDownloads((url) =>
      Promise.resolve(
        Option.match(Option.fromUndefinedOr(archives.get(url)), {
          onNone: () => new Response("no", { status: 404 }),
          onSome: (archive) => new Response(archive()),
        }),
      ),
    );
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    archives.clear();
    for (const [name, maybeValue] of Object.entries(before)) {
      if (Option.isSome(maybeValue)) process.env[name] = maybeValue.value;
      else Reflect.deleteProperty(process.env, name);
    }
  });
  afterAll(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
};

export const start = (server: Server) => {
  const repository = new Repository(server.files);
  const calls: Array<Call> = [];
  const grants = new Map<string, typeof Allowed.Type>();
  const pushes = [...server.beforeCommit];
  const functions = dependencyFunctions(
    server.settings({
      ...DEPENDENCY_DEFAULTS,
      organization: ORGANIZATION,
      connectors: [GITHUB],
      components: componentsGeneric(),
      dependencies: {},
      module: "dependencies",
      maybeRepositoryAccounts: Option.none(),
      checkWriteAccess: false,
      maybeSourceHead: Option.none(),
      maybeCatalog: Option.some(catalogOf(PACKAGES)),
    }),
  );
  // The second module is the route's callback, as an action.
  const app = convexTest(Tables, {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/dependencies.ts": () => Promise.resolve(functions),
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
    "./convex/callback.ts": () =>
      Promise.resolve({
        take: actionGeneric(
          async (
            ctx: GenericActionCtx<GenericDataModel>,
            args: {
              identity: Record<string, string> & {
                issuer: string;
                subject: string;
                tokenIdentifier: string;
              };
              answer: Record<string, unknown>;
            },
          ) =>
            Option.getOrElse(Option.fromUndefinedOr(await lockCallback("dependencies")(pipelineContext(ctx, args.identity), args.answer)), () => "not taken"),
        ),
      }),
  });

  const recording = (name: string, answer: (args: unknown) => unknown) => (_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
    calls.push({ name, args });
    return answer(args);
  };
  /** Whether the caller holds a permission on the repository, as this server's own holder. */
  const holds = (asked: unknown, permission: string): boolean => {
    const { id, connection, caller } = Schema.decodeUnknownSync(Asked)(asked);
    return (
      id === REPOSITORY.id &&
      caller.organization === ORGANIZATION &&
      Option.exists(
        Option.fromUndefinedOr(grants.get(caller.holder)),
        (allowed) =>
          allowed.connection === connection &&
          allowed.organization === ORGANIZATION &&
          allowed.grants.some((grant) => grant.permission === permission && grant.instance === REPOSITORY.id && grant.immutableId === REPOSITORY.immutableId),
      )
    );
  };
  for (const [mount, connections] of Object.entries(server.connections))
    app.registerComponent(mount, defineSchema({}), {
      [`./${mount}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${mount}/connection.ts`]: () =>
        Promise.resolve({
          types: queryGeneric({
            args: {},
            handler: () =>
              mount === "sites"
                ? [{ provider: "static-site-host", type: "site" }]
                : [
                    { provider: "git-host", type: "organization" },
                    { provider: "git-host", type: "repository" },
                  ],
          }),
          forOrganization: queryGeneric((_ctx, { organization }: { readonly organization: string }) =>
            organization === ORGANIZATION ? connections.map((connection) => ({ connection, account: { id: "a", name: "A" } })) : [],
          ),
          allow: mutationGeneric(
            recording("allow", (args) => {
              const allowed = Schema.decodeUnknownSync(Allowed)(args);
              grants.set(allowed.holder, allowed);
              return NULL;
            }),
          ),
        }),
      [`./${mount}/repositories.ts`]: () =>
        Promise.resolve({
          archiveLink: actionGeneric(
            recording("archiveLink", (args) => {
              if (!holds(args, "read")) return { status: "refused", reason: "no read grant" };
              const commit = repository.git("rev-parse", Schema.decodeUnknownSync(Schema.Struct({ ref: Schema.String }))(args).ref);
              const url = `https://codeload.example/${REPOSITORY.id}/legacy.tar.gz/${commit}?token=${TOKEN}`;
              archives.set(url, () => repository.archive(commit));
              return { status: "issued", url, expiresAt: NULL };
            }),
          ),
          sourceWriteAccess: actionGeneric(
            recording("sourceWriteAccess", (args) =>
              holds(args, "read") ? server.access(Schema.decodeUnknownSync(Asked)(args).connection) : { status: "refused", reason: "no read grant" },
            ),
          ),
          dispatchLockPreparation: actionGeneric(recording("dispatchLockPreparation", () => server.dispatched())),
          commitSource: actionGeneric(
            recording("commitSource", (args) => {
              if (!holds(args, "write-source")) return { status: "refused", reason: "no write-source grant" };
              const { branch, expectedHead, title, files, repositoryImmutableId, ownerImmutableId } = Schema.decodeUnknownSync(Commit)(args);
              if (repositoryImmutableId !== REPOSITORY.immutableId || ownerImmutableId !== REPOSITORY.ownerImmutableId) return { status: "missing" };
              for (const push of pushes.splice(0, 1)) push(repository);
              if (branch !== "main" || expectedHead !== repository.head()) return { status: "conflict" };
              return {
                status: "committed",
                commit: repository.commit(
                  title,
                  Object.fromEntries(files.map(({ path, contents }) => [path, Buffer.from(contents, "base64").toString("utf8")])),
                ),
              };
            }),
          ),
        }),
    });

  /** The functions as one caller reaches them, or the server's own code where they are internal. */
  const as = (maybeIdentity: Option.Option<object>, internal = false) => {
    const resolveCall = async (args: object) => {
      if (internal) return { caller: app, args: { ...args } };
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
      act: async (name: string, args: object = {}): Promise<unknown> => {
        const { caller, args: withAuth } = await resolveCall(args);
        return caller.action(makeFunctionReference<"action">(`dependencies:${name}`), withAuth);
      },
      read: async (name: string, args: object = {}): Promise<unknown> => {
        const { caller, args: withAuth } = await resolveCall(args);
        return caller.query(makeFunctionReference<"query">(`dependencies:${name}`), withAuth);
      },
      change: async (name: string, args: object = {}): Promise<unknown> => {
        const { caller, args: withAuth } = await resolveCall(args);
        return caller.mutation(makeFunctionReference<"mutation">(`dependencies:${name}`), withAuth);
      },
    };
  };
  const add = (name: string, who: object = owner): Promise<unknown> => as(Option.some(who)).act("add", { package: name });
  const rowsOf = async (table: "dependencyAdditions" | "dependencyLockRuns") =>
    (await app.run(({ db }) => db.query(table).withIndex("by_creation_time").take(256))).map(({ _id, _creationTime, ...row }) => row);
  /** The answer each run that is waited for has been given, or none. */
  const answers = async () =>
    (await app.run(({ db }) => db.query("dependencyLockRuns").withIndex("by_creation_time").take(256))).map((run) => Option.fromUndefinedOr(run.result));
  const asked = (name: string): ReadonlyArray<unknown> => calls.filter((one) => one.name === name).map(({ args }) => args);
  return {
    app,
    functions,
    repository,
    calls,
    asked,
    grants,
    as,
    add,
    rowsOf,
    answers,
    ...as(Option.none(), true),
  };
};
export const VERSION_OF = Object.fromEntries(PUBLISHED_CONNECTORS.map(({ name, version }) => [name, version]));
/** `text` with `from`, which it must hold exactly once, replaced by `to`. */
export const replacedOnce = (text: string, from: string, to: string): string => {
  if (text.split(from).length !== 2) throw new Error(`expected exactly one ${from}`);
  return text.replace(from, () => to);
};
