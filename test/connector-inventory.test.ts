import { describe, expect, test } from "bun:test";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { Option } from "effect";
import { ConnectorInventory, type InstalledConnector, type InventoryReader } from "../app/connectors/inventory";
import { NULL } from "./callers";
import { PLAIN } from "./github-pipeline";

/** What the organization reads of its connectors, over connectors whose answers are made here and whose calls are recorded. */
const ORGANIZATION = "acme";
const identity = { system: "digitalocean", name: "DigitalOcean", reach: "account" as const, passkeySites: [], signIn: { _tag: "NotOffered" as const } };
const COMPUTE: InstalledConnector = { ...PLAIN, mount: "compute", identity };
const MODELS: InstalledConnector = { ...PLAIN, mount: "models", identity: { ...identity, system: "anthropic", name: "Claude" }, modelGroups: true };

const WORKER_TYPE = { provider: "compute", type: "worker", permissions: ["run"] };
const ACCOUNT = { connection: "c1", account: { id: "team-1", name: "Team" }, resources: [{ provider: "compute", resourceType: "worker" }] };
interface Answers {
  readonly types: unknown;
  readonly forOrganization: unknown;
  readonly capacity: unknown;
}
const ANSWERS: Answers = { types: [WORKER_TYPE], forOrganization: [ACCOUNT], capacity: { available: true } };

const componentOf = (mount: string) => {
  const functionsOf = (module: string, ...names: ReadonlyArray<string>) =>
    Object.fromEntries(names.map((name) => [name, makeFunctionReference(`${mount}/${module}:${name}`)]));
  return {
    connection: functionsOf("connection", "types", "forOrganization"),
    inference: functionsOf("inference", "capacity"),
    classifiers: functionsOf("classifiers", "capacity"),
  };
};
const inventoryOf = (installed: ReadonlyArray<InstalledConnector>, answers: Answers) => {
  const calls: Array<{ readonly name: string; readonly args: unknown }> = [];
  const inventory = new ConnectorInventory({
    organization: ORGANIZATION,
    installed,
    components: Object.fromEntries(installed.map(({ mount }) => [mount, componentOf(mount)])),
  });
  const ctx: InventoryReader = {
    runQuery: (reference, args) => {
      const name = getFunctionName(reference);
      calls.push({ name, args });
      return Promise.resolve(name.endsWith(":types") ? answers.types : name.endsWith(":forOrganization") ? answers.forOrganization : answers.capacity);
    },
  };
  return { inventory, ctx, calls };
};

describe("connector inventory surface", () => {
  test("exposes no allow method (connector grants are removed in 7.0.0)", () => {
    const { inventory } = inventoryOf([MODELS], ANSWERS);
    expect("allow" in inventory).toBe(false);
    expect("allow" in ConnectorInventory.prototype).toBe(false);
  });
});

describe("a model's capacity", () => {
  const generator = { provider: "agentic", type: "generative-inference", connection: "models:c1", id: "account" };

  test("is what the connector says, with nothing in it that isn't public", async () => {
    const { inventory, ctx, calls } = inventoryOf([MODELS], {
      ...ANSWERS,
      capacity: {
        available: true,
        plan: "Max",
        email: "private@example.test",
        windows: [
          { window: "Weekly", remainingPercent: 65, resetsAt: 1_900_000_000_000, account: "private" },
          { window: "Daily", remainingPercent: 0 },
          { window: "Hourly", remainingPercent: 100 },
          { window: "Too much", remainingPercent: 101 },
          { window: "Too little", remainingPercent: -1 },
          { window: "In words", remainingPercent: "50", resetsAt: "soon" },
          { window: "Unsaid" },
        ],
      },
    });
    expect<unknown>(await inventory.findModelCapacity(ctx, generator, "opus")).toEqual(
      Option.some({
        icon: "anthropic",
        connector: "Claude",
        available: true,
        maybeAccount: Option.none(),
        maybePlan: Option.some("Max"),
        maybeWindows: Option.some([
          { window: "Weekly", remainingPercent: 65, resetsAt: 1_900_000_000_000 },
          { window: "Daily", remainingPercent: 0 },
          { window: "Hourly", remainingPercent: 100 },
          { window: "Too much", remainingPercent: NULL },
          { window: "Too little", remainingPercent: NULL },
          { window: "In words", remainingPercent: NULL },
          { window: "Unsaid", remainingPercent: NULL },
        ]),
      }),
    );
    expect(calls).toEqual([{ name: "models/inference:capacity", args: { connection: "c1", organization: ORGANIZATION, id: "account", model: "opus" } }]);
  });

  test("passes target.id (immutable id or instance) with organization and zero caller for both model queries", async () => {
    const { inventory, ctx, calls } = inventoryOf([MODELS], ANSWERS);
    const pinned = { ...generator, id: "imm-account-1" };
    await inventory.findModelCapacity(ctx, pinned, "opus");
    expect(await inventory.inferenceAvailable(ctx, pinned)).toBe(true);
    expect(calls).toEqual([
      { name: "models/inference:capacity", args: { connection: "c1", organization: ORGANIZATION, id: "imm-account-1", model: "opus" } },
      { name: "models/inference:capacity", args: { connection: "c1", organization: ORGANIZATION, id: "imm-account-1" } },
    ]);
  });

  test("of a classifier is asked of the connector's classifiers", async () => {
    const { inventory, ctx, calls } = inventoryOf([MODELS], ANSWERS);
    expect<unknown>(await inventory.findModelCapacity(ctx, { ...generator, provider: "classifier", type: "classifier", id: "jev" }, "jev")).toEqual(
      Option.some({
        icon: "anthropic",
        connector: "Claude",
        available: true,
        maybeAccount: Option.none(),
        maybePlan: Option.none(),
        maybeWindows: Option.none(),
      }),
    );
    expect(calls.map(({ name }) => name)).toEqual(["models/classifiers:capacity"]);
  });

  test.each([
    { name: "a connector that checks no models", installed: [{ ...MODELS, modelGroups: false }], target: generator },
    { name: "a connector mounted twice", installed: [MODELS, MODELS], target: generator },
    { name: "a connector that isn't installed", installed: [COMPUTE], target: generator },
    { name: "every instance at once", installed: [MODELS], target: { ...generator, id: "*" } },
    { name: "no instance", installed: [MODELS], target: { ...generator, id: "" } },
  ])("is asked of nothing for $name", async ({ installed, target }) => {
    const { inventory, ctx, calls } = inventoryOf(installed, ANSWERS);
    expect(await inventory.findModelCapacity(ctx, target, "opus")).toEqual(Option.none());
    expect(calls).toEqual([]);
  });

  test.each([
    { capacity: NULL },
    { capacity: {} },
    { capacity: { available: "yes" } },
    { capacity: [true] },
    { capacity: { status: "refused", reason: "No grant" } },
    { capacity: { status: "refused", reason: "Different model", available: true, plan: "private", windows: [{ window: "Weekly", remainingPercent: 15 }] } },
  ])("is none when the connector answers $capacity", async ({ capacity }) => {
    const { inventory, ctx } = inventoryOf([MODELS], { ...ANSWERS, capacity });
    expect(await inventory.findModelCapacity(ctx, generator, "opus")).toEqual(Option.none());
    expect(await inventory.inferenceAvailable(ctx, generator)).toBe(false);
  });
});

describe("a compute connection", () => {
  test("names the account it runs on and what may be granted there", async () => {
    const { inventory, ctx, calls } = inventoryOf([COMPUTE], ANSWERS);
    expect(await inventory.findComputeConnection(ctx, "compute:c1", "worker")).toEqual(
      Option.some({ mount: "compute", providerAccountId: "team-1", permissions: ["run"] }),
    );
    expect(calls).toEqual([
      { name: "compute/connection:types", args: {} },
      { name: "compute/connection:forOrganization", args: { organization: ORGANIZATION } },
    ]);
  });

  test.each([
    { name: "of a connector mounted twice", installed: [COMPUTE, COMPUTE], connection: "compute:c1", answers: ANSWERS },
    { name: "of a connector that isn't installed", installed: [MODELS], connection: "compute:c1", answers: ANSWERS },
    {
      name: "whose id has a space",
      installed: [COMPUTE],
      connection: "compute:c 1",
      answers: { ...ANSWERS, forOrganization: [{ ...ACCOUNT, connection: "c 1" }] },
    },
    {
      name: "whose id has a second colon",
      installed: [COMPUTE],
      connection: "compute:c1:2",
      answers: { ...ANSWERS, forOrganization: [{ ...ACCOUNT, connection: "c1:2" }] },
    },
    {
      name: "whose worker is another provider's",
      installed: [COMPUTE],
      connection: "compute:c1",
      answers: { ...ANSWERS, types: [{ ...WORKER_TYPE, provider: "queue" }] },
    },
    { name: "whose worker is offered twice", installed: [COMPUTE], connection: "compute:c1", answers: { ...ANSWERS, types: [WORKER_TYPE, WORKER_TYPE] } },
    {
      name: "whose connector doesn't say what may be granted",
      installed: [COMPUTE],
      connection: "compute:c1",
      answers: { ...ANSWERS, types: [{ provider: "compute", type: "worker" }] },
    },
    { name: "that grants no run", installed: [COMPUTE], connection: "compute:c1", answers: { ...ANSWERS, types: [{ ...WORKER_TYPE, permissions: ["read"] }] } },
    { name: "that isn't attached", installed: [COMPUTE], connection: "compute:c2", answers: ANSWERS },
    { name: "attached twice", installed: [COMPUTE], connection: "compute:c1", answers: { ...ANSWERS, forOrganization: [ACCOUNT, ACCOUNT] } },
    {
      name: "with a blank account id",
      installed: [COMPUTE],
      connection: "compute:c1",
      answers: { ...ANSWERS, forOrganization: [{ ...ACCOUNT, account: { id: " ", name: "Team" } }] },
    },
    {
      name: "whose account hasn't enabled workers",
      installed: [COMPUTE],
      connection: "compute:c1",
      answers: { ...ANSWERS, forOrganization: [{ ...ACCOUNT, resources: [{ provider: "compute", resourceType: "filesystem" }] }] },
    },
    {
      name: "whose connector doesn't say what is enabled",
      installed: [COMPUTE],
      connection: "compute:c1",
      answers: { ...ANSWERS, forOrganization: [{ connection: "c1", account: { id: "team-1" } }] },
    },
  ])("$name is none", async ({ installed, connection, answers }) => {
    const { inventory, ctx } = inventoryOf(installed, answers);
    expect(await inventory.findComputeConnection(ctx, connection, "worker")).toEqual(Option.none());
  });
});
