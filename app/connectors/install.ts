import { ConvexError, v, type VOptional, type VString } from "convex/values";
import { Array, Option, Record, Result } from "effect";
import { checkConnectionMoveSources } from "./connection-moves";
import type { InstalledConnector } from "./inventory";

const CONNECTION_KEY = "CONNECTION_KEY";
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

type OptionalStringValidator = VOptional<VString<string, "required">>;

/**
 * The part of a connector package's `package.json` that names its component's environment variables
 * (`jive.connector.environment`, written by `jive-abstract-connector`).
 */
export interface ConnectorEnvManifest {
  readonly jive: {
    readonly connector: {
      readonly environment: ReadonlyArray<string>;
    };
  };
}

/**
 * The `env` map `connectorAppEnv` builds for `defineApp({ env: connectorAppEnv(components) })`: always
 * `CONNECTION_KEY` plus every non-overridden variable declared by the installed connectors' manifests, all optional.
 */
export type ConnectorAppEnv = {
  readonly CONNECTION_KEY: OptionalStringValidator;
  readonly [variable: string]: OptionalStringValidator;
};

/** One connector's component, as `convex.config.ts` imports it. */
export interface ConnectorMount<Component> {
  readonly component: Component;
  /** The connector package's manifest (`import githubManifest from "jive-connector-github/package.json"`). */
  readonly manifest: ConnectorEnvManifest;
  /**
   * Static overrides for variables declared in `manifest.jive.connector.environment` besides `CONNECTION_KEY` (such as
   * `{ REQUIRE_ACCOUNT_ACTIVATION: "true" }`), or `{}` when every declared variable comes from `app.env`.
   */
  readonly env: Readonly<Record<string, unknown>>;
}

const declaredVariablesOf = (mount: string, manifest: ConnectorEnvManifest): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const declared: Array<string> = [];
  for (const variable of manifest.jive.connector.environment) {
    if (!VARIABLE_NAME.test(variable)) {
      throw new ConvexError({
        tag: "ConnectorManifestInvalid",
        message: `${mount} declares invalid environment variable name ${JSON.stringify(variable)}`,
      });
    }
    if (seen.has(variable)) continue;
    seen.add(variable);
    declared.push(variable);
  }
  return declared;
};

/**
 * The environment variables an organization's `convex.config.ts` declares for its connectors
 * (`defineApp({ env: connectorAppEnv(components) })`), derived from each connector's `jive.connector.environment`
 * manifest plus the organization's own `CONNECTION_KEY`. All are optional, so a push succeeds before the deployment has
 * them; unset, a connector refuses what needs one (with no `CONNECTION_KEY`, nothing is sealed or opened). Variables
 * supplied statically in a connector's `env` override are omitted unless another connector reads them from `app.env`.
 */
export const connectorAppEnv = (components: Readonly<Record<string, Pick<ConnectorMount<unknown>, "manifest" | "env">>>): ConnectorAppEnv => {
  const declared: Record<string, OptionalStringValidator> = {};
  for (const [mount, { manifest, env }] of Object.entries(components)) {
    for (const variable of declaredVariablesOf(mount, manifest)) {
      if (variable === CONNECTION_KEY || Record.has(env, variable)) continue;
      declared[variable] = v.optional(v.string());
    }
  }
  return { ...declared, [CONNECTION_KEY]: v.optional(v.string()) };
};

/**
 * Installs each connector the organization lists in `installed` (its `installed.ts`, the list `connectorFunctions` is
 * given) under its mount name, giving every one this server's own `CONNECTION_KEY` and only the environment variables
 * its own manifest declares (statically overridden from `env`, or wired by reference from `app.env`). `components`
 * holds each mount's component and manifest, which `convex.config.ts` imports itself: Convex's CLI finds a component
 * only where the app's config imports it. A mount listed in one and not the other, listed twice, overriding
 * `CONNECTION_KEY`, or naming an undeclared environment variable is refused before anything is installed.
 */
export const installConnectors = <const Mounts extends Readonly<Record<string, ConnectorMount<unknown>>>>(input: {
  readonly app: {
    use(component: NoInfer<Mounts[keyof Mounts]["component"]>, options: { readonly name: string; readonly env: Record<string, unknown> }): unknown;
    readonly env: Readonly<Record<string, unknown>>;
  };
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly components: Mounts;
}): void => {
  const listed = input.installed.map((connector) => connector.mount);
  const twice = [...new Set(listed.filter((mount, index) => listed.indexOf(mount) !== index))];
  if (twice.length > 0)
    throw new ConvexError({ tag: "ConnectorListedTwice", message: `the organization lists the connector ${twice.join(", ")} more than once` });
  const given = new Map<string, Mounts[keyof Mounts]>();
  for (const mount in input.components) given.set(mount, input.components[mount]);
  const [mounted, unmounted] = Array.partition(listed, (mount) =>
    Option.match(Option.fromUndefinedOr(given.get(mount)), {
      onNone: () => Result.fail(mount),
      onSome: ({ component, manifest, env }) => Result.succeed({ mount, component, manifest, env }),
    }),
  );
  const unlisted = [...given.keys()].filter((mount) => !listed.includes(mount));
  if (unmounted.length > 0 || unlisted.length > 0) {
    throw new ConvexError({
      tag: "ConnectorListsDiffer",
      message: `installed.ts and convex.config.ts list different connectors: ${[...unmounted.map((mount) => `${mount} has no component`), ...unlisted.map((mount) => `${mount} is not in installed.ts`)].join("; ")}`,
    });
  }
  const moveProblems = checkConnectionMoveSources(input.installed);
  if (moveProblems.length > 0)
    throw new ConvexError({ tag: "ConnectionMoveSourcesInvalid", message: `installed.ts names connectors to replace wrongly: ${moveProblems.join("; ")}` });
  const planned = mounted.map(({ mount, component, manifest, env }) => {
    if (Record.has(env, CONNECTION_KEY)) {
      throw new ConvexError({ tag: "ConnectionKeyOverridden", message: `${mount} names its own CONNECTION_KEY; every connector seals under the server's` });
    }
    const declared = declaredVariablesOf(mount, manifest);
    const declaredSet = new Set(declared);
    const undeclared = Object.keys(env).filter((variable) => !declaredSet.has(variable));
    if (undeclared.length > 0) {
      throw new ConvexError({
        tag: "ConnectorEnvUndeclared",
        message: `${mount} sets environment variables its manifest does not declare: ${undeclared.join(", ")}`,
      });
    }
    const wired: Record<string, unknown> = {};
    for (const variable of declared) {
      if (variable === CONNECTION_KEY) continue;
      if (Record.has(env, variable)) {
        wired[variable] = env[variable];
        continue;
      }
      const maybeRef = Option.fromUndefinedOr(input.app.env[variable]);
      if (Option.isNone(maybeRef)) {
        throw new ConvexError({
          tag: "ConnectorEnvMissingOnApp",
          message: `${mount} declares ${variable}, which is not declared on app.env`,
        });
      }
      wired[variable] = maybeRef.value;
    }
    const maybeConnectionKey = Option.fromUndefinedOr(input.app.env[CONNECTION_KEY]);
    if (Option.isNone(maybeConnectionKey)) {
      throw new ConvexError({
        tag: "ConnectorEnvMissingOnApp",
        message: `${mount} requires ${CONNECTION_KEY}, which is not declared on app.env`,
      });
    }
    wired[CONNECTION_KEY] = maybeConnectionKey.value;
    return { mount, component, env: wired };
  });
  for (const { mount, component, env } of planned) {
    input.app.use(component, { name: mount, env });
  }
};
