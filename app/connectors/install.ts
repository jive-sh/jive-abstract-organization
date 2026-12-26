import { ConvexError, v } from "convex/values"
import { Array, Option, Record, Result } from "effect"
import { checkConnectionMoveSources } from "./connection-moves"
import type { InstalledConnector } from "./inventory"

/**
 * The environment variables an organization's `convex.config.ts` declares for its connectors
 * (`defineApp({ env: connectorAppEnv })`), the same ones Jive's server declares for the same components. All are
 * optional, so a push succeeds before the deployment has them; unset, a connector refuses what needs one (with no
 * `CONNECTION_KEY`, nothing is sealed or opened). The organization's deploy sets `CONNECTION_KEY` and
 * `WORKER_REPORT_URL` itself.
 */
export const connectorAppEnv = {
  /** The key every connector seals its connections under, `<version>:<base64 of 32 bytes>`, this server's own. */
  CONNECTION_KEY: v.optional(v.string()),
  /** Where a compute connector's workers post their result: this server's own worker report route. */
  WORKER_REPORT_URL: v.optional(v.string()),
  /** Unset, the npm connector acts on https://registry.npmjs.org; tests point it at a fake registry. */
  NPM_REGISTRY_URL: v.optional(v.string()),
  CONVEX_OAUTH_CLIENT_ID: v.optional(v.string()),
  CONVEX_OAUTH_CLIENT_SECRET: v.optional(v.string()),
  CONVEX_OAUTH_REDIRECT_URI: v.optional(v.string()),
  JIRA_OAUTH_CLIENT_ID: v.optional(v.string()),
  JIRA_OAUTH_CLIENT_SECRET: v.optional(v.string()),
  JIRA_OAUTH_REDIRECT_URI: v.optional(v.string()),
}

/** One connector's component, as `convex.config.ts` imports it. */
export interface ConnectorMount<Component> {
  readonly component: Component
  /** The environment the component gets besides `CONNECTION_KEY`: `{}` when it takes none. */
  readonly env: Readonly<Record<string, unknown>>
}

/**
 * Installs each connector the organization lists in `installed` (its `installed.ts`, the list `connectorFunctions` is
 * given) under its mount name, giving every one this server's own `CONNECTION_KEY`, so each connection is sealed under
 * this organization's key and no other server's. `components` holds each mount's component, which the config imports
 * itself: Convex's CLI finds a component only where the app's config imports it. A mount listed in one and not the
 * other, or listed twice, is refused, so the components and the functions over them never disagree.
 */
export const installConnectors = <const Mounts extends Readonly<Record<string, ConnectorMount<unknown>>>>(input: {
  readonly app: {
    use(component: NoInfer<Mounts[keyof Mounts]["component"]>, options: { readonly name: string; readonly env: Record<string, unknown> }): unknown
    readonly env: { readonly CONNECTION_KEY: unknown }
  }
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Mounts
}): void => {
  const listed = input.installed.map((connector) => connector.mount)
  const twice = [...new Set(listed.filter((mount, index) => listed.indexOf(mount) !== index))]
  if (twice.length > 0) throw new ConvexError({ tag: "ConnectorListedTwice", message: `the organization lists the connector ${twice.join(", ")} more than once` })
  const given = new Map<string, Mounts[keyof Mounts]>()
  for (const mount in input.components) given.set(mount, input.components[mount])
  const [mounted, unmounted] = Array.partition(listed, (mount) =>
    Option.match(Option.fromUndefinedOr(given.get(mount)), {
      onNone: () => Result.fail(mount),
      onSome: ({ component, env }) => Result.succeed({ mount, component, env }),
    }))
  const unlisted = [...given.keys()].filter((mount) => !listed.includes(mount))
  if (unmounted.length > 0 || unlisted.length > 0) {
    throw new ConvexError({
      tag: "ConnectorListsDiffer",
      message: `installed.ts and convex.config.ts list different connectors: ${[...unmounted.map((mount) => `${mount} has no component`), ...unlisted.map((mount) => `${mount} is not in installed.ts`)].join("; ")}`,
    })
  }
  const moveProblems = checkConnectionMoveSources(input.installed)
  if (moveProblems.length > 0) throw new ConvexError({ tag: "ConnectionMoveSourcesInvalid", message: `installed.ts names connectors to replace wrongly: ${moveProblems.join("; ")}` })
  for (const { mount, component, env } of mounted) {
    if (Record.has(env, "CONNECTION_KEY")) {
      throw new ConvexError({ tag: "ConnectionKeyOverridden", message: `${mount} names its own CONNECTION_KEY; every connector seals under the server's` })
    }
    input.app.use(component, { name: mount, env: { ...env, CONNECTION_KEY: input.app.env.CONNECTION_KEY } })
  }
}
