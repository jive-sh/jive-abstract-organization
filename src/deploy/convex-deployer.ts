import { Context, Data, Effect, pipe, Redacted } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { runCommand } from "./command"

export class DeployFailed extends Data.TaggedError("DeployFailed")<{ readonly url: string; readonly cause: unknown }> {
  override get message() {
    return `deploying to ${this.url} failed: ${String(this.cause)}`
  }
}

/** The organization's Convex server, and the key the push proves it may with. */
export type DeploymentTarget =
  | { readonly hosting: "managed"; readonly url: string; readonly deployKey: Redacted.Redacted<string> }
  | { readonly hosting: "selfHosted"; readonly url: string; readonly adminKey: Redacted.Redacted<string> }

/** Pushes the organization's Convex app to its deployment, then registers its workflows there (`workflows:register`). */
export interface IConvexDeployer {
  deploy(target: DeploymentTarget): Effect.fn.Return<void, DeployFailed>
}

export class ConvexDeployer extends Context.Service<ConvexDeployer, IConvexDeployer>()("ConvexDeployer") {}

/**
 * Deploys with the package's own `convex` CLI. The CLI gets only the variables naming the target, plus `PATH` and
 * `HOME`, so a `CONVEX_*` variable of the job never redirects it.
 */
export class ConvexCliDeployer implements IConvexDeployer {
  constructor(
    private readonly input: {
      readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]
      readonly convex: string
      readonly cwd: string
      readonly base: { readonly PATH: string; readonly HOME: string }
    },
  ) {}

  *deploy(target: DeploymentTarget) {
    // An empty CONVEX_DEPLOYMENT keeps a checkout's `.env.local` (which `convex dev` writes) from choosing the
    // deployment: the CLI loads that file without overriding variables already set.
    const env: Record<string, string> =
      target.hosting === "managed"
        ? { ...this.input.base, CONVEX_DEPLOYMENT: "", CONVEX_DEPLOY_KEY: Redacted.value(target.deployKey) }
        : { ...this.input.base, CONVEX_DEPLOYMENT: "", CONVEX_SELF_HOSTED_URL: target.url, CONVEX_SELF_HOSTED_ADMIN_KEY: Redacted.value(target.adminKey) }
    const convex = (args: ReadonlyArray<string>) => runCommand({ spawner: this.input.spawner, command: this.input.convex, args, cwd: this.input.cwd, env, stdoutMayBeShown: false })
    yield* pipe(
      convex(["deploy", "--yes", "--typecheck", "disable"]),
      Effect.andThen(convex(["run", "workflows:register", "{}"])),
      Effect.mapError((cause) => new DeployFailed({ url: target.url, cause })),
    )
  }
}
