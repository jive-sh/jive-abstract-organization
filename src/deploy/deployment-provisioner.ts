import { Context, Data, Effect, Option, pipe, Redacted, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { runCommand } from "./command";
import type { DeploymentTarget } from "./convex-deployer";

export class ProvisionFailed extends Data.TaggedError("ProvisionFailed")<{ readonly organization: string; readonly cause: unknown }> {
  override get message() {
    return `Jive could not hand over the Convex server of the organization ${this.organization}: ${String(this.cause)}`;
  }
}

/**
 * Gets the deploy job the organization's Convex server and the key that deploys to it, from `@jive-sh/server`, which
 * holds both: a managed server's deploy key, or a self-hosted server's admin key.
 */
export interface IDeploymentProvisioner {
  provision(organization: string): Effect.fn.Return<DeploymentTarget, ProvisionFailed>;
}

export class DeploymentProvisioner extends Context.Service<DeploymentProvisioner, IDeploymentProvisioner>()("DeploymentProvisioner") {}

/** What `jive provision convex-deployment <organization>` prints on stdout. */
const ProvisionAnswer = Schema.Union([
  Schema.Struct({ hosting: Schema.Literal("managed"), url: Schema.String, deployKey: Schema.String }),
  Schema.Struct({ hosting: Schema.Literal("selfHosted"), url: Schema.String, adminKey: Schema.String }),
]);

const decodeAnswer = Schema.decodeUnknownEffect(Schema.fromJsonString(ProvisionAnswer));

/**
 * The commands that make a GitHub Actions runner hide the key in the rest of the job's log, printed before any other
 * program gets it. Nothing outside GitHub Actions, where the line itself would print the key.
 */
export const maskCommands = (input: { readonly secret: string; readonly inGitHubActions: boolean }): ReadonlyArray<string> =>
  input.inGitHubActions
    ? input.secret
        .split(/\r\n|\r|\n/)
        .filter((line) => line !== "")
        .map((line) => `::add-mask::${line.replaceAll("%", "%25")}`)
    : [];

/** The jive CLI the deploy runs, by exact version so a release of jive never changes a deploy by itself. */
export const JIVE_CLI_PACKAGE = "@jive-sh/jive@0.15.1";

/**
 * @deprecated Transitional fallback provisioner for pre-cutover organizations whose server does not yet expose
 * OIDC-gated `/ci/deploy/*` endpoints or `ORGANIZATION_DEPLOY_KEY`. Scheduled for removal once `jive-sh/server#13`
 * rolls out one-time bootstrap pushes and every organization deploys keylessly via `OrgServerDeployer`.
 *
 * Signs the deploy job in with its GitHub Actions ID token (`jive login --cicd`), then asks for the organization's
 * server (`jive provision convex-deployment <organization>`), through the jive CLI run by `bun x`.
 */
export class JiveCliDeploymentProvisioner implements IDeploymentProvisioner {
  constructor(
    private readonly input: {
      readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
      readonly cwd: string;
      readonly env: Readonly<Record<string, string>>;
      /** Whether this is a GitHub Actions job, whose runner hides what it is told to mask. */
      readonly inGitHubActions: boolean;
    },
  ) {}

  *provision(organization: string) {
    const jive = (args: ReadonlyArray<string>) =>
      runCommand({
        spawner: this.input.spawner,
        command: "bun",
        args: ["x", JIVE_CLI_PACKAGE, ...args],
        cwd: this.input.cwd,
        env: this.input.env,
        stdoutMayBeShown: false,
        maybeStdin: Option.none(),
      });
    const answer = yield* pipe(
      jive(["login", "--cicd"]),
      Effect.andThen(jive(["provision", "convex-deployment", organization])),
      Effect.mapError((cause) => new ProvisionFailed({ organization, cause })),
      // The answer holds the key, so a decoding failure never repeats it.
      Effect.flatMap((result) =>
        Effect.mapError(
          decodeAnswer(result.stdout.trim()),
          () => new ProvisionFailed({ organization, cause: "its answer is not in the shape this deploy reads" }),
        ),
      ),
    );
    for (const line of maskCommands({
      secret: answer.hosting === "managed" ? answer.deployKey : answer.adminKey,
      inGitHubActions: this.input.inGitHubActions,
    })) {
      yield* Effect.sync(() => process.stdout.write(`${line}\n`));
    }
    const target: DeploymentTarget =
      answer.hosting === "managed"
        ? { hosting: "managed", url: answer.url, deployKey: Redacted.make(answer.deployKey) }
        : { hosting: "selfHosted", url: answer.url, adminKey: Redacted.make(answer.adminKey) };
    return target;
  }
}
