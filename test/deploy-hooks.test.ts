import { describe, expect, mock, setDefaultTimeout, spyOn, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Cause, Effect, Exit, Layer, Option, pipe, Redacted, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  ConvexCliDeployer,
  ConvexDeployer,
  DEPLOY_SETUP_DEFAULTS,
  type DeploySetup,
  type DeploymentTarget,
  type IConvexDeployer,
  runAsAdmin,
} from "../src/deploy/convex-deployer";
import { DeploymentProvisioner, type IDeploymentProvisioner, ProvisionFailed } from "../src/deploy/deployment-provisioner";
import { GitHubActionsIdTokens, type IGitHubActionsIdTokens } from "../src/deploy/github-actions-id-token";
import { deploy, deployPlan, DEPLOY_OPTIONS_DEFAULTS, resolveExplicitDeployCredentials } from "../src/deploy/hooks";
import { decodeOrganizationManifest } from "../src/deploy/manifest";
import {
  type IOrgServerDeployer,
  OrgServerDeployerService,
  OrgServerDeployFailed,
  type OrgServerDeployRequest,
  type OrgServerDeployResult,
  OrgServerDeployUnavailable,
} from "../src/deploy/org-server-deployer";
import { type IOrganizationDirectory, NoConvexServer, OrganizationDirectory } from "../src/deploy/organization-directory";
import { GateRefused, type IOrganizationServer, OrganizationServer } from "../src/deploy/organization-server";
import { callsOf, ranNames } from "./cli-calls";
import { BOUND, CODE_WITHOUT_ID, RESOURCES, SERVER as WORKFLOW_SERVER, start as startWorkflowServer, type Server } from "./workflow-server";

// One deploy here starts a process for each call of the Convex CLI, and a busy machine starts them slowly.
setDefaultTimeout(60_000);

/**
 * A fake `@jive-sh/server` holding two organizations, one on a managed server and one on a self-hosted one, a fake
 * organization server whose CI gate answers as told, and a fake Convex CLI that records what it was asked to do.
 * None touches a real system.
 */
const ANSWERING = { maybeRecordedUrl: Option.none<string>(), gateRefuses: false };
const fakeJive = (options: typeof ANSWERING) => {
  const servers = new Map<string, DeploymentTarget>([
    ["acme", { hosting: "managed", url: "https://happy-otter-123.convex.cloud", deployKey: Redacted.make("prod:happy-otter-123|fake-key") }],
    ["globex", { hosting: "selfHosted", url: "https://convex.globex.example", adminKey: Redacted.make("globex|fake-admin-key") }],
  ]);
  const provisioned: Array<string> = [];
  const deployed: Array<{ readonly target: DeploymentTarget; readonly setup: DeploySetup }> = [];
  const audiences: Array<string> = [];
  const gateCalls: Array<string> = [];
  const provisioner: IDeploymentProvisioner = {
    *provision(organization: string) {
      provisioned.push(organization);
      const maybeServer = Option.fromUndefinedOr(servers.get(organization));
      if (Option.isNone(maybeServer)) return yield* Effect.fail(new ProvisionFailed({ organization, cause: "no Convex server yet" }));
      return maybeServer.value;
    },
  };
  const directory: IOrganizationDirectory = {
    *convexServerUrl(organization: string) {
      const maybeServer = Option.fromUndefinedOr(servers.get(organization));
      if (Option.isNone(maybeServer)) return yield* Effect.fail(new NoConvexServer({ organization, cause: "none is recorded" }));
      return Option.getOrElse(options.maybeRecordedUrl, () => maybeServer.value.url);
    },
  };
  const deployer: IConvexDeployer = {
    *deploy(target: DeploymentTarget, setup: DeploySetup) {
      deployed.push({ target, setup });
    },
  };
  const idTokens: IGitHubActionsIdTokens = {
    *idToken(audience: string) {
      audiences.push(audience);
      return Redacted.make(`token-for-${audience}`);
    },
  };
  const organizationServer: IOrganizationServer = {
    *jobHolder(input) {
      gateCalls.push(`${input.url} ${Redacted.value(input.idToken)}`);
      if (options.gateRefuses) return yield* Effect.fail(new GateRefused({ url: input.url, cause: "not a repository of this organization's GitHub owner" }));
      return "repository:42";
    },
  };
  const layer = Layer.mergeAll(
    Layer.succeed(DeploymentProvisioner, provisioner),
    Layer.succeed(ConvexDeployer, deployer),
    Layer.succeed(OrganizationDirectory, directory),
    Layer.succeed(GitHubActionsIdTokens, idTokens),
    Layer.succeed(OrganizationServer, organizationServer),
  );
  return { provisioned, deployed, audiences, gateCalls, layer };
};

const keyOf = (target: DeploymentTarget) => (target.hosting === "managed" ? Redacted.value(target.deployKey) : Redacted.value(target.adminKey));
/** A binding the manifest makes directly, and the JSON a deploy sends for it. */
const bound = (resource: string, instance: string) => ({
  workflow: "review",
  resource,
  immutableId: Option.none<string>(),
  provider: Option.none<string>(),
  type: Option.none<string>(),
  connection: "gitHostGithub:second",
  instance,
});
const sourceBinding = bound("source", "acme/repo");
const SOURCE_BINDING_JSON = `{"workflow":"review","bindings":[{"resource":"source","connection":"gitHostGithub:second","instance":"acme/repo"}]}`;
const acme: DeploySetup = { ...DEPLOY_SETUP_DEFAULTS, organization: "acme", githubOwner: { id: "1001", login: "acme-gh" } };
const globex: DeploySetup = { ...DEPLOY_SETUP_DEFAULTS, organization: "globex", githubOwner: { id: "1002", login: "globex-gh" } };

describe("organization deploy (against a fake Jive server)", () => {
  test("the plan deploys to the organization's server address, provisioning nothing", async () => {
    const jive = fakeJive(ANSWERING);
    expect(
      await Effect.runPromise(
        pipe(
          Effect.gen(() => deployPlan("acme")),
          Effect.provide(jive.layer),
        ),
      ),
    ).toEqual({ deploy: true, url: "https://happy-otter-123.convex.cloud" });
    expect(jive.provisioned).toEqual([]);
  });

  test("the deploy pushes to a managed server with the deploy key Jive handed over, the job's GitHub owner and the manifest's bindings", async () => {
    const jive = fakeJive(ANSWERING);
    const deployed = await Effect.runPromise(
      pipe(
        Effect.gen(() => deploy({ ...acme, bindings: [sourceBinding] })),
        Effect.provide(jive.layer),
      ),
    );
    expect(jive.deployed.map(({ target, setup }) => ({ hosting: target.hosting, url: target.url, key: keyOf(target), setup }))).toEqual([
      { hosting: "managed", url: "https://happy-otter-123.convex.cloud", key: "prod:happy-otter-123|fake-key", setup: { ...acme, bindings: [sourceBinding] } },
    ]);
    expect(deployed.jobHolder).toBe("repository:42");
  });

  test("the deploy pushes to a self-hosted server with the admin key Jive handed over", async () => {
    const jive = fakeJive(ANSWERING);
    await Effect.runPromise(
      pipe(
        Effect.gen(() => deploy(globex)),
        Effect.provide(jive.layer),
      ),
    );
    expect(jive.deployed.map(({ target, setup }) => ({ hosting: target.hosting, url: target.url, key: keyOf(target), setup }))).toEqual([
      { hosting: "selfHosted", url: "https://convex.globex.example", key: "globex|fake-admin-key", setup: globex },
    ]);
  });

  test("after the push, the deploy calls its server through the CI gate with its own ID token for the organization's audience", async () => {
    const jive = fakeJive(ANSWERING);
    await Effect.runPromise(
      pipe(
        Effect.gen(() => deploy(acme)),
        Effect.provide(jive.layer),
      ),
    );
    expect(jive.audiences).toEqual(["jive-organization:acme"]);
    expect(jive.gateCalls).toEqual(["https://happy-otter-123.convex.cloud token-for-jive-organization:acme"]);
  });

  test("a gate that refuses the organization's own deploy job fails the deploy", async () => {
    const jive = fakeJive({ ...ANSWERING, gateRefuses: true });
    const exit = await Effect.runPromiseExit(
      pipe(
        Effect.gen(() => deploy(acme)),
        Effect.provide(jive.layer),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(String(Exit.isFailure(exit) ? exit.cause : "")).toContain("not a repository of this organization's GitHub owner");
  });

  test("a recorded server other than the one provisioned stops the deployment before anything is pushed", async () => {
    const jive = fakeJive({ ...ANSWERING, maybeRecordedUrl: Option.some("https://different.convex.cloud") });
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(
          pipe(
            Effect.gen(() => deploy(acme)),
            Effect.provide(jive.layer),
          ),
        ),
      ),
    ).toBe(true);
    expect(jive.deployed).toEqual([]);
  });

  test("an organization with no server fails the plan and the deploy, pushing nothing", async () => {
    const jive = fakeJive(ANSWERING);
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(
          pipe(
            Effect.gen(() => deployPlan("initech")),
            Effect.provide(jive.layer),
          ),
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(
          pipe(
            Effect.gen(() => deploy({ ...acme, organization: "initech" })),
            Effect.provide(jive.layer),
          ),
        ),
      ),
    ).toBe(true);
    expect(jive.deployed).toEqual([]);
  });
});

describe("keyless org-server deploy cutover (Phase 3)", () => {
  const sampleOrgResult = (url: string): OrgServerDeployResult => ({
    url,
    httpOrigin: url.replace(/\.convex\.cloud$/, ".convex.site"),
    push: { status: "pushed", dryRun: false, changedComponents: 1, addedModules: 2, removedModules: 0 },
    maybeFinalize: Option.some({
      status: "finalized",
      warnings: [],
      readback: { connectors: 1, workflows: 1, computeLauncher: false },
    }),
  });

  test("deploys keylessly via OrgServerDeployerService without ever calling DeploymentProvisioner or ConvexDeployer", async () => {
    const jive = fakeJive(ANSWERING);
    const keylessRequests: Array<OrgServerDeployRequest> = [];
    const orgDeployer: IOrgServerDeployer = {
      *deploy(request) {
        keylessRequests.push(request);
        return sampleOrgResult(request.url);
      },
    };
    const layer = Layer.merge(jive.layer, Layer.succeed(OrgServerDeployerService, orgDeployer));
    const deployed = await Effect.runPromise(
      pipe(
        Effect.gen(() => deploy({ ...acme, bindings: [sourceBinding] })),
        Effect.provide(layer),
      ),
    );
    expect(deployed.target.mode).toBe("keyless");
    expect(deployed.target.url).toBe("https://happy-otter-123.convex.cloud");
    expect(deployed.jobHolder).toBe("repository:42");
    expect(keylessRequests).toHaveLength(1);
    expect(jive.provisioned).toEqual([]);
    expect(jive.deployed).toEqual([]);
    expect(jive.gateCalls).toEqual(["https://happy-otter-123.convex.cloud token-for-jive-organization:acme"]);
  });

  test("never falls back to DeploymentProvisioner on OIDC refusal or OrgServerDeployFailed", async () => {
    for (const cause of [
      "POST /ci/deploy/upload-url refused (HTTP 403): wrong repository",
      "POST /ci/deploy/push failed with HTTP 500: Server Error",
      "POST /ci/deploy/push failed with HTTP 500: ORGANIZATION_DEPLOY_KEY is not configured on this server.",
    ]) {
      const jive = fakeJive(ANSWERING);
      const orgDeployer: IOrgServerDeployer = {
        *deploy(request) {
          return yield* Effect.fail(new OrgServerDeployFailed({ url: request.url, cause }));
        },
      };
      const layer = Layer.merge(jive.layer, Layer.succeed(OrgServerDeployerService, orgDeployer));
      const exit = await Effect.runPromiseExit(
        pipe(
          Effect.gen(() => deploy(acme)),
          Effect.provide(layer),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(Exit.isFailure(exit) ? Cause.squash(exit.cause) : "")).toContain(cause);
      expect(jive.provisioned).toEqual([]);
      expect(jive.deployed).toEqual([]);
    }
  });

  test("falls back to deprecated legacy provisioner only on OrgServerDeployUnavailable when fallback is allowed", async () => {
    for (const reason of ["endpoint-not-found", "deploy-key-not-configured"] as const) {
      const jive = fakeJive(ANSWERING);
      const orgDeployer: IOrgServerDeployer = {
        *deploy(request) {
          return yield* Effect.fail(new OrgServerDeployUnavailable({ url: request.url, reason, detail: `unavailable: ${reason}` }));
        },
      };
      const layer = Layer.merge(jive.layer, Layer.succeed(OrgServerDeployerService, orgDeployer));
      const deployed = await Effect.runPromise(
        pipe(
          Effect.gen(() => deploy(acme, DEPLOY_OPTIONS_DEFAULTS)),
          Effect.provide(layer),
        ),
      );
      expect(deployed.target).toEqual({ mode: "legacy", url: "https://happy-otter-123.convex.cloud", hosting: "managed" });
      expect(deployed.jobHolder).toBe("repository:42");
      expect(jive.provisioned).toEqual(["acme"]);
      expect(jive.deployed).toHaveLength(1);
    }
  });

  test("refuses legacy fallback on OrgServerDeployUnavailable when allowLegacyFallback is false", async () => {
    const jive = fakeJive(ANSWERING);
    const orgDeployer: IOrgServerDeployer = {
      *deploy(request) {
        return yield* Effect.fail(new OrgServerDeployUnavailable({ url: request.url, reason: "endpoint-not-found", detail: "HTTP 404" }));
      },
    };
    const layer = Layer.merge(jive.layer, Layer.succeed(OrgServerDeployerService, orgDeployer));
    const exit = await Effect.runPromiseExit(
      pipe(
        Effect.gen(() => deploy(acme, { allowLegacyFallback: false, maybeExplicitCredentials: Option.none() })),
        Effect.provide(layer),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(String(Exit.isFailure(exit) ? Cause.squash(exit.cause) : "")).toContain("endpoint-not-found");
    expect(jive.provisioned).toEqual([]);
    expect(jive.deployed).toEqual([]);
  });

  test("explicit break-glass credentials deploy via ConvexDeployer directly without calling DeploymentProvisioner or OrgServerDeployer", async () => {
    const jive = fakeJive(ANSWERING);
    let orgServerCalls = 0;
    const orgDeployer: IOrgServerDeployer = {
      *deploy(request) {
        orgServerCalls += 1;
        return sampleOrgResult(request.url);
      },
    };
    const layer = Layer.merge(jive.layer, Layer.succeed(OrgServerDeployerService, orgDeployer));
    const deployed = await Effect.runPromise(
      pipe(
        Effect.gen(() =>
          deploy(acme, {
            allowLegacyFallback: true,
            maybeExplicitCredentials: Option.some({ hosting: "managed", deployKey: Redacted.make("prod:happy-otter-123|explicit-key") }),
          }),
        ),
        Effect.provide(layer),
      ),
    );
    expect(deployed.target).toEqual({ mode: "legacy", url: "https://happy-otter-123.convex.cloud", hosting: "managed" });
    expect(orgServerCalls).toBe(0);
    expect(jive.provisioned).toEqual([]);
    expect(jive.deployed.map(({ target }) => ({ hosting: target.hosting, url: target.url, key: keyOf(target) }))).toEqual([
      { hosting: "managed", url: "https://happy-otter-123.convex.cloud", key: "prod:happy-otter-123|explicit-key" },
    ]);
  });

  test("resolveExplicitDeployCredentials accepts keyless default, single break-glass key, and fails closed on conflict or keylessOnly", () => {
    const empty = resolveExplicitDeployCredentials({ maybeDeployKey: Option.none(), maybeAdminKey: Option.none(), keylessOnly: false });
    expect(empty._tag === "Success" && Option.isNone(empty.success)).toBe(true);

    const managed = resolveExplicitDeployCredentials({
      maybeDeployKey: Option.some("  prod:acme|key  "),
      maybeAdminKey: Option.none(),
      keylessOnly: false,
    });
    expect(managed._tag === "Success" && Option.isSome(managed.success) && managed.success.value.hosting === "managed").toBe(true);

    const selfHosted = resolveExplicitDeployCredentials({
      maybeDeployKey: Option.none(),
      maybeAdminKey: Option.some("admin-key"),
      keylessOnly: false,
    });
    expect(selfHosted._tag === "Success" && Option.isSome(selfHosted.success) && selfHosted.success.value.hosting === "selfHosted").toBe(true);

    const both = resolveExplicitDeployCredentials({
      maybeDeployKey: Option.some("prod:acme|key"),
      maybeAdminKey: Option.some("admin-key"),
      keylessOnly: false,
    });
    expect(both._tag).toBe("Failure");

    const forbidden = resolveExplicitDeployCredentials({
      maybeDeployKey: Option.some("prod:acme|key"),
      maybeAdminKey: Option.none(),
      keylessOnly: true,
    });
    expect(forbidden._tag).toBe("Failure");
  });
});

/** Runs the real deployer over a fake Convex CLI, which answers `env list` with `names` and records each call's arguments and stdin. */
interface CliRun {
  readonly names: string;
  readonly serverEnvironment: string;
  readonly functionSpec: string;
  readonly componentData: string;
  /** The only table `componentData` is of, the others being empty; none where every table answers it. */
  readonly answersOnlyTable: Option.Option<string>;
  readonly setup: DeploySetup;
  /** What `workflows:bindingImmutableIds` prints. */
  readonly bindingImmutableIds: string;
  /** Optional override for any `convex run` call's stdout. */
  readonly runAnswer: (args: ReadonlyArray<string>) => Option.Option<string>;
  /** Whether a call, the `call`th (from 1) with its first two arguments, exits non-zero, as a refused or failing server function does. */
  readonly fails: (command: { readonly words: string; readonly call: number; readonly args: ReadonlyArray<string> }) => boolean;
}
/** The workflows module's internal `bindResources`, which every deploy with bindings calls, from `@jive-sh/workflow-platform` 6.12.0. */
const BIND_EXPORT = { identifier: "workflows.js:bindResources", functionType: "Mutation", visibility: { kind: "internal" } };
const CLI_RUN: CliRun = {
  names: "CONNECTION_KEY",
  serverEnvironment: "[]",
  functionSpec: JSON.stringify({ functions: [] }),
  componentData: "",
  answersOnlyTable: Option.none(),
  setup: { ...acme, bindings: [sourceBinding] },
  bindingImmutableIds: "[]",
  runAnswer: () => Option.none(),
  fails: () => false,
};
const lastArgs = (calls: ReadonlyArray<{ readonly args: ReadonlyArray<string> }>) => calls.slice(-1).flatMap(({ args }) => args);
const failing =
  (words: string): CliRun["fails"] =>
  (command) =>
    command.words === words;
const cliRun = async (input: CliRun) => {
  const calls: Array<{ readonly args: ReadonlyArray<string>; readonly stdin: string }> = [];
  const failsThisRun = (args: ReadonlyArray<string>) => {
    const words = args.slice(0, 2).join(" ");
    return input.fails({ words, call: calls.filter((earlier) => earlier.args.slice(0, 2).join(" ") === words).length, args });
  };
  const exit = await Effect.runPromiseExit(
    pipe(
      Effect.gen(function* () {
        const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") throw new Error("expected one Convex command");
            const maybeGiven = Option.filter(Option.fromUndefinedOr(command.options.stdin), (given) => Stream.isStream(given));
            const stdin = Option.isSome(maybeGiven) ? yield* pipe(maybeGiven.value, Stream.decodeText(), Stream.mkString) : "";
            const args = command.args.map(String);
            const [first = "", second = ""] = args;
            calls.push({ args, stdin });
            if (failsThisRun(args)) {
              return yield* realSpawner.spawn(
                ChildProcess.make(process.execPath, [
                  "-e",
                  `console.log("synthetic-env-stdout"); console.error("synthetic-env-stderr", ${JSON.stringify(stdin)}); process.exitCode = 1`,
                ]),
              );
            }
            let answer = "";
            if (first === "env" && second === "list") answer = input.names;
            if (second === "connectors:serverEnvironment") answer = input.serverEnvironment;
            if (second === "workflows:bindingImmutableIds") answer = input.bindingImmutableIds;
            if (first === "function-spec") answer = input.functionSpec;
            if (first === "data" && Option.getOrElse(input.answersOnlyTable, () => second) === second) answer = input.componentData;
            if (first === "run") answer = Option.getOrElse(input.runAnswer(args), () => answer);
            return yield* realSpawner.spawn(ChildProcess.make(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(answer)})`]));
          }),
        );
        const deployer = new ConvexCliDeployer({ spawner, convex: "convex", cwd: process.cwd(), base: { PATH: "", HOME: "" } });
        yield* Effect.gen(() =>
          deployer.deploy({ hosting: "managed", url: "https://configured.convex.cloud", deployKey: Redacted.make("test-only") }, input.setup),
        );
      }),
      Effect.provide(BunServices.layer),
    ),
  );
  return { calls, exit };
};

/** The function a request to the server names. */
const functionCalled = async (request: Request) => Schema.decodeUnknownSync(Schema.Struct({ path: Schema.String }))(await request.json()).path;
const reportUrl = JSON.stringify([{ name: "WORKER_REPORT_URL", value: "https://configured.convex.site/connectors/compute/digitalocean/worker-report" }]);

describe("the Convex CLI deploy", () => {
  test("the variable connection transport rejects redirects and keeps backend credential echoes out of diagnostics", async () => {
    const credential = "fixture-npm-variable";
    const echo = credential + " and test-only";
    const log = spyOn(console, "log").mockImplementation(() => {});
    // Assigned, not spied on: once any convex-test handler has run in this process, `fetch` is its accessor, which `spyOn` can't wrap.
    const realFetch = globalThis.fetch;
    const fetcher = mock((...args: Parameters<typeof fetch>) => realFetch(...args));
    globalThis.fetch = Object.assign(fetcher, { preconnect: realFetch.preconnect });
    const connect = [{ mount: "packageRegistryNpm", reach: ["*"], value: Redacted.make(credential) }];
    try {
      const cases = [
        { maybeResponse: Option.some<object>({ status: "success", value: { status: "connected", connection: "fixture" } }), success: true },
        { maybeResponse: Option.some<object>({ status: "success", value: { status: "refused", reason: echo } }), success: false },
        { maybeResponse: Option.some<object>({ status: "error", errorMessage: echo, errorData: echo }), success: false },
        { maybeResponse: Option.none<object>(), success: false },
      ];
      for (const { maybeResponse, success } of cases) {
        fetcher.mockImplementationOnce(
          Object.assign(
            async (...args: Parameters<typeof fetch>) => {
              if (Option.isNone(maybeResponse) && new Request(...args).redirect === "error") throw new Error(echo);
              return Response.json({ ...Option.getOrElse(maybeResponse, () => ({})), logLines: ["[LOG] " + echo] });
            },
            { preconnect: fetch.preconnect },
          ),
        );
        const { calls, exit } = await cliRun({ ...CLI_RUN, names: "CONNECTION_KEY", setup: { ...CLI_RUN.setup, connect } });
        expect(Exit.isSuccess(exit)).toBe(success);
        expect(ranNames(calls).includes("workflows:register")).toBe(success);
        expect(JSON.stringify(calls)).not.toContain(credential);
        if (Exit.isFailure(exit)) {
          expect(String(exit.cause)).toContain("packageRegistryNpm");
          expect(String(exit.cause)).not.toContain(credential);
          expect(String(exit.cause)).not.toContain("test-only");
        }
      }
      expect(fetcher.mock.calls.length).toBe(cases.length);
      for (const args of fetcher.mock.calls) {
        const request = new Request(...args);
        expect(request.url).toBe("https://configured.convex.cloud/api/action");
        expect(request.redirect).toBe("error");
        expect(Option.fromNullOr(request.headers.get("authorization"))).toEqual(Option.some("Convex test-only"));
        expect(await request.json()).toMatchObject({
          path: "connectors:connectFromVariable",
          args: [{ mount: "packageRegistryNpm", reach: ["*"], value: credential }],
        });
      }
      expect(JSON.stringify(log.mock.calls)).not.toContain(credential);
    } finally {
      globalThis.fetch = realFetch;
      log.mockRestore();
    }
  });

  test("gives a server with no key its own CONNECTION_KEY through stdin, sets the gate's owner, pushes, sets the connectors' addresses, binds, then registers", async () => {
    const { calls, exit } = await cliRun({ ...CLI_RUN, names: "CONVEX_SITE_URL\nOTHER\n", serverEnvironment: reportUrl });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(calls.map(({ args }) => args)).toEqual([
      ["env", "list", "--names-only"],
      ["env", "set", "CONNECTION_KEY"],
      ["env", "set", "ORGANIZATION_GITHUB_OWNER_ID"],
      ["env", "set", "ORGANIZATION_GITHUB_OWNER_LOGIN"],
      ["deploy", "--yes", "--typecheck", "disable"],
      ["run", "connectors:serverEnvironment", "{}"],
      ["env", "set", "WORKER_REPORT_URL"],
      ["function-spec"],
      ["run", "workflows:bindResources", SOURCE_BINDING_JSON],
      ["run", "workflows:register", "{}"],
    ]);
    const stdinOf = (variable: string) =>
      calls
        .filter(({ args }) => args.join(" ") === `env set ${variable}`)
        .map(({ stdin }) => stdin)
        .join();
    const key = stdinOf("CONNECTION_KEY");
    expect(key).toMatch(/^1:[A-Za-z0-9+/]{43}=$/);
    expect(Buffer.from(key.slice(2), "base64").byteLength).toBe(32);
    expect(stdinOf("ORGANIZATION_GITHUB_OWNER_ID")).toBe("1001");
    expect(stdinOf("ORGANIZATION_GITHUB_OWNER_LOGIN")).toBe("acme-gh");
    expect(stdinOf("WORKER_REPORT_URL")).toBe("https://configured.convex.site/connectors/compute/digitalocean/worker-report");
    expect(calls.flatMap(({ args }) => args).join(" ")).not.toContain(key);
  });

  test("never replaces a server's CONNECTION_KEY, which seals every connection it holds", async () => {
    const { calls } = await cliRun({
      ...CLI_RUN,
      names: "CONNECTION_KEY\nORGANIZATION_GITHUB_OWNER_ID\n",
    });
    expect(calls.map(({ args }) => args.join(" "))).not.toContain("env set CONNECTION_KEY");
    expect(calls.map(({ args }) => args.join(" "))).toContain("env set ORGANIZATION_GITHUB_OWNER_ID");
  });

  test("a failed spec read allows registration only when Convex confirms the migration plan is absent", async () => {
    const fetch = globalThis.fetch;
    const absent = "[Request ID: fixture] Server Error\nCould not find function for 'connectors:connectionMovePlan'.";
    try {
      for (const { answer, canRegister } of [
        { answer: { status: "error", errorMessage: absent }, canRegister: true },
        { answer: { status: "success", value: [] }, canRegister: false },
        { answer: { status: "error", errorMessage: "Permission denied" }, canRegister: false },
      ]) {
        globalThis.fetch = Object.assign(
          async (...args: Parameters<typeof fetch>) => {
            const request = new Request(...args);
            expect(request.url).toBe("https://configured.convex.cloud/api/function");
            expect(await functionCalled(request)).toBe("connectors:connectionMovePlan");
            return Response.json(answer);
          },
          { preconnect: fetch.preconnect },
        );
        const { calls, exit } = await cliRun({ ...CLI_RUN, functionSpec: "" });
        expect(Exit.isSuccess(exit)).toBe(canRegister);
        expect(ranNames(calls).includes("workflows:register")).toBe(canRegister);
      }
    } finally {
      globalThis.fetch = fetch;
    }
  });

  test("registers workflows and reads a migration plan only when all its internal Convex exports exist", async () => {
    // Convex 1.51.0 reports identifiers with .js and omits them for HTTP actions.
    const functions = [
      { identifier: "connectors.js:connectionMovePlan", functionType: "Query", visibility: { kind: "internal" } },
      { identifier: "connectors.js:recordConnectionMove", functionType: "Mutation", visibility: { kind: "internal" } },
      { identifier: "connectors.js:importMovedConnection", functionType: "Action", visibility: { kind: "internal" } },
      { identifier: "workflows.js:moveBindings", functionType: "Mutation", visibility: { kind: "internal" } },
    ];
    const realFetch = globalThis.fetch;
    const requestPaths: Array<string> = [];
    let plan: ReadonlyArray<unknown> = [];
    globalThis.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>) => {
        requestPaths.push(await functionCalled(new Request(...args)));
        return Response.json({ status: "success", value: plan, logLines: [] });
      },
      { preconnect: realFetch.preconnect },
    );
    try {
      const cases = [
        ...functions.map((missing) => ({ deployed: functions.filter((fn) => fn !== missing), supported: false })),
        ...functions.map((open) => ({ deployed: functions.map((fn) => (fn === open ? { ...fn, visibility: { kind: "public" } } : fn)), supported: false })),
        { deployed: functions, supported: true },
      ];
      for (const { deployed, supported } of cases) {
        requestPaths.length = 0;
        const functionSpec = JSON.stringify({
          url: "https://configured.convex.cloud",
          functions: [...deployed, BIND_EXPORT, { functionType: "HttpAction", method: "GET", path: "/" }],
        });
        const { calls, exit } = await cliRun({ ...CLI_RUN, functionSpec });
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(requestPaths).toEqual(supported ? ["connectors:connectionMovePlan"] : []);
        expect(lastArgs(calls)).toEqual(["run", "workflows:register", "{}"]);
      }
      plan = [{ from: { mount: "old", system: "github", provides: [] }, to: { mount: "new", system: "github" }, covers: [], done: [] }];
      requestPaths.length = 0;
      const full = await cliRun({
        ...CLI_RUN,
        functionSpec: JSON.stringify({ functions: [...functions, BIND_EXPORT] }),
        componentData: '{"sealed":"fixture-ciphertext"}\n'.repeat(1_000),
      });
      expect(Exit.isFailure(full.exit)).toBe(true);
      if (Exit.isFailure(full.exit)) {
        expect(String(full.exit.cause)).toContain("reaches the migration read limit of 1000 rows");
        expect(String(full.exit.cause)).not.toContain("fixture-ciphertext");
      }
      expect(requestPaths).toEqual(["connectors:connectionMovePlan"]);
      expect(lastArgs(full.calls)).toEqual(["data", "connections", "--component", "old", "--format", "jsonl", "--limit", "1000"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test.each([
    { operation: "list" as const, diagnostic: "Could not list Convex environment variable names" },
    { operation: "set" as const, diagnostic: "Could not set Convex environment variable CONNECTION_KEY" },
  ])("failed env $operation only reports an operation diagnostic", async ({ operation, diagnostic }) => {
    const { calls, exit } = await cliRun({ ...CLI_RUN, names: "", fails: failing(`env ${operation}`) });
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isSuccess(exit)) throw new Error("Expected the env command to fail");
    const failure = String(exit.cause);
    expect(failure).toContain(diagnostic);
    expect(failure).not.toContain("synthetic-env-stdout");
    expect(failure).not.toContain("synthetic-env-stderr");
    expect(callsOf(calls, "deploy")).toEqual([]);
    if (operation === "set") {
      const key = calls
        .slice(-1)
        .map(({ stdin }) => stdin)
        .join();
      expect(key).toMatch(/^1:/);
      expect(JSON.stringify(lastArgs(calls))).not.toContain(key);
      expect(failure).not.toContain(key);
    }
  });

  test("each new server gets a key of its own", async () => {
    const keyOfNewServer = async () =>
      (await cliRun({ ...CLI_RUN, names: "" })).calls.filter(({ args }) => args.includes("CONNECTION_KEY")).map(({ stdin }) => stdin);
    expect(await keyOfNewServer()).not.toEqual(await keyOfNewServer());
  });

  test.each([
    { what: "an owner id that is not GitHub's number", githubOwner: { id: "jive-sh", login: "acme-gh" } },
    { what: "an owner login with a slash", githubOwner: { id: "1001", login: "acme/gh" } },
    { what: "an owner login longer than GitHub's", githubOwner: { id: "1001", login: "a".repeat(40) } },
    { what: "no owner login", githubOwner: { id: "1001", login: "" } },
  ])("refuses $what before touching the server", async ({ githubOwner }) => {
    const { calls, exit } = await cliRun({ ...CLI_RUN, setup: { ...CLI_RUN.setup, githubOwner } });
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual([]);
  });

  test("runs keys:initialize then connectors:configurePasskeySigners after push only when exported as internal Actions", async () => {
    const internalInit = { identifier: "keys.js:initialize", functionType: "Action", visibility: { kind: "internal" } };
    const internalConfigure = {
      identifier: "connectors.js:configurePasskeySigners",
      functionType: "Action",
      visibility: { kind: "internal" },
    };
    const withBoth = await cliRun({
      ...CLI_RUN,
      functionSpec: JSON.stringify({ functions: [internalConfigure, internalInit] }),
    });
    expect(Exit.isSuccess(withBoth.exit)).toBe(true);
    expect(ranNames(withBoth.calls)).toEqual([
      "connectors:serverEnvironment",
      "keys:initialize",
      "connectors:configurePasskeySigners",
      "workflows:bindResources",
      "workflows:register",
    ]);

    const withInitOnly = await cliRun({
      ...CLI_RUN,
      functionSpec: JSON.stringify({ functions: [internalInit] }),
    });
    expect(Exit.isSuccess(withInitOnly.exit)).toBe(true);
    expect(ranNames(withInitOnly.calls)).toEqual(["connectors:serverEnvironment", "keys:initialize", "workflows:bindResources", "workflows:register"]);

    const publicExports = await cliRun({
      ...CLI_RUN,
      functionSpec: JSON.stringify({
        functions: [
          { ...internalInit, visibility: { kind: "public" } },
          { ...internalConfigure, visibility: { kind: "public" } },
        ],
      }),
    });
    expect(Exit.isSuccess(publicExports.exit)).toBe(true);
    expect(ranNames(publicExports.calls).includes("keys:initialize")).toBe(false);
    expect(ranNames(publicExports.calls).includes("connectors:configurePasskeySigners")).toBe(false);
  });

  test("does not run legacy teams:syncResourceGrants during deploy (authorization lives in org code)", async () => {
    const internalInit = { identifier: "keys.js:initialize", functionType: "Action", visibility: { kind: "internal" } };
    const internalConfigure = {
      identifier: "connectors.js:configurePasskeySigners",
      functionType: "Action",
      visibility: { kind: "internal" },
    };
    const legacySyncTeams = {
      identifier: "teams.js:syncResourceGrants",
      functionType: "Action",
      visibility: { kind: "internal" },
    };
    const withTeams = await cliRun({
      ...CLI_RUN,
      functionSpec: JSON.stringify({ functions: [legacySyncTeams, internalConfigure, internalInit] }),
    });
    expect(Exit.isSuccess(withTeams.exit)).toBe(true);
    expect(ranNames(withTeams.calls)).toEqual([
      "connectors:serverEnvironment",
      "keys:initialize",
      "connectors:configurePasskeySigners",
      "workflows:bindResources",
      "workflows:register",
    ]);
  });
});

describe("organization manifest", () => {
  test("the template's manifest names its Jive organization", async () => {
    const manifest = await Effect.runPromise(decodeOrganizationManifest(await Bun.file(new URL("../src/template/package.json", import.meta.url)).text()));
    expect(manifest.jive.organization).toEqual({ name: "example-jive-organization", url: Option.none(), namedResources: [], resources: [], connect: [] });
  });

  test("a manifest with no organization name is refused", async () => {
    const exit = await Effect.runPromiseExit(
      decodeOrganizationManifest(JSON.stringify({ jive: { organization: { convexDeployment: { kind: "cloud", name: "acme" } } } })),
    );
    expect(Exit.isFailure(exit)).toBe(true);
  });
});

/** The launcher's exports, all of which a deploy asks for before it binds compute. */
const prepareExport = { identifier: "computeLauncher.js:prepare", functionType: "Mutation", visibility: { kind: "internal" } };
const LAUNCHER = [
  prepareExport,
  ...Object.entries({
    wake: "Mutation",
    launch: "Action",
    worker: "Action",
    claim: "Mutation",
    settle: "Mutation",
    launched: "Query",
    reportTaken: "Query",
    report: "Mutation",
    removed: "Mutation",
    sweep: "Action",
  }).map(([name, functionType]) => ({ ...prepareExport, identifier: `computeLauncher.js:${name}`, functionType })),
  // A warm machine calls these two with its own session.
  ...Object.entries({ renew: "Mutation", waiting: "Query" }).map(([name, functionType]) => ({
    identifier: `computeLauncher.js:${name}`,
    functionType,
    visibility: { kind: "public" },
  })),
];
const specOf = (functions: ReadonlyArray<object>) => JSON.stringify({ functions });
/** A binding of a named compute resource, as the deploy resolves one. */
const machines = {
  ...bound("machines", "jive-compute-test"),
  provider: Option.some("compute"),
  type: Option.some("worker"),
  connection: "computeDigitalOcean:owned",
};
const computeRun: CliRun = {
  ...CLI_RUN,
  functionSpec: specOf(LAUNCHER),
  setup: { ...CLI_RUN.setup, maybeSource: Option.some({ name: "acme-gh/app", id: "42" }), bindings: [sourceBinding, machines] },
};
const ACTIVATION = ["computeLauncher:prepare", JSON.stringify({ organization: "acme", activate: true })];

test("the deployment's admin asks the app for its own function, and a component for the component's", async () => {
  const asked: Array<unknown> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      asked.push(await request.json());
      return Response.json({ status: "success", value: "answered" });
    },
  });
  try {
    const call = { name: "connection:sealedOf", args: { connection: "c1" } };
    const input = { url: server.url.origin, key: Redacted.make("test-only") };
    for (const maybeComponent of [Option.none(), Option.some("gitHostGithub")]) expect(await runAsAdmin(input, { ...call, maybeComponent })).toBe("answered");
    const body = { path: call.name, format: "convex_encoded_json", args: call.args };
    expect(asked).toEqual([body, { ...body, componentPath: "gitHostGithub" }]);
  } finally {
    await server.stop(true);
  }
});

test("deploy migrates before grants, binds without creating the proof share and activates only after registration", async () => {
  const result = await cliRun(computeRun);
  expect(Exit.isSuccess(result.exit)).toBe(true);
  expect(ranNames(result.calls)).toEqual([
    "connectors:serverEnvironment",
    "computeLauncher:prepare",
    "workflows:bindResources",
    "workflows:register",
    "computeLauncher:prepare",
  ]);
  expect(callsOf(result.calls, "run")).toContainEqual(["computeLauncher:prepare", JSON.stringify({ organization: "acme" })]);
  expect(callsOf(result.calls, "run").slice(-1)).toEqual([ACTIVATION]);
  for (const failed of [
    { ...computeRun, fails: failing("run computeLauncher:prepare") },
    { ...computeRun, functionSpec: specOf([]) },
    ...["wake", "reportTaken", "report", "removed", "sweep"].flatMap((name) => [
      { ...computeRun, functionSpec: specOf(LAUNCHER.filter((fn) => fn.identifier !== `computeLauncher.js:${name}`)) },
      {
        ...computeRun,
        functionSpec: specOf(LAUNCHER.map((fn) => (fn.identifier === `computeLauncher.js:${name}` ? { ...fn, visibility: { kind: "public" } } : fn))),
      },
    ]),
    { ...computeRun, functionSpec: specOf([{ ...prepareExport, visibility: { kind: "public" } }]) },
    // A launcher without a warm machine's two public functions, or with either one internal.
    ...["renew", "waiting"].flatMap((name) => [
      { ...computeRun, functionSpec: specOf(LAUNCHER.filter((fn) => fn.identifier !== `computeLauncher.js:${name}`)) },
      {
        ...computeRun,
        functionSpec: specOf(LAUNCHER.map((fn) => (fn.identifier === `computeLauncher.js:${name}` ? { ...fn, visibility: { kind: "internal" } } : fn))),
      },
    ]),
  ]) {
    const { calls, exit } = await cliRun(failed);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(ranNames(calls).some((name) => name.startsWith("workflows:"))).toBe(false);
  }
});

test("a launcher whose renew is internal is refused, naming the public function a warm machine calls", async () => {
  const internalRenew = LAUNCHER.map((fn) => (fn.identifier === "computeLauncher.js:renew" ? { ...fn, visibility: { kind: "internal" } } : fn));
  const { exit } = await cliRun({ ...computeRun, functionSpec: specOf(internalRenew) });
  expect(String(Exit.isFailure(exit) ? Cause.squash(exit.cause) : "deployed")).toContain(
    "Export computeLauncher:renew as a public Mutation before binding compute.",
  );
});

describe("a binding whose provider pins a permission", () => {
  const PIN_EXPORT = { identifier: "workflows.js:bindingImmutableIds", functionType: "Action", visibility: { kind: "internal" } };
  const pinning: CliRun = { ...CLI_RUN, functionSpec: specOf([PIN_EXPORT, BIND_EXPORT]) };
  const answer = (more: object) => JSON.stringify([{ workflow: "review", resource: "source", ...more }]);
  const read = answer({ status: "read", provider: "git-host", immutableId: "1515672628" });
  const PINNED_JSON = SOURCE_BINDING_JSON.replace(`"resource":"source",`, `"resource":"source","immutableId":"1515672628",`);

  test("is bound with the immutable id its connector answered, read before anything is bound, without the compute launcher", async () => {
    const asked = `{"workflow":"review","resource":"source","connection":"gitHostGithub:second","instance":"acme/repo"`;
    for (const { binding, sent } of [
      { binding: sourceBinding, sent: `{"bindings":[${asked}}]}` },
      { binding: { ...sourceBinding, immutableId: Option.some("1515672628") }, sent: `{"bindings":[${asked},"immutableId":"1515672628"}]}` },
    ]) {
      const { calls, exit } = await cliRun({ ...pinning, bindingImmutableIds: read, setup: { ...CLI_RUN.setup, bindings: [binding] } });
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(callsOf(calls, "run")).toEqual([
        ["connectors:serverEnvironment", "{}"],
        ["workflows:bindingImmutableIds", sent],
        ["workflows:bindResources", PINNED_JSON],
        ["workflows:register", "{}"],
      ]);
    }
  });

  test("is bound as the manifest says where the server reads nothing for it", async () => {
    for (const status of [{ status: "given", provider: "git-host" }, { status: "undeclared" }]) {
      const { calls, exit } = await cliRun({ ...pinning, bindingImmutableIds: answer(status) });
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(callsOf(calls, "run")).toContainEqual(["workflows:bindResources", SOURCE_BINDING_JSON]);
    }
  });

  test.each([
    {
      what: "its connector can't answer",
      printed: answer({ status: "refused", reason: "github has no repository acme/repo" }),
      cause: "can't read the immutable id each of these bindings is pinned to: review.source: github has no repository acme/repo",
    },
    { what: "the server's answer can't be read", printed: "not json", cause: "workflows:bindingImmutableIds returned an answer this deploy can't read." },
    {
      what: "the server answers of another binding",
      printed: JSON.stringify([{ workflow: "review", resource: "other", status: "given", provider: "git-host" }]),
      cause: "workflows:bindingImmutableIds returned an answer this deploy can't read.",
    },
  ])("fails the deploy where $what, naming the binding and why, before binding or registering anything", async ({ printed, cause }) => {
    const { calls, exit } = await cliRun({ ...pinning, bindingImmutableIds: printed });
    expect(String(Exit.isFailure(exit) ? Cause.squash(exit.cause) : "deployed")).toContain(cause);
    expect(ranNames(calls)).toEqual(["connectors:serverEnvironment", "workflows:bindingImmutableIds"]);
  });

  test("of a provider the server says is compute still needs the compute launcher", async () => {
    const { calls, exit } = await cliRun({ ...pinning, bindingImmutableIds: answer({ status: "given", provider: "compute" }) });
    expect(String(Exit.isFailure(exit) ? Cause.squash(exit.cause) : "deployed")).toContain(
      "Export computeLauncher:prepare as an internal Mutation before binding compute.",
    );
    expect(ranNames(calls)).toEqual(["connectors:serverEnvironment", "workflows:bindingImmutableIds"]);
  });
});

test.each([
  { what: "a pinned share", binding: { ...sourceBinding, immutableId: Option.some("00000000-0000-4000-8000-000000000001") } },
  { what: "a named compute resource", binding: { ...sourceBinding, provider: Option.some("compute"), type: Option.some("worker") } },
])("binding $what needs the compute launcher", async ({ binding }) => {
  const { calls, exit } = await cliRun({ ...CLI_RUN, setup: { ...CLI_RUN.setup, bindings: [binding] } });
  expect(String(Exit.isFailure(exit) ? Cause.squash(exit.cause) : "deployed")).toContain(
    "Export computeLauncher:prepare as an internal Mutation before binding compute.",
  );
  expect(ranNames(calls)).toEqual(["connectors:serverEnvironment"]);
});

/** A deploy that moves the connection "old" from one connector to another, whose server and CLI repeat a secret when they fail. */
const moving = async (failing: { readonly table: string; readonly call: string }) => {
  const secret = "sealed-credential";
  const functions = [
    { identifier: "connectors.js:connectionMovePlan", functionType: "Query" },
    { identifier: "connectors.js:recordConnectionMove", functionType: "Mutation" },
    { identifier: "connectors.js:importMovedConnection", functionType: "Action" },
    { identifier: "workflows.js:moveBindings", functionType: "Mutation" },
  ].map((fn) => ({ ...fn, visibility: { kind: "internal" } }));
  const answers = new Map<string, unknown>([
    [
      "connectors:connectionMovePlan",
      [{ from: { mount: "old", system: "github", provides: [] }, to: { mount: "new", system: "github" }, covers: [], done: [] }],
    ],
    ["connection:sealedOf", { sealed: secret, keyVersion: 1 }],
    ["connectors:importMovedConnection", { status: "connected", connection: "moved" }],
  ]);
  const requested: Array<string> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      const path = await functionCalled(new Request(...args));
      requested.push(path);
      return Response.json(
        path === failing.call
          ? { status: "error", errorMessage: `ArgumentValidationError: ${secret}` }
          : { status: "success", value: Option.getOrElse(Option.fromUndefinedOr(answers.get(path)), () => 1) },
      );
    },
    { preconnect: realFetch.preconnect },
  );
  try {
    const componentData = `{"_id":"old","organization":"acme","system":"github","account":{"id":"1","name":"acme"},"reach":["*"],"expiresAt":null,"refreshable":false,"secret":"${secret}"}`;
    const { exit } = await cliRun({
      ...CLI_RUN,
      functionSpec: specOf([...functions, BIND_EXPORT]),
      componentData,
      answersOnlyTable: Option.some("connections"),
      fails: ({ words }) => words === `data ${failing.table}`,
    });
    return { requested, secret, failure: String(Exit.isFailure(exit) ? exit.cause : "deployed") };
  } finally {
    globalThis.fetch = realFetch;
  }
};

test("a connection moves with the deployment's key", async () => {
  const { requested, failure } = await moving({ table: "none", call: "none" });
  expect(failure).toBe("deployed");
  expect(requested).toEqual([
    "connectors:connectionMovePlan",
    "connection:sealedOf",
    "connectors:importMovedConnection",
    "connectors:recordConnectionMove",
    "workflows:moveBindings",
  ]);
});

test.each([
  { table: "connections", call: "none", named: "Could not read old's connections" },
  { table: "connectionUses", call: "none", named: "Could not read old's connectionUses" },
  { table: "none", call: "connection:sealedOf", named: "old's connection:sealedOf failed" },
  { table: "none", call: "connectors:importMovedConnection", named: "connectors:importMovedConnection failed" },
])("a move that fails names what failed ($table, $call) and repeats nothing the server or the CLI said", async ({ named, ...failing }) => {
  const { secret, failure } = await moving(failing);
  expect(failure).toContain(named);
  expect(failure).not.toContain(secret);
  expect(failure).not.toContain("synthetic-env");
});

test("the deploy records its own repository, and refuses one that isn't its GitHub owner's before it pushes", async () => {
  const from = (name: string) => cliRun({ ...CLI_RUN, setup: { ...CLI_RUN.setup, maybeSource: Option.some({ name, id: "42" }) } });
  const own = await from("Acme-GH/App");
  expect(Exit.isSuccess(own.exit)).toBe(true);
  const recorded = own.calls.filter(({ args }) => args.join(" ").startsWith("env set ORGANIZATION_SOURCE_REPOSITORY"));
  expect(recorded).toEqual([
    { args: ["env", "set", "ORGANIZATION_SOURCE_REPOSITORY"], stdin: "acme-gh/app" },
    { args: ["env", "set", "ORGANIZATION_SOURCE_REPOSITORY_ID"], stdin: "42" },
  ]);
  for (const name of ["other/app", "acme/app", "acme-gh-2/app"]) {
    const foreign = await from(name);
    expect(String(Exit.isFailure(foreign.exit) ? Cause.squash(foreign.exit.cause) : "deployed")).toContain(
      "The source repository does not belong to the deploy's GitHub owner.",
    );
    expect(callsOf(foreign.calls, "deploy")).toEqual([]);
  }
});

test("a failed deploy switches compute starts back on, whichever workflow's bindings it failed on, and still fails", async () => {
  const one = [sourceBinding];
  const two = [sourceBinding, { ...bound("target", "acme/site"), workflow: "tally" }];
  const input = (bindings: DeploySetup["bindings"], fails: CliRun["fails"]): CliRun => ({
    ...computeRun,
    fails,
    setup: { ...computeRun.setup, bindings },
  });
  const reopening = [
    { name: "the only binding fails", bindings: one, refused: "workflows:bindResources" },
    { name: "registration fails after every binding returned", bindings: two, refused: "workflows:register" },
  ];
  for (const { bindings, refused } of reopening) {
    const failed = await cliRun(input(bindings, failing(`run ${refused}`)));
    expect(Exit.isFailure(failed.exit)).toBe(true);
    const names = ranNames(failed.calls);
    expect(names.slice(names.indexOf(refused))).toEqual([refused, "computeLauncher:prepare"]);
    expect(callsOf(failed.calls, "run").slice(-1)).toEqual([ACTIVATION]);
  }
  // Each workflow's bindings are one transaction, so after the first workflow's call or a later one fails, committed or
  // not, every workflow is wholly on its old bindings or wholly on its new ones.
  for (const nth of [1, 2]) {
    const failed = await cliRun(input(two, ({ words, call }) => words === "run workflows:bindResources" && call === nth));
    expect(Exit.isFailure(failed.exit)).toBe(true);
    expect(ranNames(failed.calls).filter((name) => name === "workflows:bindResources")).toHaveLength(nth);
    expect(ranNames(failed.calls).slice(-2)).toEqual(["workflows:bindResources", "computeLauncher:prepare"]);
    expect(callsOf(failed.calls, "run").slice(-1)).toEqual([ACTIVATION]);
  }
  // A hold that never committed is not lifted: nothing switches starts on after a failed migration.
  const holdFailed = await cliRun(input(one, failing("run computeLauncher:prepare")));
  expect(Exit.isFailure(holdFailed.exit)).toBe(true);
  expect(callsOf(holdFailed.calls, "run").filter((args) => args.slice(0, 1).includes("computeLauncher:prepare"))).toEqual([
    ["computeLauncher:prepare", JSON.stringify({ organization: "acme" })],
  ]);
});

test("a deployed workflows module without bindResources is refused before compute is held or anything is bound", async () => {
  const register = { identifier: "workflows.js:register", functionType: "Action", visibility: { kind: "internal" } };
  const older = await cliRun({ ...computeRun, functionSpec: specOf([...LAUNCHER, register]) });
  expect(String(Exit.isFailure(older.exit) ? Cause.squash(older.exit.cause) : "deployed")).toContain(
    "Export workflows:bindResources as an internal Mutation before binding resources: install @jive-sh/workflow-platform 6.12.0 or later.",
  );
  expect(ranNames(older.calls)).toEqual(["connectors:serverEnvironment"]);
  const current = await cliRun({ ...computeRun, functionSpec: specOf([...LAUNCHER, register, BIND_EXPORT]) });
  expect(Exit.isSuccess(current.exit)).toBe(true);
  expect(ranNames(current.calls)).toEqual([
    "connectors:serverEnvironment",
    "computeLauncher:prepare",
    "workflows:bindResources",
    "workflows:register",
    "computeLauncher:prepare",
  ]);
});

/** Whether a call of the CLI's `run` is of `workflows:bindResources`. */
const isBindResources = (args: ReadonlyArray<string>): boolean => Option.contains(Option.fromUndefinedOr(args[0]), "workflows:bindResources");

test("binds each workflow's resources in one call, with every binding the manifest makes of it", async () => {
  const bindings = [sourceBinding, { ...bound("target", "acme/site"), workflow: "tally" }, bound("docs", "acme/docs")];
  const { calls, exit } = await cliRun({ ...CLI_RUN, setup: { ...CLI_RUN.setup, bindings } });
  expect(Exit.isSuccess(exit)).toBe(true);
  const source = `{"resource":"source","connection":"gitHostGithub:second","instance":"acme/repo"}`;
  const docs = `{"resource":"docs","connection":"gitHostGithub:second","instance":"acme/docs"}`;
  expect(callsOf(calls, "run").filter(isBindResources)).toEqual([
    ["workflows:bindResources", `{"workflow":"review","bindings":[${source},${docs}]}`],
    ["workflows:bindResources", `{"workflow":"tally","bindings":[{"resource":"target","connection":"gitHostGithub:second","instance":"acme/site"}]}`],
  ]);
});

/**
 * The two cases of jive-sh/workflow-platform#50, from the manifest to the organization's own workflow functions: the deploy
 * reads each repository's id over the fake CLI, and what it sends to `workflows:bindResources` is run on the server.
 */
describe("a deploy that binds a workflow's resources together", () => {
  const READS_PINS = specOf([{ identifier: "workflows.js:bindingImmutableIds", functionType: "Action", visibility: { kind: "internal" } }, BIND_EXPORT]);
  const decodeArguments = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
  /** Each argument the deploy sent to `workflows:bindResources`, in order. */
  const sentBy = async (input: CliRun) => {
    const { calls, exit } = await cliRun(input);
    expect(Exit.isSuccess(exit)).toBe(true);
    return callsOf(calls, "run").flatMap((args) => (isBindResources(args) ? args.slice(1).map((json) => decodeArguments(json)) : []));
  };
  const onG1 = (resource: string, instance: string) => ({ ...bound(resource, instance), connection: "github:g1" });
  const read = (resource: string, immutableId: string) => ({ workflow: "review", resource, status: "read", provider: "git-host", immutableId });
  const refusedAs = (tag: string) => ({ data: expect.objectContaining({ tag }) });
  const MIRROR = { provider: "git-host", type: "repository", permissions: ["write-source"] };

  test("pins two resources of one repository to the id it read, where both were stored without it", async () => {
    const server: Server = {
      ...WORKFLOW_SERVER,
      resources: { ...RESOURCES, mirror: MIRROR },
      bindings: [CODE_WITHOUT_ID, { ...CODE_WITHOUT_ID, resource: "mirror" }],
    };
    const sent = await sentBy({
      ...CLI_RUN,
      functionSpec: READS_PINS,
      bindingImmutableIds: JSON.stringify([read("code", "11"), read("mirror", "11")]),
      setup: { ...CLI_RUN.setup, bindings: [onG1("code", "acme/app"), onG1("mirror", "acme/app")] },
    });
    expect(sent).toHaveLength(1);
    const { change, rows, grantsOn } = await startWorkflowServer(server);
    for (const args of sent) await change("bindResources", args);
    expect(grantsOn("g1")).toEqual(Option.none());
    expect(await rows()).toEqual([
      { ...BOUND.code, immutableId: "11" },
      { ...BOUND.code, resource: "mirror", immutableId: "11" },
    ]);
    // Bound one at a time, as jive-abstract-organization 0.95.0 deployed, the first is refused.
    const oneAtATime = await startWorkflowServer(server);
    const first = { workflow: "review", resource: "code", connection: "github:g1", instance: "acme/app", immutableId: "11" };
    await expect(oneAtATime.change("bindResource", first)).rejects.toMatchObject(refusedAs("ResourcePinConflict"));
  });

  test("binds every repository with its immutable id and unpins a filesystem that drops mount, in either manifest order", async () => {
    const reader = { provider: "git-host", type: "repository", permissions: ["read"] };
    const docs = { provider: "git-host", type: "repository", permissions: ["read", "write-source"] };
    const server: Server = {
      ...WORKFLOW_SERVER,
      resources: { ...RESOURCES, code: reader, docs },
      bindings: [{ ...BOUND.code, immutableId: "11" }],
    };
    const answers = { docs: read("docs", "12"), code: read("code", "11") };
    const orders = [
      ["docs", "code"],
      ["code", "docs"],
    ] as const;
    for (const order of orders) {
      const sent = await sentBy({
        ...CLI_RUN,
        functionSpec: READS_PINS,
        bindingImmutableIds: JSON.stringify(order.map((resource) => answers[resource])),
        setup: { ...CLI_RUN.setup, bindings: order.map((resource) => onG1(resource, resource === "docs" ? "acme/docs" : "acme/app")) },
      });
      const { change, rows, grantsOn } = await startWorkflowServer(server);
      for (const args of sent) await change("bindResources", args);
      expect(grantsOn("g1")).toEqual(Option.none());
      expect(await rows()).toEqual([
        { ...BOUND.code, immutableId: "11" },
        { ...BOUND.code, resource: "docs", instance: "acme/docs", immutableId: "12" },
      ]);
    }
    // A compute filesystem whose release drops `mount` to `administer` unpins in one `bindResources` call,
    // while binding another filesystem one at a time first is refused with `ResourcePinInvalid`.
    const scratch = { provider: "compute", type: "filesystem", permissions: ["administer"] };
    const fsServer: Server = {
      ...WORKFLOW_SERVER,
      resources: { ...RESOURCES, data: scratch, sibling: { provider: "compute", type: "filesystem", permissions: ["mount"] } },
      bindings: [{ ...BOUND.data, immutableId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }],
    };
    const oneAtATime = await startWorkflowServer(fsServer);
    const first = {
      workflow: "review",
      resource: "sibling",
      connection: "compute:c1",
      instance: "pool/sibling",
      immutableId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    };
    await expect(oneAtATime.change("bindResource", first)).rejects.toMatchObject(refusedAs("ResourcePinInvalid"));
    const together = await startWorkflowServer(fsServer);
    await together.change("bindResources", {
      workflow: "review",
      bindings: [
        { resource: "sibling", connection: "compute:c1", instance: "pool/sibling", immutableId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" },
        { resource: "data", connection: "compute:c1", instance: "pool/data" },
      ],
    });
    expect(await together.rows()).toEqual([
      BOUND.data,
      { ...BOUND.data, resource: "sibling", instance: "pool/sibling", immutableId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" },
    ]);
  });

  test("a workflow whose bindings are refused keeps its rows and its grants", async () => {
    const stored = [CODE_WITHOUT_ID, { ...CODE_WITHOUT_ID, resource: "mirror" }];
    const sent = await sentBy({
      ...CLI_RUN,
      functionSpec: READS_PINS,
      bindingImmutableIds: JSON.stringify([read("code", "11"), read("mirror", "12")]),
      setup: { ...CLI_RUN.setup, bindings: [onG1("code", "acme/app"), onG1("mirror", "acme/app")] },
    });
    const { change, rows, asked } = await startWorkflowServer({ ...WORKFLOW_SERVER, resources: { ...RESOURCES, mirror: MIRROR }, bindings: stored });
    for (const args of sent) await expect(change("bindResources", args)).rejects.toMatchObject(refusedAs("ResourcePinConflict"));
    expect(await rows()).toEqual(stored);
    expect(asked("allow")).toEqual([]);
  });
});

describe("a shared volume the manifest declares with setup", () => {
  const SETUP_EXPORT = { identifier: "connectors.js:runDeploySetup", functionType: "Action", visibility: { kind: "internal" } };
  const PIN_EXPORT = { identifier: "workflows.js:bindingImmutableIds", functionType: "Action", visibility: { kind: "internal" } };
  const SHARE_ID = "40000000-0000-4000-8000-000000001000";
  const identity = { name: "mirrors", provider: "compute", resourceType: "filesystem", id: "pool/data" };
  /** The volume's setup, as the deploy plans it from `{ ..., "setup": { "args": { "sizeGib": 100, "region": "nyc3" } } }`. */
  const mirrors = { ...identity, connector: Option.some("digitalocean.c1"), dependsOn: [], setup: { resources: {}, args: { sizeGib: 100, region: "nyc3" } } };
  /** The `review` workflow's `data`, bound by the volume's name. */
  const data = {
    ...bound("data", "pool/data"),
    provider: Option.some("compute"),
    type: Option.some("filesystem"),
    connection: "compute:c1",
  };
  const decodeArguments = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
  const reporting =
    (report: object): CliRun["runAnswer"] =>
    (args) =>
      Option.contains(Option.fromUndefinedOr(args[1]), "connectors:runDeploySetup") ? Option.some(JSON.stringify(report)) : Option.none();
  const made = { status: "ready", results: [{ ...identity, status: "ready", immutableId: SHARE_ID }] };
  const declared: CliRun = {
    ...CLI_RUN,
    functionSpec: specOf([...LAUNCHER, BIND_EXPORT, SETUP_EXPORT, PIN_EXPORT]),
    bindingImmutableIds: JSON.stringify([{ workflow: "review", resource: "data", status: "given", provider: "compute" }]),
    runAnswer: reporting(made),
    setup: { ...CLI_RUN.setup, setupResources: [mirrors], bindings: [data], setupBindings: [{ workflow: "review", resource: "data", name: "mirrors" }] },
  };
  /** What the deploy's `workflows:bindResources` calls leave in the workflow platform's bindings, from none. */
  const storedBy = async (calls: ReadonlyArray<{ readonly args: ReadonlyArray<string> }>) => {
    const sent = callsOf(calls, "run").flatMap((args) => (isBindResources(args) ? args.slice(1).map((json) => decodeArguments(json)) : []));
    const { change, rows } = await startWorkflowServer({ ...WORKFLOW_SERVER, bindings: [] });
    for (const args of sent) await change("bindResources", args);
    return await rows();
  };

  test("is set up before anything is bound, and the workflow's binding stores the immutable id of the volume its setup made", async () => {
    const { calls, exit } = await cliRun(declared);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(ranNames(calls)).toEqual([
      "connectors:serverEnvironment",
      "connectors:runDeploySetup",
      "workflows:bindingImmutableIds",
      "computeLauncher:prepare",
      "workflows:bindResources",
      "workflows:register",
      "computeLauncher:prepare",
    ]);
    expect(callsOf(calls, "run")).toContainEqual([
      "workflows:bindingImmutableIds",
      `{"bindings":[{"workflow":"review","resource":"data","connection":"compute:c1","instance":"pool/data","immutableId":"${SHARE_ID}"}]}`,
    ]);
    expect(await storedBy(calls)).toEqual([{ ...BOUND.data, immutableId: SHARE_ID }]);
  });

  test.each([
    {
      what: "is still being made",
      report: { status: "attention", results: [{ ...identity, status: "inProgress", retryAfterSeconds: 30 }] },
      cause: "review.data: mirrors is still being set up; deploy again after 30s",
    },
    {
      what: "waits for a person",
      report: { status: "attention", results: [{ ...identity, status: "personNeeded", reason: "Approve the share", url: "https://cloud.digitalocean.com" }] },
      cause: "review.data: mirrors waits for a person: Approve the share (https://cloud.digitalocean.com)",
    },
    {
      what: "can't be told apart, as its connector says",
      report: { status: "refused", results: [{ ...identity, status: "refused", reason: "DigitalOcean has 2 shares named jive-pool-data" }] },
      cause: 'Deploy resource setup refused: mirrors (compute.filesystem "pool/data"): DigitalOcean has 2 shares named jive-pool-data',
    },
  ])("binds and registers nothing where the volume $what, and says why", async ({ report, cause }) => {
    const { calls, exit } = await cliRun({ ...declared, runAnswer: reporting(report) });
    expect(String(Exit.isFailure(exit) ? Cause.squash(exit.cause) : "deployed")).toContain(cause);
    expect(ranNames(calls)).toEqual(["connectors:serverEnvironment", "connectors:runDeploySetup"]);
  });

  test("declared without setup, or no longer declared with it, is bound as the manifest gives it, and nothing is set up or removed", async () => {
    const withoutSetup: CliRun = { ...declared, runAnswer: () => Option.none(), setup: { ...declared.setup, setupResources: [], setupBindings: [] } };
    const before = await cliRun(declared);
    const after = await cliRun(withoutSetup);
    expect(Exit.isSuccess(after.exit)).toBe(true);
    expect(ranNames(after.calls)).toEqual([
      "connectors:serverEnvironment",
      "workflows:bindingImmutableIds",
      "computeLauncher:prepare",
      "workflows:bindResources",
      "workflows:register",
      "computeLauncher:prepare",
    ]);
    expect(callsOf(after.calls, "run").filter(isBindResources)).toEqual([
      [
        "workflows:bindResources",
        '{"workflow":"review","bindings":[{"resource":"data","provider":"compute","type":"filesystem","connection":"compute:c1","instance":"pool/data"}]}',
      ],
    ]);
    // No deploy asks a connector to remove anything: the volume and its data stay where the setup made them.
    expect([...ranNames(before.calls), ...ranNames(after.calls)].filter((name) => /remove/i.test(name))).toEqual([]);
  });
});

describe("post-deploy readback", () => {
  const CONNECTOR_READBACK_EXPORT = { identifier: "connectors.js:readback", functionType: "Action", visibility: { kind: "internal" } };
  const WORKFLOW_QUERY_EXPORT = { identifier: "workflows.js:workflow", functionType: "Query", visibility: { kind: "internal" } };
  const WORKFLOW_BUDGETS_EXPORT = { identifier: "workflows.js:budgets", functionType: "Query", visibility: { kind: "internal" } };
  const expectedConnectors = [
    { mount: "github", system: "github" },
    { mount: "computeDigitalOcean", system: "digitalocean" },
  ];
  const expectedWorkflows = [
    { name: "computeCheck", maybePackage: Option.some({ name: "jive-agentic-workflow-compute-check", version: "0.10.0" }) },
    { name: "commentAnswering", maybePackage: Option.some({ name: "jive-agentic-workflow-comment-answering", version: "0.4.0" }) },
  ];
  const okConnectorReport = JSON.stringify([
    { status: "ok", mount: "github", system: "github", types: [{ provider: "git-host", type: "repository" }] },
    { status: "ok", mount: "computeDigitalOcean", system: "digitalocean", types: [{ provider: "compute", type: "worker" }] },
  ]);
  const workflowReply = (name: string, pkg: { readonly name: string; readonly version: string }) =>
    JSON.stringify({ graph: { name }, version: "v1", budgets: { agents: 0, cpu: 1 }, package: pkg });
  const answeringAll = (overrides: Readonly<Record<string, string>> = {}): CliRun["runAnswer"] => {
    const defaults: Record<string, string> = {
      "run connectors:readback {}": okConnectorReport,
      "run --component github connection:types {}": JSON.stringify([{ provider: "git-host", type: "repository" }]),
      "run --component computeDigitalOcean connection:types {}": JSON.stringify([{ provider: "compute", type: "worker" }]),
      [`run workflows:workflow ${JSON.stringify({ workflow: "computeCheck" })}`]: workflowReply("computeCheck", {
        name: "jive-agentic-workflow-compute-check",
        version: "0.10.0",
      }),
      [`run workflows:workflow ${JSON.stringify({ workflow: "commentAnswering" })}`]: workflowReply("commentAnswering", {
        name: "jive-agentic-workflow-comment-answering",
        version: "0.4.0",
      }),
      ...overrides,
    };
    return (args) => Option.fromUndefinedOr(defaults[args.join(" ")]);
  };

  test("reads back every connector mount and workflow at its pinned version after registration and compute activation", async () => {
    const { calls, exit } = await cliRun({
      ...computeRun,
      functionSpec: specOf([...LAUNCHER, BIND_EXPORT, CONNECTOR_READBACK_EXPORT, WORKFLOW_QUERY_EXPORT]),
      setup: { ...computeRun.setup, connectors: expectedConnectors, workflows: expectedWorkflows },
      runAnswer: answeringAll(),
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(ranNames(calls)).toEqual([
      "connectors:serverEnvironment",
      "computeLauncher:prepare",
      "workflows:bindResources",
      "workflows:register",
      "computeLauncher:prepare",
      "connectors:readback",
      "workflows:workflow",
      "workflows:workflow",
    ]);
  });

  test("falls back to per-mount connection:types when connectors:readback is absent or public", async () => {
    for (const functionSpec of [
      specOf([BIND_EXPORT, WORKFLOW_QUERY_EXPORT]),
      specOf([BIND_EXPORT, WORKFLOW_QUERY_EXPORT, { ...CONNECTOR_READBACK_EXPORT, visibility: { kind: "public" } }]),
    ]) {
      const { calls, exit } = await cliRun({
        ...CLI_RUN,
        functionSpec,
        setup: { ...CLI_RUN.setup, connectors: expectedConnectors, workflows: expectedWorkflows },
        runAnswer: answeringAll(),
      });
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(callsOf(calls, "run").slice(-4)).toEqual([
        ["--component", "github", "connection:types", "{}"],
        ["--component", "computeDigitalOcean", "connection:types", "{}"],
        ["workflows:workflow", JSON.stringify({ workflow: "computeCheck" })],
        ["workflows:workflow", JSON.stringify({ workflow: "commentAnswering" })],
      ]);
    }
  });

  test("fails cleanly on a workflow version mismatch while leaving compute starts activated", async () => {
    const { calls, exit } = await cliRun({
      ...computeRun,
      functionSpec: specOf([...LAUNCHER, BIND_EXPORT, CONNECTOR_READBACK_EXPORT, WORKFLOW_QUERY_EXPORT]),
      setup: { ...computeRun.setup, connectors: expectedConnectors, workflows: expectedWorkflows },
      runAnswer: answeringAll({
        [`run workflows:workflow ${JSON.stringify({ workflow: "computeCheck" })}`]: workflowReply("computeCheck", {
          name: "jive-agentic-workflow-compute-check",
          version: "0.9.0",
        }),
      }),
    });
    expect(Exit.isFailure(exit)).toBe(true);
    expect(String(Exit.isFailure(exit) ? Cause.squash(exit.cause) : "")).toContain(
      "workflow computeCheck: expected jive-agentic-workflow-compute-check@0.10.0, got jive-agentic-workflow-compute-check@0.9.0",
    );
    expect(callsOf(calls, "run")).toContainEqual(ACTIVATION);
  });

  test("fails cleanly when a connector mount does not answer or a workflow is unregistered", async () => {
    const { exit } = await cliRun({
      ...CLI_RUN,
      functionSpec: specOf([BIND_EXPORT, WORKFLOW_QUERY_EXPORT]),
      setup: { ...CLI_RUN.setup, connectors: expectedConnectors, workflows: expectedWorkflows },
      runAnswer: answeringAll({
        [`run workflows:workflow ${JSON.stringify({ workflow: "commentAnswering" })}`]: "null",
      }),
      fails: ({ args }) => args.includes("computeDigitalOcean"),
    });
    expect(Exit.isFailure(exit)).toBe(true);
    const message = String(Exit.isFailure(exit) ? Cause.squash(exit.cause) : "");
    expect(message).toContain("connector computeDigitalOcean (digitalocean): connection:types did not answer");
    expect(message).toContain("workflow commentAnswering: not registered");
  });

  test("reads back legacy organizations via connectors:readback and workflows:budgets when setup lists none", async () => {
    const ok = await cliRun({
      ...CLI_RUN,
      functionSpec: specOf([BIND_EXPORT, CONNECTOR_READBACK_EXPORT, WORKFLOW_BUDGETS_EXPORT]),
      runAnswer: answeringAll({
        "run workflows:budgets {}": JSON.stringify([{ workflow: "review", budgets: { agents: 1, cpu: 1 } }]),
      }),
    });
    expect(Exit.isSuccess(ok.exit)).toBe(true);
    expect(ranNames(ok.calls).slice(-2)).toEqual(["connectors:readback", "workflows:budgets"]);

    const unregistered = await cliRun({
      ...CLI_RUN,
      functionSpec: specOf([BIND_EXPORT, CONNECTOR_READBACK_EXPORT, WORKFLOW_BUDGETS_EXPORT]),
      runAnswer: answeringAll({
        "run workflows:budgets {}": `[{"workflow":"review","budgets":null}]`,
      }),
    });
    expect(Exit.isFailure(unregistered.exit)).toBe(true);
    expect(String(Exit.isFailure(unregistered.exit) ? Cause.squash(unregistered.exit.cause) : "")).toContain("workflow review: not registered");
  });

  test("reads back compute launcher readiness after activation when the organization declares a launcher", async () => {
    const COMPUTE_READBACK_EXPORT = { identifier: "computeLauncher.js:readback", functionType: "Query", visibility: { kind: "internal" } };
    const expectedLauncher = {
      organization: "acme",
      mount: "computeDigitalOcean",
      module: "computeLauncher",
      maybeWorkerScopedPool: Option.some("jive-compute-test"),
    };
    const healthyComputeReadback = JSON.stringify({
      expected: { organization: "acme", mount: "computeDigitalOcean", module: "computeLauncher", workerScopedPool: "jive-compute-test" },
      preparation: { status: "present", organization: "acme", mount: "computeDigitalOcean", active: true, workerScopedPool: "jive-compute-test" },
      wake: { status: "scheduled", nameMatches: true, generationMatches: true, state: "pending" },
    });
    const ok = await cliRun({
      ...computeRun,
      functionSpec: specOf([...LAUNCHER, COMPUTE_READBACK_EXPORT, BIND_EXPORT, CONNECTOR_READBACK_EXPORT, WORKFLOW_QUERY_EXPORT]),
      setup: { ...computeRun.setup, connectors: expectedConnectors, workflows: expectedWorkflows, maybeComputeLauncher: Option.some(expectedLauncher) },
      runAnswer: answeringAll({ "run computeLauncher:readback {}": healthyComputeReadback }),
    });
    expect(Exit.isSuccess(ok.exit)).toBe(true);
    expect(ranNames(ok.calls)).toEqual([
      "connectors:serverEnvironment",
      "computeLauncher:prepare",
      "workflows:bindResources",
      "workflows:register",
      "computeLauncher:prepare",
      "connectors:readback",
      "workflows:workflow",
      "workflows:workflow",
      "computeLauncher:readback",
    ]);

    const inactive = await cliRun({
      ...computeRun,
      functionSpec: specOf([...LAUNCHER, COMPUTE_READBACK_EXPORT, BIND_EXPORT, CONNECTOR_READBACK_EXPORT, WORKFLOW_QUERY_EXPORT]),
      setup: { ...computeRun.setup, connectors: expectedConnectors, workflows: expectedWorkflows, maybeComputeLauncher: Option.some(expectedLauncher) },
      runAnswer: answeringAll({
        "run computeLauncher:readback {}": JSON.stringify({
          expected: { organization: "acme", mount: "computeDigitalOcean", module: "computeLauncher", workerScopedPool: "jive-compute-test" },
          preparation: { status: "present", organization: "acme", mount: "computeDigitalOcean", active: false, workerScopedPool: "jive-compute-test" },
          wake: { status: "scheduled", nameMatches: true, generationMatches: true, state: "pending" },
        }),
      }),
    });
    expect(Exit.isFailure(inactive.exit)).toBe(true);
    expect(String(Exit.isFailure(inactive.exit) ? Cause.squash(inactive.exit.cause) : "")).toContain("computePreparation is inactive");

    const deadWake = await cliRun({
      ...computeRun,
      functionSpec: specOf([...LAUNCHER, COMPUTE_READBACK_EXPORT, BIND_EXPORT, CONNECTOR_READBACK_EXPORT, WORKFLOW_QUERY_EXPORT]),
      setup: { ...computeRun.setup, connectors: expectedConnectors, workflows: expectedWorkflows, maybeComputeLauncher: Option.some(expectedLauncher) },
      runAnswer: answeringAll({
        "run computeLauncher:readback {}": JSON.stringify({
          expected: { organization: "acme", mount: "computeDigitalOcean", module: "computeLauncher", workerScopedPool: "jive-compute-test" },
          preparation: { status: "present", organization: "acme", mount: "computeDigitalOcean", active: true, workerScopedPool: "jive-compute-test" },
          wake: { status: "scheduled", nameMatches: true, generationMatches: true, state: "canceled" },
        }),
      }),
    });
    expect(Exit.isFailure(deadWake.exit)).toBe(true);
    expect(String(Exit.isFailure(deadWake.exit) ? Cause.squash(deadWake.exit.cause) : "")).toContain("recurring wake");

    const missingOrPublic = await cliRun({
      ...computeRun,
      functionSpec: specOf([
        ...LAUNCHER,
        { ...COMPUTE_READBACK_EXPORT, visibility: { kind: "public" } },
        BIND_EXPORT,
        CONNECTOR_READBACK_EXPORT,
        WORKFLOW_QUERY_EXPORT,
      ]),
      setup: { ...computeRun.setup, connectors: expectedConnectors, workflows: expectedWorkflows, maybeComputeLauncher: Option.some(expectedLauncher) },
      runAnswer: answeringAll(),
    });
    expect(Exit.isFailure(missingOrPublic.exit)).toBe(true);
    expect(String(Exit.isFailure(missingOrPublic.exit) ? Cause.squash(missingOrPublic.exit.cause) : "")).toContain(
      "Export computeLauncher:readback as an internal Query before reading back compute launcher readiness.",
    );
  });
});
