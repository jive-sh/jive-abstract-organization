import { Option, Predicate, Schema } from "effect";
import type { InstalledConnector } from "./inventory";

const DEFAULT_EDGE_WEBHOOK_URL = "https://webhook.api.jive.sh";
const DEFAULT_ORG_DOMAIN_SUFFIX = "org.jive.sh";
const RFC4122_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const APP_ACCOUNT_ID_PREFIX = "app:";

const nonEmptyEnv = (name: string): Option.Option<string> =>
  Option.filter(
    Option.map(Option.fromUndefinedOr(process.env[name]), (value) => value.trim()),
    (value) => value.length > 0,
  );

const isConvexSiteHost = (hostname: string): boolean => hostname.toLowerCase().endsWith(".convex.site");

const parseHttpsOrigin = (raw: string): Option.Option<string> => {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" || parsed.hostname.length === 0 || parsed.username !== "" || parsed.password !== "") {
      return Option.none();
    }
    return Option.some(parsed.origin);
  } catch {
    return Option.none();
  }
};

/**
 * Resolves the organization's immutable domain (`<org-uuid>.org.jive.sh`) from environment variables,
 * strictly refusing `.convex.site` hosts so raw Convex deployment URLs are never exposed to providers.
 */
export const organizationDomainOfServer = (): Option.Option<string> => {
  const maybeExplicitDomain = nonEmptyEnv("JIVE_ORG_DOMAIN");
  if (Option.isSome(maybeExplicitDomain)) {
    const cleaned = maybeExplicitDomain.value
      .replace(/^https?:\/\//i, "")
      .replace(/\/.*$/, "")
      .trim()
      .toLowerCase();
    if (cleaned.length > 0 && !isConvexSiteHost(cleaned) && !/\s/.test(cleaned)) {
      return Option.some(cleaned);
    }
  }
  const maybeUuid = Option.filter(
    Option.map(nonEmptyEnv("JIVE_ORG_UUID"), (value) => value.toLowerCase()),
    (value) => RFC4122_UUID_PATTERN.test(value),
  );
  if (Option.isSome(maybeUuid)) {
    const suffix = Option.getOrElse(nonEmptyEnv("JIVE_ORG_DOMAIN_SUFFIX"), () => DEFAULT_ORG_DOMAIN_SUFFIX).toLowerCase();
    if (!isConvexSiteHost(suffix)) {
      return Option.some(`${maybeUuid.value}.${suffix}`);
    }
  }
  return Option.none();
};

/** Resolves the organization's lowercase RFC-4122 UUID from `JIVE_ORG_UUID` or a `<uuid>.org.jive.sh` `JIVE_ORG_DOMAIN`. */
export const organizationUuidOfServer = (): Option.Option<string> => {
  const maybeUuid = Option.filter(
    Option.map(nonEmptyEnv("JIVE_ORG_UUID"), (value) => value.toLowerCase()),
    (value) => RFC4122_UUID_PATTERN.test(value),
  );
  if (Option.isSome(maybeUuid)) return maybeUuid;
  return Option.flatMap(organizationDomainOfServer(), (domain) =>
    Option.filter(Option.fromUndefinedOr(domain.split(".")[0]), (label) => RFC4122_UUID_PATTERN.test(label)),
  );
};

/**
 * Returns the copyable immutable webhook URL for a mounted connector (`https://<org-uuid>.org.jive.sh/connectors/<mount>/webhook`),
 * falling back to the documented placeholder template when the org UUID/domain is not yet configured. Never returns `.convex.site`.
 */
export const organizationWebhookUrlOf = (mount: string): string => {
  const encodedMount = encodeURIComponent(mount);
  return Option.match(organizationDomainOfServer(), {
    onNone: () => `https://<org-uuid>.${DEFAULT_ORG_DOMAIN_SUFFIX}/connectors/${encodedMount}/webhook`,
    onSome: (domain) => `https://${domain}/connectors/${encodedMount}/webhook`,
  });
};

/** Returns the shared Jive edge webhook URL (`https://webhook.api.jive.sh/<system>`) for a connector system. */
export const edgeWebhookUrlOf = (system: string): string => {
  const base = Option.getOrElse(Option.flatMap(nonEmptyEnv("EDGE_WEBHOOK_URL"), parseHttpsOrigin), () => DEFAULT_EDGE_WEBHOOK_URL);
  return `${base}/${encodeURIComponent(system)}`;
};

/** Substitutes `{{webhookUrl}}`, `{{edgeWebhookUrl}}`, and `{{organization}}` placeholders in guided connect instructions. */
export const renderConnectInstructions = (input: {
  readonly instructions: string;
  readonly mount: string;
  readonly system: string;
  readonly organization: string;
}): string =>
  input.instructions
    .replaceAll("{{webhookUrl}}", organizationWebhookUrlOf(input.mount))
    .replaceAll("{{edgeWebhookUrl}}", edgeWebhookUrlOf(input.system))
    .replaceAll("{{organization}}", input.organization);

/** Extracts the edge routing key for a shared-app connection when applicable (e.g. GitHub `app:<installationId>`). */
export const edgeRoutingKeyOfAccount = (account: { readonly id: string }): Option.Option<string> => {
  if (account.id.startsWith(APP_ACCOUNT_ID_PREFIX)) {
    const key = account.id.slice(APP_ACCOUNT_ID_PREFIX.length).trim();
    if (key.length > 0) return Option.some(key);
  }
  return Option.none();
};

const EdgeRouteStatusSchema = Schema.Struct({
  ok: Schema.Boolean,
});

export interface EdgeRouteRegistrationResult {
  readonly status: "registered" | "skipped" | "failed";
}

/**
 * Opt-in registration of `(connector, routingKey) -> (orgUuid, connectorMount, connectionId)` against the shared
 * `webhook.api.jive.sh` edge `PUT /routes` API when `EDGE_ROUTES_TOKEN` and an org UUID are configured.
 * Fails open cleanly so connecting an account never breaks when edge route sync is unconfigured or temporarily unreachable.
 */
export const registerEdgeWebhookRoute = async (input: {
  readonly connector: InstalledConnector;
  readonly connectionId: string;
  readonly account: { readonly id: string };
  readonly maybeFetch: Option.Option<(url: string, init: RequestInit) => Promise<Response>>;
}): Promise<EdgeRouteRegistrationResult> => {
  const maybeIngress = Option.fromUndefinedOr(input.connector.identity.webhookIngress);
  if (Option.isNone(maybeIngress)) {
    return { status: "skipped" };
  }
  const maybeToken = nonEmptyEnv("EDGE_ROUTES_TOKEN");
  const maybeOrgUuid = organizationUuidOfServer();
  const maybeRoutingKey = edgeRoutingKeyOfAccount(input.account);
  if (Option.isNone(maybeToken) || Option.isNone(maybeOrgUuid) || Option.isNone(maybeRoutingKey)) {
    return { status: "skipped" };
  }
  const edgeBase = Option.getOrElse(Option.flatMap(nonEmptyEnv("EDGE_WEBHOOK_URL"), parseHttpsOrigin), () => DEFAULT_EDGE_WEBHOOK_URL);
  const runFetch = Option.getOrElse(input.maybeFetch, () => (url: string, init: RequestInit) => fetch(url, init));
  try {
    const response = await runFetch(`${edgeBase}/routes`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${maybeToken.value}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        connector: maybeIngress.value.connector,
        routingKey: maybeRoutingKey.value,
        orgUuid: maybeOrgUuid.value,
        connectorMount: input.connector.mount,
        connectionId: input.connectionId,
      }),
    });
    if (!response.ok) return { status: "failed" };
    const payload: unknown = await response.json().catch(() => ({}));
    if (Predicate.isObject(payload) && Option.isSome(Schema.decodeUnknownOption(EdgeRouteStatusSchema)(payload))) {
      return { status: "registered" };
    }
    return { status: "registered" };
  } catch {
    return { status: "failed" };
  }
};
