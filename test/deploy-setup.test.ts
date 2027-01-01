import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Cause, Effect, Exit, Layer, Logger, Option, pipe, Redacted, Result, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { ConvexCliDeployer, DEPLOY_SETUP_DEFAULTS, type DeploySetup } from "../src/deploy/convex-deployer";
import { decodeOrganizationManifest, resolveDeploySetupPlan } from "../src/deploy/manifest";
import {
  BoundResource,
  consistentResources,
  DeploySetupResource,
  type ManifestResources,
  resolveBindings,
  setupBindingsOf,
} from "../src/deploy/named-resources";
import { SIGNATURE_WARNINGS } from "../src/shared/repository-signatures";
import { ranNames } from "./cli-calls";

const ORGANIZATION = "jive-sh";

/** The setup plan and the bindings as the deploy sends them. */
const sentPlan = (resources: ManifestResources) => Schema.encodeSync(Schema.Array(DeploySetupResource))(resolveDeploySetupPlan(resources));
const sentBindings = (resources: ManifestResources) =>
  Result.map(resolveBindings(resources, [{ mount: "computeDigitalOcean", system: "digitalocean" }]), Schema.encodeSync(Schema.Array(BoundResource)));

const decodeManifest = (organization: Record<string, unknown>) =>
  decodeOrganizationManifest(JSON.stringify({ jive: { organization: { name: ORGANIZATION, ...organization } } }));

describe("generic organization manifest resource wiring and static validation", () => {
  test("decodes generic multi-provider named resources with explicit or default connectors, named or inline setup targets, and args", async () => {
    const manifest = await Effect.runPromise(
      decodeManifest({
        namedResources: [
          {
            name: "jive-repo",
            provider: "git-host",
            resourceType: "repository",
            id: "jive-sh/jive",
            connector: "github.default",
          },
          {
            name: "jive-pkg",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/jive",
            setup: {
              resources: {
                repository: "jive-repo",
              },
              args: {
                access: "public",
                workflowFile: "pipeline.yml",
                environment: "latest",
              },
            },
          },
          {
            name: "alerts",
            provider: "observability",
            resourceType: "monitor",
            id: "prod/api",
            connector: "maple.primary",
            setup: {
              resources: {
                source: {
                  provider: "git-host",
                  resourceType: "repository",
                  id: "jive-sh/api",
                  connector: "github.default",
                },
              },
            },
          },
        ],
      }),
    );

    const entries = manifest.jive.organization.namedResources;
    expect(entries).toHaveLength(3);

    const plan = sentPlan(manifest.jive.organization);
    expect(plan).toEqual([
      {
        name: "jive-pkg",
        provider: "package-registry",
        resourceType: "package",
        id: "@jive-sh/jive",
        dependsOn: [],
        setup: {
          resources: {
            repository: {
              provider: "git-host",
              resourceType: "repository",
              id: "jive-sh/jive",
              connector: "github.default",
            },
          },
          args: {
            access: "public",
            workflowFile: "pipeline.yml",
            environment: "latest",
          },
        },
      },
      {
        name: "alerts",
        provider: "observability",
        resourceType: "monitor",
        id: "prod/api",
        connector: "maple.primary",
        dependsOn: [],
        setup: {
          resources: {
            source: {
              provider: "git-host",
              resourceType: "repository",
              id: "jive-sh/api",
              connector: "github.default",
            },
          },
          args: {},
        },
      },
    ]);
  });

  test("binds a workflow's resource by a compute resource's name, as the compute-only form did, alongside generic resources", async () => {
    const computeWorkers = {
      name: "computeCheckWorkers",
      provider: "compute",
      resourceType: "worker",
      id: "jive-compute-test",
      connector: "digitalocean.jd77bzafvry012w90k8majqqed8ke9j3",
    };
    const genericRepo = {
      name: "docs-repo",
      provider: "git-host",
      resourceType: "repository",
      id: "jive-sh/docs",
    };
    const manifest = await Effect.runPromise(
      decodeManifest({
        namedResources: [computeWorkers, genericRepo],
        resources: [{ workflow: "computeCheck", resource: "machines", name: "computeCheckWorkers" }],
      }),
    );

    // What the compute-only form { provider, name, type, connection, instance } sent before 0.98.0.
    expect(sentBindings(manifest.jive.organization)).toEqual(
      Result.succeed([
        {
          workflow: "computeCheck",
          resource: "machines",
          provider: "compute",
          type: "worker",
          connection: "computeDigitalOcean:jd77bzafvry012w90k8majqqed8ke9j3",
          instance: "jive-compute-test",
        },
      ]),
    );
    expect(resolveDeploySetupPlan(manifest.jive.organization)).toEqual([]);
  });

  test("topologically orders dependent setup resources before dependents and handles diamond DAGs", async () => {
    const manifest = await Effect.runPromise(
      decodeManifest({
        namedResources: [
          {
            name: "top",
            provider: "static-site-host",
            resourceType: "site",
            id: "jive.sh",
            setup: { resources: { left: "left", right: "right" } },
          },
          {
            name: "left",
            provider: "object-store",
            resourceType: "bucket",
            id: "assets-left",
            setup: { resources: { base: "base" } },
          },
          {
            name: "right",
            provider: "object-store",
            resourceType: "bucket",
            id: "assets-right",
            setup: { resources: { base: "base" } },
          },
          {
            name: "base",
            provider: "git-host",
            resourceType: "repository",
            id: "jive-sh/site",
            setup: {},
          },
        ],
      }),
    );

    const plan = resolveDeploySetupPlan(manifest.jive.organization);
    expect(plan.map((item) => item.name)).toEqual(["base", "left", "right", "top"]);
    expect(plan.map((item) => ({ name: item.name, dependsOn: item.dependsOn }))).toEqual([
      { name: "base", dependsOn: [] },
      { name: "left", dependsOn: ["base"] },
      { name: "right", dependsOn: ["base"] },
      { name: "top", dependsOn: ["left", "right"] },
    ]);
  });

  test("refuses duplicate resource keys, invalid connector syntax, unknown references, cycles, reserved args, and excess fields", async () => {
    const validRepo = {
      name: "repo",
      provider: "git-host",
      resourceType: "repository",
      id: "jive-sh/jive",
    };

    const invalidCases: ReadonlyArray<{ readonly label: string; readonly namedResources: ReadonlyArray<unknown> }> = [
      {
        label: "duplicate generic resource key",
        namedResources: [validRepo, { ...validRepo, id: "jive-sh/other" }],
      },
      {
        label: "duplicate key colliding with legacy compute resource",
        namedResources: [
          {
            provider: "compute",
            name: "shared",
            type: "worker",
            connection: "computeDigitalOcean:owned",
            instance: "jive-compute-test",
          },
          { ...validRepo, name: "shared" },
        ],
      },
      {
        label: "one compute instance under two names",
        namedResources: [
          { provider: "compute", name: "one", type: "worker", connection: "computeDigitalOcean:owned", instance: "jive-compute-test" },
          { provider: "compute", name: "two", type: "worker", connection: "computeDigitalOcean:owned", instance: "jive-compute-test" },
        ],
      },
      { label: "resource id with a space around it", namedResources: [{ ...validRepo, id: "jive-sh/jive " }] },
      { label: "resource id with a control character", namedResources: [{ ...validRepo, id: "jive-sh/\u0000jive" }] },
      {
        label: "linked resource with a part named like an object's own property",
        namedResources: [
          {
            name: "pkg",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/jive",
            setup: { resources: { repository: { provider: "git-host", resourceType: "repository", id: "jive-sh/jive", parts: { constructor: "x" } } } },
          },
        ],
      },
      {
        label: "linked resource in place of the caller the server names",
        namedResources: [
          validRepo,
          { name: "pkg", provider: "package-registry", resourceType: "package", id: "@jive-sh/jive", setup: { resources: { caller: "repo" } } },
        ],
      },
      {
        label: "connector missing dot",
        namedResources: [{ ...validRepo, connector: "github" }],
      },
      {
        label: "connector using legacy colon syntax",
        namedResources: [{ ...validRepo, connector: "github:default" }],
      },
      {
        label: "connector with uppercase slug",
        namedResources: [{ ...validRepo, connector: "GitHub.default" }],
      },
      {
        label: "connector with multiple dots",
        namedResources: [{ ...validRepo, connector: "github.team.default" }],
      },
      {
        label: "unknown named resource reference in setup.resources",
        namedResources: [
          {
            name: "pkg",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/jive",
            setup: { resources: { repository: "missing-repo" } },
          },
        ],
      },
      {
        label: "self-referencing dependency cycle",
        namedResources: [
          {
            name: "a",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/a",
            setup: { resources: { dep: "a" } },
          },
        ],
      },
      {
        label: "2-node dependency cycle",
        namedResources: [
          {
            name: "a",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/a",
            setup: { resources: { dep: "b" } },
          },
          {
            name: "b",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/b",
            setup: { resources: { dep: "a" } },
          },
        ],
      },
      {
        label: "3-node dependency cycle",
        namedResources: [
          { name: "a", provider: "custom", resourceType: "item", id: "1", setup: { resources: { next: "b" } } },
          { name: "b", provider: "custom", resourceType: "item", id: "2", setup: { resources: { next: "c" } } },
          { name: "c", provider: "custom", resourceType: "item", id: "3", setup: { resources: { next: "a" } } },
        ],
      },
      {
        label: "reserved argument key in setup.args",
        namedResources: [
          {
            name: "a",
            provider: "custom",
            resourceType: "item",
            id: "1",
            setup: { args: { connection: "hijack" } },
          },
        ],
      },
      {
        label: "colliding key across setup.resources and setup.args",
        namedResources: [
          validRepo,
          {
            name: "pkg",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/jive",
            setup: {
              resources: { repository: "repo" },
              args: { repository: "override" },
            },
          },
        ],
      },
      {
        label: "misspelled excess field on generic resource",
        namedResources: [{ ...validRepo, extraField: true }],
      },
      {
        label: "misspelled excess field inside setup",
        namedResources: [{ ...validRepo, setup: { unknownKey: {} } }],
      },
    ];

    for (const { label, namedResources } of invalidCases) {
      const exit = await Effect.runPromiseExit(decodeManifest({ namedResources }));
      expect(Exit.isFailure(exit), `expected failure for: ${label}`).toBe(true);
    }
  });
});

describe("a shared volume the manifest declares", () => {
  const connector = "digitalocean.jd77bzafvry012w90k8majqqed8ke9j3";
  const volume = { name: "mirrors", provider: "compute", resourceType: "filesystem", id: "builders/mirrors", connector };
  const made = { ...volume, setup: { args: { sizeGib: 100, region: "nyc3" } } };
  const bindsIt = { workflow: "build", resource: "data", name: "mirrors" };

  test("is set up on deploy, with the size and region it declares, and its bindings are pinned to what the setup makes", async () => {
    const manifest = await Effect.runPromise(decodeManifest({ namedResources: [made], resources: [bindsIt] }));
    expect(sentPlan(manifest.jive.organization)).toEqual([{ ...volume, dependsOn: [], setup: { resources: {}, args: { sizeGib: 100, region: "nyc3" } } }]);
    expect(setupBindingsOf(manifest.jive.organization)).toEqual([bindsIt]);
  });

  test("makes nothing and pins nothing where it declares no setup, and binds as before", async () => {
    const manifest = await Effect.runPromise(decodeManifest({ namedResources: [volume], resources: [bindsIt] }));
    expect(resolveDeploySetupPlan(manifest.jive.organization)).toEqual([]);
    expect(setupBindingsOf(manifest.jive.organization)).toEqual([]);
    expect(sentBindings(manifest.jive.organization)).toEqual(
      Result.succeed([
        {
          workflow: "build",
          resource: "data",
          provider: "compute",
          type: "filesystem",
          connection: "computeDigitalOcean:jd77bzafvry012w90k8majqqed8ke9j3",
          instance: "builders/mirrors",
        },
      ]),
    );
  });

  test("can't be both bound by the immutable id of an existing volume and asked to be set up", async () => {
    const shareId = "40000000-0000-4000-8000-000000001000";
    const pinned = { ...bindsIt, immutableId: shareId };
    expect(Exit.isFailure(await Effect.runPromiseExit(decodeManifest({ namedResources: [made], resources: [pinned] })))).toBe(true);
    const { namedResources, resources } = (await Effect.runPromise(decodeManifest({ namedResources: [made], resources: [bindsIt] }))).jive.organization;
    expect(consistentResources({ namedResources, resources: resources.map((binding) => ({ ...binding, immutableId: Option.some(shareId) })) })).toBe(
      `Workflow binding build.data pins named resource "mirrors" to the existing immutable id ${shareId}, and "mirrors" declares setup, which may create it: drop the immutableId to bind what the deploy sets up, or drop setup to bind the existing resource.`,
    );
    // Pinned to an existing volume that it doesn't ask to set up, it binds as before.
    const existing = await Effect.runPromise(decodeManifest({ namedResources: [volume], resources: [pinned] }));
    expect(setupBindingsOf(existing.jive.organization)).toEqual([]);
  });
});

describe("ConvexCliDeployer deploy-time setup integration", () => {
  const exportsOf = (kind: "internal" | "public", ...identifiers: ReadonlyArray<string>) =>
    JSON.stringify({ functions: identifiers.map((identifier) => ({ identifier, functionType: "Action", visibility: { kind } })) });
  const DEPLOY = {
    setup: { ...DEPLOY_SETUP_DEFAULTS, organization: ORGANIZATION, githubOwner: { id: "1001", login: "jive-sh" } } satisfies DeploySetup,
    functionSpec: exportsOf("internal", "keys.js:initialize", "connectors.js:configurePasskeySigners", "connectors.js:runDeploySetup"),
    setupReply: JSON.stringify({ status: "ready", results: [] }),
    reconciliationReply: JSON.stringify({ applied: 0, alreadyEnabled: 0, skipped: 0, warnings: [] }),
    observabilityReply: "true",
  };
  const runDeployer = async (input: typeof DEPLOY) => {
    const calls: Array<{ readonly args: ReadonlyArray<string> }> = [];
    const warnings: Array<string> = [];
    const info: Array<string> = [];
    const testLogger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(String(message));
      if (logLevel === "Info") info.push(String(message));
    });

    const exit = await Effect.runPromiseExit(
      pipe(
        Effect.gen(function* () {
          const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (command._tag !== "StandardCommand") throw new Error("expected StandardCommand");
              const args = command.args.map(String);
              const [first = "", second = ""] = args;
              calls.push({ args });
              let answer = "";
              if (first === "env" && second === "list") {
                answer = "CONNECTION_KEY\n";
              }
              if (second === "connectors:serverEnvironment") answer = "[]";
              if (first === "function-spec") {
                answer = input.functionSpec;
              }
              if (second === "connectors:runDeploySetup") {
                answer = input.setupReply;
              }
              if (second === "connectors:reconcileDeclaredResources") answer = input.reconciliationReply;
              if (second === "connectors:reconcileObservability") answer = input.observabilityReply;
              return yield* realSpawner.spawn(ChildProcess.make(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(answer)})`]));
            }),
          );
          const deployer = new ConvexCliDeployer({
            spawner,
            convex: "convex",
            cwd: process.cwd(),
            base: { PATH: "", HOME: "" },
          });
          yield* Effect.gen(() =>
            deployer.deploy({ hosting: "managed", url: "https://configured.convex.cloud", deployKey: Redacted.make("test-only") }, input.setup),
          );
        }),
        Effect.provide(Layer.mergeAll(BunServices.layer, Logger.layer([testLogger]))),
      ),
    );
    return { calls, exit, warnings, info };
  };

  /** One resource's setup, as the deploy sends it. */
  const sent = [
    {
      name: "jive-pkg",
      provider: "package-registry",
      resourceType: "package",
      id: "@jive-sh/jive",
      dependsOn: [],
      setup: {
        resources: {
          repository: {
            provider: "git-host",
            resourceType: "repository",
            id: "jive-sh/jive",
            connector: "github.default",
          },
        },
        args: {
          access: "public",
          workflowFile: "pipeline.yml",
          environment: "latest",
        },
      },
    },
  ];
  const WITH_SETUP = { ...DEPLOY, setup: { ...DEPLOY.setup, setupResources: Schema.decodeSync(Schema.Array(DeploySetupResource))(sent) } };

  const reconcile = "connectors.js:reconcileDeclaredResources";
  const observability = "connectors.js:reconcileObservability";
  test("only invokes the internal observability action for declared resources, with no arguments, before registration", async () => {
    const functionSpec = exportsOf("internal", observability);
    const absent = await runDeployer({ ...DEPLOY, functionSpec });
    expect(ranNames(absent.calls)).not.toContain("connectors:reconcileObservability");
    const setup = { ...DEPLOY.setup, hasObservability: true };
    const configured = await runDeployer({ ...DEPLOY, setup, functionSpec });
    expect(Exit.isSuccess(configured.exit)).toBe(true);
    expect(ranNames(configured.calls)).toEqual(["connectors:serverEnvironment", "connectors:reconcileObservability", "workflows:register"]);
    expect(configured.calls).toContainEqual({ args: ["run", "connectors:reconcileObservability", "{}"] });
    const invalid = await runDeployer({ ...DEPLOY, setup, functionSpec, observabilityReply: "null" });
    expect(Exit.isFailure(invalid.exit)).toBe(true);
    expect(ranNames(invalid.calls)).not.toContain("workflows:register");
    const exposed = await runDeployer({ ...DEPLOY, setup, functionSpec: exportsOf("public", observability) });
    expect(Exit.isFailure(exposed.exit)).toBe(true);
    expect(ranNames(exposed.calls)).not.toContain("connectors:reconcileObservability");
  });

  test("reconciles through the root internal action after setup, logs the counts and continues after warnings", async () => {
    const { calls, exit, warnings, info } = await runDeployer({
      ...WITH_SETUP,
      functionSpec: exportsOf("internal", "connectors.js:runDeploySetup", reconcile),
      reconciliationReply: JSON.stringify({
        applied: 2,
        alreadyEnabled: 3,
        skipped: 1,
        warnings: [{ repository: "org/private", reason: SIGNATURE_WARNINGS.refused, detail: "secret-token" }],
      }),
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(ranNames(calls)).toEqual([
      "connectors:serverEnvironment",
      "connectors:runDeploySetup",
      "connectors:reconcileDeclaredResources",
      "workflows:register",
    ]);
    expect(calls).toContainEqual({ args: ["run", "connectors:reconcileDeclaredResources", "{}"] });
    expect(warnings).toEqual([`org/private: ${SIGNATURE_WARNINGS.refused}`]);
    expect(info).toContain("Signed commit requirements applied to 2, already enabled on 3, skipped 1.");
    expect(JSON.stringify(info)).not.toContain("secret-token");
  });

  test("withholds unexpected warning text and continues registration without manifest setup", async () => {
    const { calls, exit, warnings } = await runDeployer({
      ...DEPLOY,
      functionSpec: exportsOf("internal", reconcile),
      reconciliationReply: JSON.stringify({ applied: 0, alreadyEnabled: 0, skipped: 1, warnings: [{ repository: "org/repo", reason: "secret-token" }] }),
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(ranNames(calls)).toEqual(["connectors:serverEnvironment", "connectors:reconcileDeclaredResources", "workflows:register"]);
    expect(warnings).toEqual(["Could not confirm signed commit requirements. Check the organization deployment and redeploy."]);
  });

  test("does not invoke a public reconciliation action", async () => {
    const { calls, exit } = await runDeployer({ ...DEPLOY, functionSpec: exportsOf("public", reconcile) });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(ranNames(calls)).toEqual(["connectors:serverEnvironment", "workflows:register"]);
  });

  test("no-op when no setupResources are declared, and asks for no computeLauncher without a compute binding", async () => {
    const { calls, exit } = await runDeployer({ ...DEPLOY, functionSpec: exportsOf("internal") });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(ranNames(calls).includes("connectors:runDeploySetup")).toBe(false);
    expect(ranNames(calls)).toEqual(["connectors:serverEnvironment", "workflows:register"]);
  });

  test("invokes connectors:runDeploySetup after keys:initialize and configurePasskeySigners and before workflows:register", async () => {
    const { calls, exit } = await runDeployer({
      ...WITH_SETUP,
      setupReply: JSON.stringify({
        status: "ready",
        results: [
          {
            name: "jive-pkg",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/jive",
            status: "ready",
          },
        ],
      }),
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    const runOrder = ranNames(calls);
    expect(runOrder).toEqual([
      "connectors:serverEnvironment",
      "keys:initialize",
      "connectors:configurePasskeySigners",
      "connectors:runDeploySetup",
      "workflows:register",
    ]);
    expect(
      calls
        .filter(({ args }) => args.slice(1, 2).includes("connectors:runDeploySetup"))
        .flatMap(({ args }) => args.slice(2))
        .join(),
    ).toBe(JSON.stringify({ resources: sent }));
  });

  test("logs clear warnings and completes deploy on attention statuses (inProgress, personNeeded, passkeyApproval)", async () => {
    const { exit, warnings } = await runDeployer({
      ...WITH_SETUP,
      setupReply: JSON.stringify({
        status: "attention",
        results: [
          {
            name: "jive-pkg",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/jive",
            status: "passkeyApproval",
            reason: "Register org passkey on npm",
            url: "https://www.npmjs.com/settings/tfa",
            rpId: "www.npmjs.com",
          },
        ],
      }),
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(warnings.some((w) => w.includes("jive-pkg") && w.includes("www.npmjs.com"))).toBe(true);
  });

  test("fails closed with clear per-resource diagnostics when connectors:runDeploySetup returns refused", async () => {
    const { calls, exit } = await runDeployer({
      ...WITH_SETUP,
      setupReply: JSON.stringify({
        status: "refused",
        results: [
          {
            name: "jive-pkg",
            provider: "package-registry",
            resourceType: "package",
            id: "@jive-sh/jive",
            status: "refused",
            reason: "No active connection provides package-registry.package for this organization.",
          },
        ],
      }),
    });
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const msg = String(Cause.squash(exit.cause));
      expect(msg).toContain("Deploy resource setup refused");
      expect(msg).toContain("jive-pkg");
      expect(msg).toContain("No active connection provides package-registry.package");
    }
    expect(ranNames(calls).includes("workflows:register")).toBe(false);
  });

  test("fails closed when connectors:runDeploySetup is not exported as an internal Action", async () => {
    const missing = await runDeployer({
      ...WITH_SETUP,
      functionSpec: exportsOf("internal"),
    });
    expect(Exit.isFailure(missing.exit)).toBe(true);
    if (Exit.isFailure(missing.exit)) {
      expect(String(Cause.squash(missing.exit.cause))).toContain("Export connectors:runDeploySetup as an internal Action");
    }

    const publicExport = await runDeployer({
      ...WITH_SETUP,
      functionSpec: exportsOf("public", "connectors.js:runDeploySetup"),
    });
    expect(Exit.isFailure(publicExport.exit)).toBe(true);
  });
});
