import { Context, Data, Effect, Option, pipe, Redacted, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { runCommand } from "./command";
import type { DeploymentTarget } from "./convex-deployer";

export class ProvisionFailed extends Data.TaggedError("ProvisionFailed")<{ readonly organization: string; readonly cause: unknown }> {
  override get message() {
    return `could not obtain a deploy credential for the organization ${this.organization}: ${String(this.cause)}`;
  }
}

/**
 * Obtains the deploy target and credential for the organization's Convex server directly from the organization's own
 * server via `jive org <organization> issue backend-host.server deploy --instance <organization>` (or from self-hosted
 * / pre-supplied deploy credentials) — never contacting `@jive-sh/server`.
 */
export interface IDeploymentProvisioner {
  provision(organization: string): Effect.fn.Return<DeploymentTarget, ProvisionFailed>;
}

export class DeploymentProvisioner extends Context.Service<DeploymentProvisioner, IDeploymentProvisioner>()("DeploymentProvisioner") {}

/** What `jive org <organization> issue backend-host.server deploy --instance <organization>` prints on stdout. */
const IssueAnswer = Schema.Struct({
  status: Schema.Literal("issued"),
  variables: Schema.Struct({
    CONVEX_DEPLOY_KEY: Schema.NonEmptyString,
  }),
});

const decodeIssueAnswer = Schema.decodeUnknownEffect(Schema.fromJsonString(IssueAnswer));

/**
 * The commands that make a GitHub Actions runner hide the key in the rest of the job's log, printed before any other
 * program gets it. Nothing outside GitHub Actions, where the line itself would print the key.
 */
export const maskCommands = (input: { readonly secret: string; readonly inGitHubActions: boolean }): ReadonlyArray<string> =>
  input.inGitHubActions
    ? input.secret
        .split(/\r?\n/)
        .filter((line) => line !== "")
        .map((line) => `::add-mask::${line.replaceAll("%", "%25")}`)
    : [];

/** The jive CLI package used to call `jive org` when `JIVE_BIN` is not explicitly provided. */
export const JIVE_CLI_PACKAGE = "@jive-sh/jive";

/**
 * Requests a short-lived Convex deploy key directly from the organization's own server via
 * `jive org <organization> issue backend-host.server deploy --instance <organization>`, or uses self-hosted /
 * pre-supplied deploy credentials when present. Makes zero calls to `@jive-sh/server`.
 */
export class JiveOrgDeploymentProvisioner implements IDeploymentProvisioner {
  constructor(
    private readonly input: {
      readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
      readonly cwd: string;
      readonly env: Readonly<Record<string, string>>;
      readonly maybeUrl: Option.Option<string>;
      readonly maybeSelfHostedAdminKey: Option.Option<string>;
      readonly maybeDeployKey: Option.Option<string>;
      readonly maybeJiveBin: Option.Option<string>;
      /** Whether this is a GitHub Actions job, whose runner hides what it is told to mask. */
      readonly inGitHubActions: boolean;
    },
  ) {}

  *provision(organization: string) {
    const maybeUrl = pipe(
      this.input.maybeUrl,
      Option.map((url) => url.trim()),
      Option.filter((url) => url !== ""),
    );
    if (Option.isNone(maybeUrl)) {
      return yield* Effect.fail(
        new ProvisionFailed({
          organization,
          cause: "no organization server URL is configured (set JIVE_ORGANIZATION_URL, jive.organization.url, or CONVEX_SELF_HOSTED_URL)",
        }),
      );
    }
    const url = maybeUrl.value;

    const maskSecret = (secret: string) =>
      Effect.sync(() => {
        for (const line of maskCommands({ secret, inGitHubActions: this.input.inGitHubActions })) {
          process.stdout.write(`${line}\n`);
        }
      });

    if (Option.isSome(this.input.maybeSelfHostedAdminKey)) {
      const adminKey = this.input.maybeSelfHostedAdminKey.value;
      yield* maskSecret(adminKey);
      return { hosting: "selfHosted", url, adminKey: Redacted.make(adminKey) } satisfies DeploymentTarget;
    }

    if (Option.isSome(this.input.maybeDeployKey)) {
      const deployKey = this.input.maybeDeployKey.value;
      yield* maskSecret(deployKey);
      return { hosting: "managed", url, deployKey: Redacted.make(deployKey) } satisfies DeploymentTarget;
    }

    const command = Option.isSome(this.input.maybeJiveBin) ? this.input.maybeJiveBin.value : "bun";
    const prefixArgs = Option.isSome(this.input.maybeJiveBin) ? [] : ["x", JIVE_CLI_PACKAGE];
    const answer = yield* pipe(
      runCommand({
        spawner: this.input.spawner,
        command,
        args: [...prefixArgs, "org", organization, "issue", "backend-host.server", "deploy", "--instance", organization],
        cwd: this.input.cwd,
        env: { ...this.input.env, JIVE_ORGANIZATION_URL: url },
        stdoutMayBeShown: false,
        maybeStdin: Option.none(),
      }),
      Effect.mapError((cause) => new ProvisionFailed({ organization, cause })),
      // The answer holds the key, so a decoding failure never repeats it.
      Effect.flatMap((result) =>
        Effect.mapError(
          decodeIssueAnswer(result.stdout.trim()),
          () => new ProvisionFailed({ organization, cause: "its answer is not in the shape this deploy reads" }),
        ),
      ),
    );
    const deployKey = answer.variables.CONVEX_DEPLOY_KEY;
    yield* maskSecret(deployKey);
    return { hosting: "managed", url, deployKey: Redacted.make(deployKey) } satisfies DeploymentTarget;
  }
}
