import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { computeLauncherTables, resourceTables } from "@jive-sh/workflow-platform";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Array, Option, Record } from "effect";
import { computeLauncherFunctions } from "../app/compute/integration";
import type { InstalledConnector } from "../app/connectors/inventory";
import { workflowFunctions } from "../app/workflows/functions";
import { NULL } from "./callers";
import { PLAIN } from "./github-pipeline";

/** What a deploy does with the organization's compute before it starts any machine: it moves old grants, and makes a declared filesystem. */
const ORGANIZATION = "org";
const POOL = "jive-compute-test";
const INSTANCE = `${POOL}/data`;
const SOURCE = { ORGANIZATION_SOURCE_REPOSITORY: "org/repo", ORGANIZATION_SOURCE_REPOSITORY_ID: "42", ORGANIZATION_GITHUB_OWNER_ID: "9" };
beforeEach(() => {
  Object.assign(process.env, SOURCE);
});
afterEach(() => {
  for (const name of Object.keys(SOURCE)) delete process.env[name];
});

const ready = { id: INSTANCE, region: "nyc3", sizeGib: 100, state: "ready" };
interface Compute {
  readonly mount: string;
  /** The accounts the organization has, by connection id, and what the connector exports of each. */
  readonly accounts: Readonly<Record<string, unknown>>;
  /** What may be granted on a filesystem, and the types the account has enabled. */
  readonly permissions: ReadonlyArray<string>;
  readonly enabled: ReadonlyArray<string>;
  /** What it answers to `filesystems.get` and `filesystems.create`. */
  readonly get: object;
  readonly create: object;
  /** The pool the organization keeps its workers to, where it has one. */
  readonly maybePool: Option.Option<string>;
  /** The rows the server starts with. */
  readonly prepared: ReadonlyArray<object>;
  readonly bindings: ReadonlyArray<object>;
}
const own = { system: "digitalocean", organization: ORGANIZATION, sealed: "secret" };
const COMPUTE: Compute = {
  mount: "computeDigitalOcean",
  accounts: { owned: own },
  permissions: ["mount", "administer"],
  enabled: ["worker", "filesystem"],
  get: { status: "missing" },
  create: { status: "ready", resource: ready },
  maybePool: Option.some(POOL),
  prepared: [],
  bindings: [],
};

const start = async (compute: Compute) => {
  const { mount } = compute;
  const calls: Array<{ readonly name: string; readonly args: unknown }> = [];
  const recording = (name: string, answer: unknown) => (_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
    calls.push({ name, args });
    return answer;
  };
  const connector: InstalledConnector = {
    ...PLAIN,
    mount,
    identity: { system: "digitalocean", name: "DigitalOcean", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } },
  };
  const input = { workflows: [], components: componentsGeneric(), connectors: { organization: ORGANIZATION, installed: [connector] } };
  const launcher = computeLauncherFunctions({
    ...input,
    organization: ORGANIZATION,
    mount,
    module: "computeLauncher",
    workerModule: "workers",
    maybeWorkerScopedPool: compute.maybePool,
  });
  const workflows = workflowFunctions({ ...input, workflowNames: [], workerModelResources: {}, otherUses: [] });
  const app = convexTest(defineSchema({ ...computeLauncherTables, ...resourceTables }), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/computeLauncher.ts": () => Promise.resolve(launcher),
    "./convex/workflows.ts": () => Promise.resolve(workflows),
  });
  app.registerComponent(mount, defineSchema({}), {
    [`./${mount}/_generated/api.ts`]: () => Promise.resolve({}),
    [`./${mount}/connection.ts`]: () =>
      Promise.resolve({
        types: queryGeneric({
          args: {},
          handler: () => [
            { provider: "compute", type: "worker", permissions: ["run"] },
            { provider: "compute", type: "filesystem", permissions: [...compute.permissions] },
          ],
        }),
        forOrganization: queryGeneric((_ctx, { organization }: { readonly organization: string }) =>
          organization === ORGANIZATION
            ? Object.keys(compute.accounts).map((connection) => ({
                connection,
                account: { id: "team", name: "Team" },
                expiresAt: NULL,
                resources: compute.enabled.map((resourceType) => ({ provider: "compute", resourceType })),
              }))
            : [],
        ),
        exportSealed: queryGeneric((_ctx, { connection }: { readonly connection: string }) => Option.getOrNull(Record.get(compute.accounts, connection))),
        migrateFilesystems: mutationGeneric(recording("migrateFilesystems", { grants: 2, resources: 1 })),
      }),
    [`./${mount}/filesystems.ts`]: () =>
      Promise.resolve({ get: actionGeneric(recording("get", compute.get)), create: actionGeneric(recording("create", compute.create)) }),
  });
  await app.run(async ({ db }) => {
    for (const row of compute.prepared) await db.insert("computePreparation", { organization: ORGANIZATION, mount, active: false, ...row });
    for (const row of compute.bindings)
      await db.insert("resourceBindings", {
        workflow: "build",
        resource: "data",
        provider: "compute",
        type: "volume",
        connection: `${mount}:owned`,
        instance: INSTANCE,
        ...row,
      });
  });
  const rows = async (table: "computePreparation" | "resourceBindings" | "computeSchedules") =>
    await app.run(async ({ db }) => await db.query(table).withIndex("by_creation_time").take(256));
  return {
    app,
    calls,
    launcher,
    workflows,
    rows,
    prepare: (args: object = {}): Promise<unknown> =>
      app.mutation(makeFunctionReference<"mutation">("computeLauncher:prepare"), { organization: ORGANIZATION, ...args }),
    readback: (): Promise<unknown> => app.query(makeFunctionReference<"query">("computeLauncher:readback"), {}),
    provision: (args: object = {}): Promise<unknown> =>
      app.action(makeFunctionReference<"action">("workflows:provisionResource"), {
        organization: ORGANIZATION,
        repository: "42",
        connection: `${mount}:owned`,
        instance: INSTANCE,
        sizeGib: 100,
        region: "nyc3",
        ...args,
      }),
  };
};
const isInternal = (definition: object) => new Map(Object.entries(definition)).get("isInternal") === true;

describe("preparing compute", () => {
  test("moves the grants of every account the organization has or shares, and keeps machines from starting", async () => {
    const shared = {
      ...own,
      organization: "account:admin",
      uses: [
        { organization: "another", reach: ["*"] },
        { organization: ORGANIZATION, reach: ["*"] },
      ],
    };
    const server = await start({ ...COMPUTE, accounts: { owned: own, shared } });
    expect(await server.prepare()).toEqual({ grants: 4, resources: 2 });
    expect(server.calls).toEqual([
      { name: "migrateFilesystems", args: { organization: ORGANIZATION, connection: "owned" } },
      { name: "migrateFilesystems", args: { organization: "account:admin", connection: "shared" } },
    ]);
    expect(await server.rows("computePreparation")).toMatchObject([
      { organization: ORGANIZATION, mount: COMPUTE.mount, active: false, workerScopedPool: POOL },
    ]);
    expect(await server.rows("computeSchedules")).toEqual([]);
  });

  test.each([
    { name: "another organization's", exported: { ...own, organization: "other-org" } },
    { name: "a person's who doesn't share it", exported: { ...own, organization: "account:admin", uses: [{ organization: "other-org" }] } },
    { name: "a person's who says nothing of sharing", exported: { ...own, organization: "account:admin" } },
    { name: "another organization's that shares it", exported: { ...own, organization: "other-org", uses: [{ organization: ORGANIZATION }] } },
    { name: "nobody's by name", exported: { ...own, organization: "account:", uses: [{ organization: ORGANIZATION }] } },
    { name: "of another system", exported: { ...own, system: "aws" } },
    { name: "gone", exported: NULL },
  ])("refuses an account that is $name, and moves nothing", async ({ exported }) => {
    const server = await start({ ...COMPUTE, accounts: { owned: exported }, bindings: [{}] });
    await expect(server.prepare()).rejects.toThrow("Unexpected compute connection owner");
    expect(server.calls).toEqual([]);
    expect(await server.rows("computePreparation")).toEqual([]);
    expect(await server.rows("resourceBindings")).toMatchObject([{ type: "volume" }]);
  });

  test("names an old volume's binding a filesystem, only for this connector's own accounts", async () => {
    const server = await start({
      ...COMPUTE,
      bindings: [{}, { resource: "gone", connection: `${COMPUTE.mount}:ended` }, { resource: "other", provider: "storage" }],
    });
    await server.prepare();
    expect(await server.rows("resourceBindings")).toMatchObject([{ type: "filesystem", instance: INSTANCE }, { type: "volume" }, { type: "volume" }]);
  });

  test("moves nothing for another compute connector, which never had volumes", async () => {
    const server = await start({ ...COMPUTE, mount: "otherCompute", accounts: { owned: { ...own, system: "other" } }, bindings: [{}] });
    expect(await server.prepare()).toEqual({ grants: 0, resources: 0 });
    expect(server.calls).toEqual([]);
    expect(await server.rows("resourceBindings")).toMatchObject([{ type: "volume" }]);
  });

  const outside = "Filesystem provisioning is outside the compute installation";
  test.each([
    { name: "another organization", args: { organization: "other-org" }, reason: "Compute deployment belongs to another organization" },
    { name: "another connector's filesystem", args: { provision: [{ connection: "otherCompute:owned", instance: INSTANCE }] }, reason: outside },
    { name: "a filesystem in another pool", args: { provision: [{ connection: `${COMPUTE.mount}:owned`, instance: "other/data" }] }, reason: outside },
    {
      name: "a pool whose name only starts the same",
      args: { provision: [{ connection: `${COMPUTE.mount}:owned`, instance: `${POOL}-2/data` }] },
      reason: outside,
    },
    { name: "a filesystem inside another", args: { provision: [{ connection: `${COMPUTE.mount}:owned`, instance: `${INSTANCE}/inner` }] }, reason: outside },
    { name: "every filesystem at once", args: { provision: [{ connection: `${COMPUTE.mount}:owned`, instance: "*" }] }, reason: outside },
    {
      name: "one right filesystem and one wrong",
      args: {
        provision: [
          { connection: `${COMPUTE.mount}:owned`, instance: INSTANCE },
          { connection: `${COMPUTE.mount}:owned`, instance: POOL },
        ],
      },
      reason: outside,
    },
  ])("refuses a deploy for $name before it touches anything", async ({ args, reason }) => {
    const server = await start(COMPUTE);
    await expect(server.prepare(args)).rejects.toThrow(reason);
    expect(server.calls).toEqual([]);
    expect(await server.rows("computePreparation")).toEqual([]);
  });

  test("takes any pool where the organization keeps to none, and forgets the pool it kept to", async () => {
    const server = await start({ ...COMPUTE, maybePool: Option.none(), prepared: [{ workerScopedPool: POOL, active: true }] });
    await server.prepare({ provision: [{ connection: `${COMPUTE.mount}:owned`, instance: "other/data" }] });
    const states = await server.rows("computePreparation");
    expect(states).toMatchObject([{ active: false }]);
    for (const state of states) expect(state).not.toHaveProperty("workerScopedPool");
  });

  test.each([{ mount: "otherCompute" }, { organization: "other-org" }])("refuses an installation that changed: %p", async (row) => {
    const server = await start({ ...COMPUTE, prepared: [row] });
    for (const activate of [false, true]) await expect(server.prepare({ activate })).rejects.toThrow("Compute installation changed");
    expect(server.calls).toEqual([]);
  });

  test("lets machines start only once it is prepared for the same pool, and schedules them then", async () => {
    for (const prepared of [[], [{}], [{ workerScopedPool: "other" }]]) {
      const early = await start({ ...COMPUTE, prepared });
      await expect(early.prepare({ activate: true })).rejects.toThrow("Prepare compute before activation");
      expect(await early.rows("computeSchedules")).toEqual([]);
    }
    const server = await start({ ...COMPUTE, prepared: [{ workerScopedPool: POOL }] });
    expect(await server.prepare({ activate: true })).toEqual({ grants: 0, resources: 0 });
    expect(await server.rows("computePreparation")).toMatchObject([{ active: true, workerScopedPool: POOL }]);
    expect(await server.rows("computeSchedules")).toMatchObject([{ module: "computeLauncher" }]);
    expect(server.calls).toEqual([]);
  });
});

describe("making a declared filesystem", () => {
  const access = { connection: "owned", caller: { organization: ORGANIZATION, holder: "repository:42" } };
  const looked = { name: "get", args: { ...access, id: INSTANCE } };

  test("asks for it as the organization's own repository, once, with the size and region declared", async () => {
    const server = await start(COMPUTE);
    expect(await server.provision()).toEqual(NULL);
    expect(server.calls).toEqual([looked, { name: "create", args: { ...access, spec: { pool: POOL, name: "data", sizeGib: 100, region: "nyc3" } } }]);
  });

  test("leaves one that is there as it is", async () => {
    const server = await start({ ...COMPUTE, get: { status: "found", resource: ready }, permissions: ["mount"] });
    expect(await server.provision()).toEqual(NULL);
    expect(server.calls).toEqual([looked]);
  });

  test.each([
    { name: "of another size", get: { status: "found", resource: { ...ready, sizeGib: 50 } }, reason: "did not confirm" },
    { name: "in another region", get: { status: "found", resource: { ...ready, region: "ams3" } }, reason: "did not confirm" },
    { name: "of another name", get: { status: "found", resource: { ...ready, id: `${POOL}/other` } }, reason: "did not confirm" },
    { name: "the connector refuses to show", get: { status: "refused", reason: "No grant." }, reason: "did not confirm" },
    { name: "that isn't ready", get: { status: "found", resource: { ...ready, state: "creating" } }, reason: "still being created" },
  ])("fails the deploy for one $name, and makes none", async ({ get, reason }) => {
    const server = await start({ ...COMPUTE, get });
    await expect(server.provision()).rejects.toThrow(reason);
    expect(server.calls).toEqual([looked]);
  });

  test.each([
    { name: "the connector refuses to make", create: { status: "refused", reason: "No grant." }, reason: "did not confirm" },
    { name: "the connector makes otherwise", create: { status: "ready", resource: { ...ready, sizeGib: 1 } }, reason: "did not confirm" },
    { name: "the connector is still making", create: { status: "ready", resource: { ...ready, state: "creating" } }, reason: "still being created" },
  ])("fails the deploy for one $name", async ({ create, reason }) => {
    await expect((await start({ ...COMPUTE, create })).provision()).rejects.toThrow(reason);
  });

  const invalid = "Invalid organization filesystem binding";
  test.each([
    { args: { organization: "other-org" } },
    { args: { repository: "43" } },
    { args: { connection: "gone:owned" } },
    { args: { connection: "owned" } },
    { args: { instance: "*" } },
    { args: { instance: POOL } },
    { args: { sizeGib: 0 } },
    { args: { sizeGib: -1 } },
    { args: { sizeGib: 1.5 } },
    { args: { region: " " } },
  ])("asks nothing for $args", async ({ args }) => {
    const server = await start(COMPUTE);
    await expect(server.provision(args)).rejects.toThrow(invalid);
    expect(server.calls).toEqual([]);
  });

  test("asks nothing on a server that doesn't know its own repository", async () => {
    delete process.env["ORGANIZATION_SOURCE_REPOSITORY_ID"];
    const server = await start(COMPUTE);
    await expect(server.provision()).rejects.toThrow(invalid);
    expect(server.calls).toEqual([]);
  });

  test.each([
    { name: "the account has no filesystems enabled", compute: { ...COMPUTE, enabled: ["worker"] }, reason: "Filesystem unavailable on this connection" },
    {
      name: "the connector grants nobody to look one up",
      compute: { ...COMPUTE, permissions: ["administer"] },
      reason: "The connector cannot look up this filesystem",
    },
  ])("asks nothing when $name", async ({ compute, reason }) => {
    const server = await start(compute);
    await expect(server.provision()).rejects.toThrow(reason);
    expect(server.calls).toEqual([]);
  });

  test("makes none where the connector grants nobody to make one", async () => {
    const server = await start({ ...COMPUTE, permissions: ["mount"] });
    await expect(server.provision()).rejects.toThrow("The connector does not support creating this filesystem");
    expect(server.calls).toEqual([looked]);
  });
});

describe("compute launcher readback", () => {
  test("reports active preparation and live wake job atomically after activation, both with and without a scoped pool", async () => {
    const scoped = await start(COMPUTE);
    expect(await scoped.readback()).toEqual({
      expected: { organization: ORGANIZATION, mount: COMPUTE.mount, module: "computeLauncher", workerScopedPool: POOL },
      preparation: { status: "missing" },
      wake: { status: "missing" },
    });

    await scoped.prepare();
    expect(await scoped.readback()).toEqual({
      expected: { organization: ORGANIZATION, mount: COMPUTE.mount, module: "computeLauncher", workerScopedPool: POOL },
      preparation: { status: "present", organization: ORGANIZATION, mount: COMPUTE.mount, active: false, workerScopedPool: POOL },
      wake: { status: "missing" },
    });

    await scoped.prepare({ activate: true });
    expect(await scoped.readback()).toEqual({
      expected: { organization: ORGANIZATION, mount: COMPUTE.mount, module: "computeLauncher", workerScopedPool: POOL },
      preparation: { status: "present", organization: ORGANIZATION, mount: COMPUTE.mount, active: true, workerScopedPool: POOL },
      wake: { status: "scheduled", nameMatches: true, generationMatches: true, state: "pending" },
    });

    const unscoped = await start({ ...COMPUTE, maybePool: Option.none() });
    await unscoped.prepare();
    await unscoped.prepare({ activate: true });
    expect(await unscoped.readback()).toEqual({
      expected: { organization: ORGANIZATION, mount: COMPUTE.mount, module: "computeLauncher" },
      preparation: { status: "present", organization: ORGANIZATION, mount: COMPUTE.mount, active: true },
      wake: { status: "scheduled", nameMatches: true, generationMatches: true, state: "pending" },
    });
  });

  test("reports duplicate preparation rows, canceled wake jobs, wrong wake target, and wrong wake generation", async () => {
    const server = await start(COMPUTE);
    await server.prepare();
    await server.prepare({ activate: true });

    const schedule = Option.getOrThrow(
      Option.fromNullOr(
        await server.app.run((ctx) =>
          ctx.db
            .query("computeSchedules")
            .withIndex("by_module", (q) => q.eq("module", "computeLauncher"))
            .unique(),
        ),
      ),
    );
    await server.app.run(async (ctx) => {
      await ctx.scheduler.cancel(schedule.job);
    });
    expect(await server.readback()).toMatchObject({
      preparation: { status: "present", active: true },
      wake: { status: "scheduled", nameMatches: true, generationMatches: true, state: "canceled" },
    });

    await server.app.run(async (ctx) => {
      const wrongGeneration = await ctx.scheduler.runAfter(60_000, makeFunctionReference<"mutation">("computeLauncher:wake"), { generation: "stale" });
      await ctx.db.patch(schedule._id, { job: wrongGeneration });
    });
    expect(await server.readback()).toMatchObject({
      wake: { status: "scheduled", nameMatches: true, generationMatches: false, state: "pending" },
    });

    await server.app.run(async (ctx) => {
      const wrongName = await ctx.scheduler.runAfter(60_000, makeFunctionReference<"mutation">("computeLauncher:prepare"), { organization: ORGANIZATION });
      await ctx.db.patch(schedule._id, { job: wrongName });
    });
    expect(await server.readback()).toMatchObject({
      wake: { status: "scheduled", nameMatches: false, generationMatches: false, state: "pending" },
    });

    await server.app.run(async (ctx) => {
      await ctx.db.insert("computePreparation", { organization: ORGANIZATION, mount: COMPUTE.mount, active: true, workerScopedPool: POOL });
      await ctx.db.insert("computeSchedules", { module: "computeLauncher", generation: "extra", job: schedule.job });
    });
    expect(await server.readback()).toMatchObject({
      preparation: { status: "multiple" },
      wake: { status: "multiple" },
    });
  });
});

test("all three are for the deployment's admin alone", async () => {
  const { launcher, workflows } = await start(COMPUTE);
  expect(Array.map([launcher.prepare, launcher.readback, workflows.provisionResource], isInternal)).toEqual([true, true, true]);
});
