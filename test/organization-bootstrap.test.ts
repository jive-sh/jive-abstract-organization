import { expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Option, Path, Redacted, Schema } from "effect";
import { bootstrapOrganization, bootstrapTarget } from "../src/deploy/bootstrap";
import { writeBootstrapTemplate } from "../src/deploy/bootstrap-template";

const key = "prod:fixture|fixture-deploy-key";
const url = "https://fixture.convex.cloud";
const organization = "worker-fixture";
/** What the fixture's backend and CLI remember between commands. */
const State = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    app: Schema.String,
    table: Schema.String,
    component: Schema.String,
    variables: Schema.Array(Schema.String),
    pushes: Schema.Number,
    failPush: Schema.Boolean,
  }),
);
const decodeState = Schema.decodeSync(State);
const encodeState = Schema.encodeSync(State);

test("bootstrap accepts only a scoped managed key or a self-hosted admin key", async () => {
  const request = {
    maybeOrganization: Option.some(organization),
    maybeUrl: Option.some(url),
    maybeHosting: Option.some("managed"),
    maybeDeployKey: Option.some(key),
    maybeAdminKey: Option.none<string>(),
  };
  const managed = await Effect.runPromise(bootstrapTarget(request));
  expect(managed).toEqual({ organization, target: { hosting: "managed", url, deployKey: Redacted.make(key) } });
  for (const maybeDeployKey of [...["project:fixture|secret", "preview:fixture|secret", "unscoped"].map(Option.some), Option.none<string>()]) {
    await expect(Effect.runPromise(bootstrapTarget({ ...request, maybeDeployKey }))).rejects.toThrow("deployment-scoped");
  }
  await expect(Effect.runPromise(bootstrapTarget({ ...request, maybeAdminKey: Option.some("ambiguous") }))).rejects.toThrow("deployment-scoped");
  await expect(Effect.runPromise(bootstrapTarget({ ...request, maybeUrl: Option.some("https://user:secret@fixture.convex.cloud") }))).rejects.toThrow(
    "HTTPS origin",
  );
  await expect(Effect.runPromise(bootstrapTarget({ ...request, maybeUrl: Option.none() }))).rejects.toThrow("Expected a Convex deployment URL.");
  for (const maybeOrganization of [Option.none<string>(), Option.some("Worker_Fixture"), Option.some("ab")]) {
    await expect(Effect.runPromise(bootstrapTarget({ ...request, maybeOrganization }))).rejects.toThrow("Expected an organization name");
  }
  const selfHostedRequest = {
    ...request,
    maybeHosting: Option.some("self-hosted"),
    maybeUrl: Option.some("http://127.0.0.1:3210"),
    maybeDeployKey: Option.none<string>(),
    maybeAdminKey: Option.some("fixture-admin-key"),
  };
  const selfHosted = await Effect.runPromise(bootstrapTarget(selfHostedRequest));
  expect(selfHosted.target).toEqual({ hosting: "selfHosted", url: "http://127.0.0.1:3210", adminKey: Redacted.make("fixture-admin-key") });
  for (const refused of [
    { maybeAdminKey: Option.some(" ") },
    { maybeAdminKey: Option.none<string>() },
    { maybeDeployKey: Option.some(key) },
    { maybeHosting: Option.none<string>() },
  ]) {
    await expect(Effect.runPromise(bootstrapTarget({ ...selfHostedRequest, ...refused }))).rejects.toThrow("deployment-scoped");
  }
});

test("the published template is written only when it is an organization's, with the installed abstract in place of its own", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "jive-bootstrap-template-test-" });
      const destination = path.join(fixture, "destination");
      const write = writeBootstrapTemplate({ abstractDirectory: fixture, destination, organization });
      yield* fs.makeDirectory(path.join(fixture, "template"));
      yield* fs.writeFileString(path.join(fixture, "template", "README.md.ejs"), "# <%= organization %>");
      expect(String(yield* Effect.flip(write))).toContain("The published template has no package.json.");
      const manifest = path.join(fixture, "template", "package.json.ejs");
      yield* fs.writeFileString(manifest, JSON.stringify({ name: "<%= name %>", dependencies: { effect: "4.1.7" } }));
      expect(String(yield* Effect.flip(write))).toContain("The published template does not depend on its organization abstract.");
      expect(yield* fs.exists(destination)).toBe(false);
      yield* fs.writeFileString(
        manifest,
        JSON.stringify({ name: "<%= name %>", dependencies: { "jive-abstract-organization": "link:../..", effect: "4.1.7" }, private: true, jive: {} }),
      );
      yield* write;
      // Every field stays where the template has it.
      expect(yield* fs.readFileString(path.join(destination, "package.json"))).toBe(`{
  "name": "${organization}",
  "dependencies": {
    "jive-abstract-organization": "file:${fixture}",
    "effect": "4.1.7"
  },
  "private": true,
  "jive": {}
}`);
      expect(yield* fs.readFileString(path.join(destination, "README.md"))).toBe(`# ${organization}`);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});

test("worker bootstrap guards the target, preserves keys, and recognizes a completed push", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "jive-bootstrap-test-" });
      const template = path.join(fixture, "template");
      const state = path.join(fixture, "state.json");
      const cli = path.join(fixture, "convex");
      const adminKey = "fixture-admin-key";
      const backend = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            async fetch(request) {
              const query = Schema.decodeUnknownSync(Schema.Struct({ path: Schema.String }))(await request.json());
              if (
                !Option.contains(Option.fromNullOr(request.headers.get("Authorization")), `Convex ${adminKey}`) ||
                query.path !== "_system/frontend/components:list"
              ) {
                return new Response("", { status: 403 });
              }
              const { component } = decodeState(await Bun.file(state).text());
              return Response.json({ status: "success", value: component ? [{ path: component }] : [] });
            },
          }),
        ),
        (server) => Effect.promise(() => server.stop(true)),
      );
      yield* fs.makeDirectory(path.join(template, "src", "convex"), { recursive: true });
      yield* fs.writeFileString(
        path.join(template, "package.json.ejs"),
        JSON.stringify({
          name: "<%= name %>",
          dependencies: { "jive-abstract-organization": "link:../.." },
          jive: { organization: { name: "<%= organization %>" } },
        }),
      );
      yield* fs.writeFileString(path.join(template, "src", "convex", "organization.ts.ejs"), 'export const organization = "<%= organization %>"');
      // The installer stands in for Bun fetching dependencies. The Convex fixture records only mutations.
      yield* fs.writeFileString(
        path.join(fixture, "bun"),
        [
          "#!/bin/sh",
          'test -z "$CONVEX_DEPLOY_KEY$CONVEX_SELF_HOSTED_ADMIN_KEY" || exit 1',
          "mkdir -p node_modules/.bin",
          `ln -s '${cli}' node_modules/.bin/convex`,
        ].join("\n"),
        { mode: 0o700 },
      );
      yield* fs.writeFileString(
        cli,
        `#!/usr/bin/env node
const fs = require("node:fs")
const filename = ${JSON.stringify(state)}
const state = JSON.parse(fs.readFileSync(filename, "utf8"))
const [command, subcommand, name] = process.argv.slice(2)
const key = process.env.CONVEX_DEPLOY_KEY ?? process.env.CONVEX_SELF_HOSTED_ADMIN_KEY
if (!${JSON.stringify([key, adminKey])}.includes(key) || process.argv.includes(key)) process.exit(2)
if (command === "function-spec") console.log(JSON.stringify({ url: state.url, functions:
  state.app ? [{ identifier: state.app === "existing" ? "existing.js:query" : "jiveBootstrap.js:organization" }] : [] }))
else if (command === "data") { if (state.table) console.log(state.table) }
else if (command === "run" && subcommand === "jiveBootstrap:organization") console.log(JSON.stringify(state.app))
else if (command === "env" && subcommand === "list") console.log(state.variables.join("\\n"))
else if (command === "env" && subcommand === "set") {
  if (!fs.readFileSync(0, "utf8") || process.argv.length !== 5) process.exit(3)
  state.variables.push(name)
  fs.writeFileSync(filename, JSON.stringify(state))
}
else if (command === "deploy") {
  if (state.failPush) { console.error(key); process.exit(4) }
  state.app = JSON.parse(fs.readFileSync("package.json", "utf8")).jive.organization.name
  state.pushes++
  fs.writeFileSync(filename, JSON.stringify(state))
}
else process.exit(5)
`,
        { mode: 0o700 },
      );

      const initial: typeof State.Type = { url, app: "", table: "", component: "", variables: ["CONNECTION_KEY"], pushes: 0, failPush: false };
      const writeState = (next: typeof State.Type) => fs.writeFileString(state, encodeState(next));
      const readState = () => Effect.map(fs.readFileString(state), decodeState);
      const bootstrap = (name = organization, hosting: "managed" | "selfHosted" = "selfHosted") =>
        bootstrapOrganization({
          abstractDirectory: fixture,
          organization: name,
          target:
            hosting === "managed" ? { hosting, url, deployKey: Redacted.make(key) } : { hosting, url: backend.url.origin, adminKey: Redacted.make(adminKey) },
          base: { PATH: `${fixture}:${Option.getOrThrow(Option.fromUndefinedOr(process.env["PATH"]))}`, HOME: fixture },
        });
      yield* writeState({ ...initial, url: "https://other.convex.cloud" });
      expect(String(yield* Effect.flip(bootstrap(organization, "managed")))).toMatch(/different Convex deployment/);

      for (const occupied of [
        { ...initial, component: "existingComponent" },
        { ...initial, app: "existing" },
        { ...initial, table: "existingTable" },
        { ...initial, variables: ["ORGANIZATION_GITHUB_OWNER_LOGIN"] },
        { ...initial, variables: ["ORGANIZATION_DEPLOY_KEY"] },
      ]) {
        yield* writeState(occupied);
        const before = yield* readState();
        expect(String(yield* Effect.flip(bootstrap()))).toMatch(/different Convex deployment|already contains/);
        expect(yield* readState()).toEqual(before);
      }

      yield* writeState(initial);
      expect(
        String(
          yield* Effect.flip(
            bootstrapOrganization({
              abstractDirectory: fixture,
              organization,
              target: { hosting: "selfHosted", url: backend.url.origin, adminKey: Redacted.make(adminKey) },
              base: { PATH: `${fixture}:${Option.getOrThrow(Option.fromUndefinedOr(process.env["PATH"]))}`, HOME: fixture },
              maybeOrganizationDeployKey: Option.some(Redacted.make(key)),
              maybeSourceRepositoryId: Option.some("not-a-number"),
              maybeGithubOwnerId: Option.some("1001"),
            }),
          ),
        ),
      ).toContain("ORGANIZATION_SOURCE_REPOSITORY_ID");
      expect(
        String(
          yield* Effect.flip(
            bootstrapOrganization({
              abstractDirectory: fixture,
              organization,
              target: { hosting: "selfHosted", url: backend.url.origin, adminKey: Redacted.make(adminKey) },
              base: { PATH: `${fixture}:${Option.getOrThrow(Option.fromUndefinedOr(process.env["PATH"]))}`, HOME: fixture },
              maybeOrganizationDeployKey: Option.some(Redacted.make(key)),
              maybeSourceRepositoryId: Option.some("42"),
              maybeGithubOwnerId: Option.some("bad-owner"),
            }),
          ),
        ),
      ).toContain("ORGANIZATION_GITHUB_OWNER_ID");

      yield* writeState({ ...initial, failPush: true });
      const failed = yield* Effect.flip(bootstrap());
      expect(String(failed)).toContain("Could not push the default organization template to Convex.");
      expect(String(failed)).not.toContain(adminKey);
      const afterFailure = yield* readState();
      expect(afterFailure.variables).toEqual(["CONNECTION_KEY"]);
      expect(afterFailure.pushes).toBe(0);

      yield* writeState({ ...initial, variables: afterFailure.variables });
      expect(
        yield* bootstrapOrganization({
          abstractDirectory: fixture,
          organization,
          target: { hosting: "selfHosted", url: backend.url.origin, adminKey: Redacted.make(adminKey) },
          base: { PATH: `${fixture}:${Option.getOrThrow(Option.fromUndefinedOr(process.env["PATH"]))}`, HOME: fixture },
          maybeOrganizationDeployKey: Option.some(Redacted.make(key)),
          maybeSourceRepositoryId: Option.some("42"),
          maybeGithubOwnerId: Option.some("1001"),
        }),
      ).toBe("bootstrapped");
      expect(yield* bootstrap()).toBe("already-bootstrapped");
      expect(String(yield* Effect.flip(bootstrap("different-org")))).toMatch(/already contains/);
      expect(yield* readState()).toMatchObject({
        app: organization,
        variables: ["CONNECTION_KEY", "ORGANIZATION_DEPLOY_KEY", "ORGANIZATION_GITHUB_OWNER_ID", "ORGANIZATION_SOURCE_REPOSITORY_ID"],
        pushes: 1,
      });
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
}, 20_000);
