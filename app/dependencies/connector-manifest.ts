import { Option, Predicate, Result, Schema } from "effect";
import type { PublishedPackage } from "./kinds";

/** The build that writes `jive.connector` into a connector's published manifest; a connector published earlier has none. */
export const CONNECTOR_MANIFEST_SINCE = "jive-abstract-connector 0.10.2";

/** What every connector of the connector redesign extends: sign-in, refresh, sealed credentials and grants. */
const CONNECTOR_ABSTRACT = "jive-abstract-connector";
/** The resource provider packages a connector implements (`jive-resource-provider-<kind>`, plus legacy `jive-abstract-resource-provider-<kind>` during transition). */
const RESOURCE_PROVIDER_PREFIX = "jive-resource-provider-";
const LEGACY_PROVIDER_ABSTRACT_PREFIX = "jive-abstract-resource-provider-";
const PROVIDER_PREFIXES = [RESOURCE_PROVIDER_PREFIX, LEGACY_PROVIDER_ABSTRACT_PREFIX] as const;

const isResourceProviderPackage = (name: string): boolean => PROVIDER_PREFIXES.some((prefix) => name.startsWith(prefix) && name.length > prefix.length);

const Identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z_$][\w$]*$/));
const VariableName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/));

/**
 * What a connector's published manifest declares under `jive.connector`, as jive-abstract-connector's build reads it
 * from the connector's own built modules: the identity its main entry exports, the name its component gives itself, and
 * every environment variable the component declares, in order.
 */
export const ConnectorManifest = Schema.Struct({
  identity: Identifier,
  component: Identifier,
  environment: Schema.Array(VariableName),
});
export type ConnectorManifest = typeof ConnectorManifest.Type;

const decodeJive = Schema.decodeUnknownResult(Schema.Struct({ connector: ConnectorManifest }));

/**
 * How to install a published connector of the redesign, from its version document: it depends on
 * `jive-abstract-connector` and on at least one `jive-resource-provider-<kind>` (or legacy
 * `jive-abstract-resource-provider-<kind>`) package, and its manifest declares `jive.connector`. A retired
 * `jive-connector-<kind>-<system>`, which depends on a `jive-abstract-connector-<kind>` instead, is refused, and so is
 * a connector published before its build declared the block.
 */
export const connectorManifestOf = (published: PublishedPackage): Result.Result<ConnectorManifest, string> => {
  const named = `${published.name}@${published.version}`;
  const providers = Object.keys(published.dependencies).filter(isResourceProviderPackage);
  if (!Object.hasOwn(published.dependencies, CONNECTOR_ABSTRACT) || providers.length === 0) {
    return Result.fail(
      `${named} isn't a connector of the connector redesign: one depends on ${CONNECTOR_ABSTRACT} and on at least one ${RESOURCE_PROVIDER_PREFIX}<kind> (or legacy ${LEGACY_PROVIDER_ABSTRACT_PREFIX}<kind>) package`,
    );
  }
  const maybeDeclared = Option.filter(published.maybeJive, (jive) => Predicate.isObjectOrArray(jive) && Object.hasOwn(jive, "connector"));
  if (Option.isNone(maybeDeclared))
    return Result.fail(
      `${named}'s manifest declares no jive.connector, which says how to install it: rebuild it with ${CONNECTOR_MANIFEST_SINCE} or later and publish it again`,
    );
  return Result.mapBoth(decodeJive(maybeDeclared.value), {
    onFailure: () =>
      `${named}'s manifest declares a jive.connector this server can't read: it needs the identity's export name, the component's name and its environment variables`,
    onSuccess: ({ connector }) => connector,
  });
};
