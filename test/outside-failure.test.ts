import { type OutsideFailure } from "@jive-sh/workflow-platform";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import { SEED_SYNCED_SESSION_DEFAULTS, seedSyncedSession } from "./synced-session-fixture";
import schema from "./comments/convex/schema";
import { platformModules, platformSchema } from "./platform-component";

const Taken = Schema.Struct({ run: Schema.String, task: Schema.Struct({ fields: Schema.Struct({ name: Schema.String }) }) });
const HOUR = 60 * 60_000;
afterEach(() => {
  setSystemTime();
});

/**
 * Reported through the organization's `workers:fail` and its `workflows:fail`, with the workflow platform's real
 * component: the component gets `outside`, so the task waits for the service's `retryAt`.
 */
test("a task whose run an outside service failed waits for the service's retry time, and then keeps its place ahead of later ones", async () => {
  let now = Date.parse("2026-12-14T09:00:00Z");
  /** Moves the clock on: the platform's engine reads it as `Date.now()`. */
  const wait = (ms: number) => {
    now += ms;
    setSystemTime(new Date(now));
  };
  wait(0);
  const app = convexTest(schema, {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/workflows.ts": () => import("./comments/convex/workflows"),
    "./convex/workers.ts": () => import("./comments/convex/workers"),
  });
  for (const name of ["commentAnswering", "reviewing"]) app.registerComponent(name, platformSchema, platformModules);
  await app.action(makeFunctionReference<"action">("workflows:register"), {});
  await app.finishAllScheduledFunctions(() => {});
  const sessionToken = await seedSyncedSession(app.run.bind(app), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: "acme",
    accountId: "account-1",
    maybeDeviceId: Option.some("device-1"),
    isAdmin: true,
    maybeNow: Option.some(now),
    maybeExpiresAt: Option.some(now + 24 * HOUR),
  });
  const refreshSync = () =>
    app.run(async (ctx) => {
      const state = Option.getOrThrow(
        Option.fromNullOr(
          await ctx.db
            .query("sessionSyncState")
            .withIndex("by_organization", (q) => q.eq("organization", "acme"))
            .unique(),
        ),
      );
      await ctx.db.patch(state._id, { lastSyncAt: now });
    });
  const take = async () => {
    await refreshSync();
    return Schema.decodeUnknownSync(Taken)(
      await app.mutation(makeFunctionReference<"mutation">("workers:take"), {
        sessionToken,
        steps: [{ workflow: "reviewing", step: "review" }],
        leaseMs: 60_000,
      }),
    );
  };

  for (const name of ["first", "second", "third"]) {
    await app.mutation(makeFunctionReference<"mutation">("workflows:createTask"), { workflow: "reviewing", fields: { name } });
    wait(1);
  }
  const first = await take();
  expect(first.task.fields.name).toBe("first");
  const outside: OutsideFailure = {
    service: "claude",
    reason: "You've hit your weekly limit",
    retryAt: now + 3 * HOUR,
  };
  await app.mutation(makeFunctionReference<"mutation">("workers:fail"), {
    sessionToken,
    workflow: "reviewing",
    run: first.run,
    error: "claude: You've hit your weekly limit",
    outside,
  });

  // A failure of the step's own would wait at most 30 minutes; two hours on, the task still waits for the service.
  wait(2 * HOUR);
  const second = await take();
  expect(second.task.fields.name).toBe("second");
  await app.mutation(makeFunctionReference<"mutation">("workflows:complete"), { workflow: "reviewing", run: second.run, endState: "done" });
  wait(HOUR);
  expect((await take()).task.fields.name).toBe("first");
});
