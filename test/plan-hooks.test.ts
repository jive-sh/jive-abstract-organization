import { describe, expect, test } from "bun:test";
import { Effect, Exit, Layer, Option, Schema, pipe } from "effect";
import {
  BuildPlan,
  DeployPlan,
  PACKAGE_SCHEMA_REF,
  renderPackageSchema,
  UnifiedDeployPlan,
  type CicdConfig,
  type PipelineContext,
} from "jive-abstract-library";
import { deployPlan, unifiedDeployPlan } from "../src/deploy/hooks";
import { decodeOrganizationManifest, decodePackageJson, PackageJsonSchema } from "../src/deploy/manifest";
import { NoConvexServer, OrganizationDirectory, type IOrganizationDirectory } from "../src/deploy/organization-directory";
import {
  computeBuildPlan,
  decodeOptionalPipelineContext,
  decodePipelineContext,
  encodeBuildPlan,
  encodeDeployPlan,
  encodeUnifiedDeployPlan,
  requiredSecretsForDeployTask,
  selectDeployEnvironments,
  validateBuildTarget,
} from "../src/deploy/plan";

const decodeBuildPlanStrict = Schema.decodeUnknownSync(BuildPlan, { onExcessProperty: "error" });
const decodeDeployPlanStrict = Schema.decodeUnknownSync(DeployPlan, { onExcessProperty: "error" });
const decodeUnifiedDeployPlanStrict = Schema.decodeUnknownSync(UnifiedDeployPlan, { onExcessProperty: "error" });

const MAIN_COMMIT: PipelineContext = {
  provider: "Github",
  repository: { owner: "acme-gh", name: "organization" },
  sourceBranch: "main",
  sourceCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
  event: { type: "COMMIT" },
};

const MAIN_DISPATCH: PipelineContext = { ...MAIN_COMMIT, event: { type: "DIRECT_WORKFLOW_RUN" } };
const FEATURE_COMMIT: PipelineContext = { ...MAIN_COMMIT, sourceBranch: "verify/build-plan-aot" };
const FEATURE_DISPATCH: PipelineContext = { ...FEATURE_COMMIT, event: { type: "DIRECT_WORKFLOW_RUN" } };
const PULL_REQUEST: PipelineContext = {
  ...MAIN_COMMIT,
  sourceBranch: "feature/work",
  event: { type: "PULL_REQUEST", id: "17", destinationBranch: "main" },
};

const BASE_PACKAGE_JSON = {
  $schema: "./package.schema.json",
  name: "acme-organization",
  version: "0.1.0",
  license: "MIT",
  private: true,
  type: "module",
  scripts: {
    "jive:cicd:build:plan": "jive-organization cicd build-plan",
    "jive:cicd:build": "jive-organization cicd build",
    "jive:cicd:audit": "jive-organization cicd audit",
    "jive:cicd:deploy:plan": "jive-organization cicd deploy-plan",
    "jive:cicd:upload-artifacts": "jive-organization cicd upload-artifacts",
    "jive:cicd:deploy": "jive-organization cicd deploy",
  },
  jive: {
    organization: { name: "acme" },
  },
};

const LEGACY_CICD: CicdConfig = {
  deploy: {
    verb: "Ship",
    branches: {
      main: ["Staging", "Production"],
    },
    previews: true,
    sequentially: false,
  },
  runsOnPullRequests: true,
  runsOn: { group: "jive-runners", labels: ["linux-x64"] },
  requiredSecrets: ["NPM_TOKEN"],
};

const fakeDirectory = (servers: ReadonlyMap<string, string>) => {
  const lookups: Array<string> = [];
  const directory: IOrganizationDirectory = {
    *convexServerUrl(organization: string) {
      lookups.push(organization);
      const maybeUrl = Option.fromUndefinedOr(servers.get(organization));
      if (Option.isNone(maybeUrl)) {
        return yield* Effect.fail(new NoConvexServer({ organization, cause: "none is recorded" }));
      }
      return maybeUrl.value;
    },
  };
  return { lookups, layer: Layer.succeed(OrganizationDirectory, directory) };
};

describe("PackageJsonSchema", () => {
  test("accepts the migrated template package.json without jive.cicd or jive:cicd:get-config", async () => {
    const templateText = await Bun.file(new URL("../src/template/package.json", import.meta.url)).text();
    const decoded = await Effect.runPromise(decodePackageJson(templateText));
    expect(Option.isNone(decoded.jive.cicd)).toBe(true);
    expect(decoded.jive.organization.name).toBe("example-jive-organization");
    expect(Option.fromUndefinedOr(decoded.scripts["jive:cicd:build:plan"])).toEqual(Option.some("jive-organization cicd build-plan"));
  });

  test("accepts a legacy manifest with jive:cicd:get-config and jive.cicd", async () => {
    const legacy = {
      ...BASE_PACKAGE_JSON,
      scripts: {
        "jive:cicd:get-config": "jive-organization cicd get-config",
        "jive:cicd:build": "jive-organization cicd build",
        "jive:cicd:audit": "jive-organization cicd audit",
        "jive:cicd:deploy:plan": "jive-organization cicd deploy-plan",
        "jive:cicd:upload-artifacts": "jive-organization cicd upload-artifacts",
        "jive:cicd:deploy": "jive-organization cicd deploy",
      },
      jive: { cicd: LEGACY_CICD, organization: { name: "acme" } },
    };
    const decoded = await Effect.runPromise(decodePackageJson(JSON.stringify(legacy)));
    expect(Option.isSome(decoded.jive.cicd)).toBe(true);
  });

  test("rejects a legacy manifest missing jive.cicd when jive:cicd:build:plan is absent", async () => {
    const missingCicd = {
      ...BASE_PACKAGE_JSON,
      scripts: {
        "jive:cicd:get-config": "jive-organization cicd get-config",
        "jive:cicd:build": "jive-organization cicd build",
        "jive:cicd:audit": "jive-organization cicd audit",
        "jive:cicd:deploy:plan": "jive-organization cicd deploy-plan",
        "jive:cicd:upload-artifacts": "jive-organization cicd upload-artifacts",
        "jive:cicd:deploy": "jive-organization cicd deploy",
      },
    };
    const exit = await Effect.runPromiseExit(decodePackageJson(JSON.stringify(missingCicd)));
    expect(Exit.isFailure(exit)).toBe(true);
  });

  test("rejects an empty organization name", async () => {
    const exit = await Effect.runPromiseExit(decodePackageJson(JSON.stringify({ ...BASE_PACKAGE_JSON, jive: { organization: { name: "" } } })));
    expect(Exit.isFailure(exit)).toBe(true);
  });

  test("requires exact $schema literal and renders valid Draft-07 package.schema.json", async () => {
    const wrongSchemaExit = await Effect.runPromiseExit(decodePackageJson(JSON.stringify({ ...BASE_PACKAGE_JSON, $schema: "./other.schema.json" })));
    expect(Exit.isFailure(wrongSchemaExit)).toBe(true);

    const rendered = renderPackageSchema(PackageJsonSchema);
    const parsed = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          $schema: Schema.String,
          additionalProperties: Schema.Boolean,
          properties: Schema.Record(Schema.String, Schema.Unknown),
        }),
      ),
    )(rendered);
    expect(parsed.$schema).toBe("http://json-schema.org/draft-07/schema#");
    expect(parsed.additionalProperties).toBe(true);
    expect(JSON.stringify(parsed.properties["$schema"])).toContain(PACKAGE_SCHEMA_REF);
    expect(rendered).toContain('"organization"');
  });
});

describe("computeBuildPlan", () => {
  test("emits a strict BuildPlan with only the base task for migrated manifests", async () => {
    const packageJson = await Effect.runPromise(decodePackageJson(JSON.stringify(BASE_PACKAGE_JSON)));
    for (const maybeContext of [Option.none(), Option.some(MAIN_COMMIT), Option.some(PULL_REQUEST)]) {
      const plan = computeBuildPlan({ packageJson, maybeContext });
      const encoded = await Effect.runPromise(encodeBuildPlan(plan));
      expect(decodeBuildPlanStrict(encoded)).toEqual({
        tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
        ordering: "parallel",
      });
    }
  });

  test("preserves legacy jive.cicd runsOn and skips PRs when runsOnPullRequests is false", async () => {
    const packageJson = await Effect.runPromise(
      decodePackageJson(
        JSON.stringify({
          ...BASE_PACKAGE_JSON,
          jive: { cicd: { ...LEGACY_CICD, runsOnPullRequests: false }, organization: { name: "acme" } },
        }),
      ),
    );
    const commitEncoded = await Effect.runPromise(encodeBuildPlan(computeBuildPlan({ packageJson, maybeContext: Option.some(MAIN_COMMIT) })));
    expect(decodeBuildPlanStrict(commitEncoded)).toEqual({
      tasks: [{ id: "base", runsOn: { group: "jive-runners", labels: ["linux-x64"] }, requiredSecrets: [] }],
      ordering: "parallel",
    });

    const prEncoded = await Effect.runPromise(encodeBuildPlan(computeBuildPlan({ packageJson, maybeContext: Option.some(PULL_REQUEST) })));
    expect(decodeBuildPlanStrict(prEncoded)).toEqual({ tasks: [], ordering: "parallel" });
  });
});

describe("unifiedDeployPlan & legacy deployPlan", () => {
  test("migrated manifest deploys Production on main (COMMIT and DIRECT_WORKFLOW_RUN) with exact deduped connect secrets", async () => {
    const manifest = await Effect.runPromise(
      decodeOrganizationManifest(
        JSON.stringify({
          jive: {
            organization: {
              name: "acme",
              connect: [
                { mount: "packageRegistryNpm", variable: "NPM_TOKEN", reach: ["*"] },
                { mount: "otherRegistry", variable: "NPM_TOKEN", reach: ["*"] },
                { mount: "customConnector", variable: "CUSTOM_SECRET", reach: ["*"] },
              ],
            },
          },
        }),
      ),
    );
    for (const context of [MAIN_COMMIT, MAIN_DISPATCH]) {
      const dir = fakeDirectory(new Map([["acme", "https://happy-otter-123.convex.cloud"]]));
      const plan = await Effect.runPromise(
        pipe(
          Effect.gen(() => unifiedDeployPlan({ manifest, context })),
          Effect.provide(dir.layer),
        ),
      );
      const encoded = await Effect.runPromise(encodeUnifiedDeployPlan(plan));
      expect(decodeUnifiedDeployPlanStrict(encoded)).toEqual({
        tasks: [
          {
            name: "Deploy to Production",
            environment: "Production",
            url: "https://happy-otter-123.convex.cloud",
            runsOn: "ubuntu-latest",
            requiredSecrets: ["NPM_TOKEN", "CUSTOM_SECRET"],
          },
        ],
        ordering: "sequential",
      });
      expect(dir.lookups).toEqual(["acme"]);
    }
  });

  test("migrated manifest emits empty tasks on non-deploying runs without contacting OrganizationDirectory", async () => {
    const manifest = await Effect.runPromise(decodeOrganizationManifest(JSON.stringify({ jive: { organization: { name: "acme" } } })));
    for (const context of [FEATURE_COMMIT, FEATURE_DISPATCH, PULL_REQUEST]) {
      const dir = fakeDirectory(new Map());
      const plan = await Effect.runPromise(
        pipe(
          Effect.gen(() => unifiedDeployPlan({ manifest, context })),
          Effect.provide(dir.layer),
        ),
      );
      const encoded = await Effect.runPromise(encodeUnifiedDeployPlan(plan));
      expect(decodeUnifiedDeployPlanStrict(encoded)).toEqual({ tasks: [], ordering: "sequential" });
      expect(dir.lookups).toEqual([]);
    }
  });

  test("legacy manifest honors jive.cicd branches, previews, verb, runsOn, ordering, and requiredSecrets", async () => {
    const manifest = await Effect.runPromise(
      decodeOrganizationManifest(
        JSON.stringify({
          jive: {
            cicd: LEGACY_CICD,
            organization: {
              name: "acme",
              connect: [{ mount: "custom", variable: "EXTRA_SECRET", reach: ["*"] }],
            },
          },
        }),
      ),
    );
    expect(requiredSecretsForDeployTask(manifest)).toEqual(["NPM_TOKEN", "EXTRA_SECRET"]);
    expect(selectDeployEnvironments(manifest.jive.cicd, PULL_REQUEST)).toEqual(["Preview"]);
    expect(selectDeployEnvironments(manifest.jive.cicd, FEATURE_DISPATCH)).toEqual(["Preview"]);
    expect(selectDeployEnvironments(manifest.jive.cicd, FEATURE_COMMIT)).toEqual([]);

    const dir = fakeDirectory(new Map([["acme", "https://happy-otter-123.convex.cloud"]]));
    const plan = await Effect.runPromise(
      pipe(
        Effect.gen(() => unifiedDeployPlan({ manifest, context: MAIN_COMMIT })),
        Effect.provide(dir.layer),
      ),
    );
    const encoded = await Effect.runPromise(encodeUnifiedDeployPlan(plan));
    expect(decodeUnifiedDeployPlanStrict(encoded)).toEqual({
      tasks: [
        {
          name: "Ship Staging",
          environment: "Staging",
          url: "https://happy-otter-123.convex.cloud",
          runsOn: { group: "jive-runners", labels: ["linux-x64"] },
          requiredSecrets: ["NPM_TOKEN", "EXTRA_SECRET"],
        },
        {
          name: "Ship Production",
          environment: "Production",
          url: "https://happy-otter-123.convex.cloud",
          runsOn: { group: "jive-runners", labels: ["linux-x64"] },
          requiredSecrets: ["NPM_TOKEN", "EXTRA_SECRET"],
        },
      ],
      ordering: "parallel",
    });
    expect(dir.lookups).toEqual(["acme"]);
  });

  test("legacy deployPlan encodes strictly with DeployPlan", async () => {
    const dir = fakeDirectory(new Map([["acme", "https://happy-otter-123.convex.cloud"]]));
    const plan = await Effect.runPromise(
      pipe(
        Effect.gen(() => deployPlan("acme")),
        Effect.provide(dir.layer),
      ),
    );
    const encoded = await Effect.runPromise(encodeDeployPlan(plan));
    expect(decodeDeployPlanStrict(encoded)).toEqual({ deploy: true, url: "https://happy-otter-123.convex.cloud" });
  });
});

describe("validateBuildTarget & pipeline context decoders", () => {
  test("accepts unset, blank, and base targets, and rejects platform and unknown targets", async () => {
    for (const maybeTarget of [Option.none(), Option.some(""), Option.some("  "), Option.some("base"), Option.some(" base ")]) {
      expect(Exit.isSuccess(await Effect.runPromiseExit(validateBuildTarget(maybeTarget)))).toBe(true);
    }
    for (const target of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "windows-x64", "unknown"]) {
      const exit = await Effect.runPromiseExit(validateBuildTarget(Option.some(target)));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(Exit.isFailure(exit) ? exit.cause : "")).toContain(`Unknown JIVE_BUILD_TARGET "${target}". Expected "base".`);
    }
  });

  test("decodes valid optional and required pipeline contexts and rejects malformed or missing ones", async () => {
    expect(await Effect.runPromise(decodeOptionalPipelineContext(Option.none(), "build-plan"))).toEqual(Option.none());
    expect(await Effect.runPromise(decodeOptionalPipelineContext(Option.some("  "), "build-plan"))).toEqual(Option.none());
    expect(await Effect.runPromise(decodePipelineContext(Option.some(JSON.stringify(MAIN_COMMIT)), "deploy-plan"))).toEqual(MAIN_COMMIT);

    const missing = await Effect.runPromiseExit(decodePipelineContext(Option.none(), "deploy-plan"));
    expect(Exit.isFailure(missing)).toBe(true);
    const malformed = await Effect.runPromiseExit(decodeOptionalPipelineContext(Option.some('{"provider":"Unknown"}'), "build-plan"));
    expect(Exit.isFailure(malformed)).toBe(true);
  });
});
