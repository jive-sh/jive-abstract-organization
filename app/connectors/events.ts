import {
  deliverResourceEventResultValidator,
  matchingResourceStartEvents,
  type DeliverResourceEventResult,
  type OrganizationWorkflow,
  type ResourceEventEnvelope,
} from "@jive-sh/workflow-platform";
import { httpActionGeneric, type FunctionReference_future, type FunctionVisibility, type HttpRouter } from "convex/server";
import { Array as Arr, Option, Record, Schema } from "effect";
import { componentFunction } from "./component-function";
import type { InstalledConnector } from "./inventory";

/** Default maximum accepted raw webhook body size in bytes (1 MiB). */
export const DEFAULT_CONNECTOR_EVENTS_MAX_BODY_BYTES = 1_048_576;

/** Optional HTTP header naming the target connection id for a connector's `events:receive` action. */
export const CONNECTOR_EVENTS_CONNECTION_ID_HEADER = "x-jive-connection-id";

const NO_STORE = { "Cache-Control": "no-store" };

/** Arguments accepted by an organization's `workflows:deliverResourceEvent` internal mutation. */
export type DeliverResourceEventArgs = {
  readonly workflow: string;
  readonly event: string;
  readonly resourceEvent: ResourceEventEnvelope;
};

/** Reference to an organization's `workflows:deliverResourceEvent` mutation. */
export type DeliverResourceEventRef = FunctionReference_future<"mutation", FunctionVisibility, DeliverResourceEventArgs, DeliverResourceEventResult>;

/** Minimal Convex action context required to dispatch resource events to workflows. */
export interface ResourceEventDispatcherCtx {
  readonly runMutation: (reference: DeliverResourceEventRef, args: DeliverResourceEventArgs) => Promise<DeliverResourceEventResult>;
}

/** Aggregated delivery counts produced by dispatching resource events across installed workflows. */
export interface ResourceEventDispatchSummary {
  /** Number of workflow tasks newly created across matching start events. */
  readonly delivered: number;
  /** Number of duplicate `(workflow, event, eventId)` deliveries deduplicated without creating a new task. */
  readonly duplicates: number;
  /** Number of events with no matching workflow start event or intentionally ignored by a workflow's event mapper. */
  readonly ignored: number;
  /** Number of deliveries refused by `deliverResourceEvent` (for example, unbound resources or schema mismatch). */
  readonly refused: number;
}

export interface DispatchResourceEventsInput {
  readonly workflows: ReadonlyArray<Pick<OrganizationWorkflow, "name" | "graph">>;
  readonly deliverResourceEventRef: DeliverResourceEventRef;
  readonly events: ReadonlyArray<ResourceEventEnvelope>;
}

/**
 * Routes connector-emitted resource events to every matching workflow start event in `workflows` and delivers each
 * match through `deliverResourceEventRef`, relying on the workflow platform's atomic `(workflow, event, eventId)`
 * deduplication.
 */
export const dispatchResourceEvents = async (ctx: ResourceEventDispatcherCtx, input: DispatchResourceEventsInput): Promise<ResourceEventDispatchSummary> => {
  let delivered = 0;
  let duplicates = 0;
  let ignored = 0;
  let refused = 0;

  for (const event of input.events) {
    const matches = matchingResourceStartEvents(input.workflows, {
      provider: event.provider,
      resourceType: event.resourceType,
      eventType: event.eventType,
    });
    if (matches.length === 0) {
      ignored += 1;
      continue;
    }
    for (const match of matches) {
      const result = await ctx.runMutation(input.deliverResourceEventRef, {
        workflow: match.workflow,
        event: match.event,
        resourceEvent: event,
      });
      switch (result.status) {
        case "started":
          delivered += 1;
          break;
        case "duplicate":
          duplicates += 1;
          break;
        case "ignored":
          ignored += 1;
          break;
        case "refused":
          refused += 1;
          break;
      }
    }
  }

  return { delivered, duplicates, ignored, refused };
};

/** Canonical HTTP webhook ingress path for an installed connector mounted under `mount`. */
export const connectorEventsHttpPath = (mount: string): string => `/connectors/${mount}/webhook`;

export interface ConnectorEventsHttpInput {
  readonly organization: string;
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly components: Readonly<Record<string, object>>;
  readonly workflows: ReadonlyArray<Pick<OrganizationWorkflow, "name" | "graph">>;
  readonly deliverResourceEvent: DeliverResourceEventRef;
  /** Optional explicit list of mounts to expose; with `Option.none()`, exposes every installed connector declaring `webhookIngress`. */
  readonly maybeMounts: Option.Option<ReadonlyArray<string>>;
  /** Per-mount webhook signing secret resolver passed to the connector's `events:receive` action. */
  readonly maybeSecretForMount: (mount: string) => Option.Option<string>;
  /** Maximum accepted raw request body size in bytes (also bounded by a connector's declared `webhookIngress.maxBodyBytes` when lower). */
  readonly maxBodyBytes: number;
}

/** Default optional settings for `installConnectorEventsHttp`. Spread first: `{ ...CONNECTOR_EVENTS_HTTP_DEFAULTS, ... }`. */
export const CONNECTOR_EVENTS_HTTP_DEFAULTS: Pick<ConnectorEventsHttpInput, "maybeMounts" | "maybeSecretForMount" | "maxBodyBytes"> = {
  maybeMounts: Option.none(),
  maybeSecretForMount: () => Option.none(),
  maxBodyBytes: DEFAULT_CONNECTOR_EVENTS_MAX_BODY_BYTES,
};

const ResourceEventEnvelopeSchema = Schema.Struct({
  provider: Schema.String,
  resourceType: Schema.String,
  instance: Schema.String,
  eventType: Schema.String,
  eventId: Schema.String,
  occurredAt: Schema.Number,
  payload: Schema.Record(Schema.String, Schema.Unknown),
});

const WebhookReceiveResultSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("received"),
    events: Schema.Array(ResourceEventEnvelopeSchema),
  }),
  Schema.Struct({
    status: Schema.Literal("ignored"),
    reason: Schema.OptionFromOptionalKey(Schema.String),
  }),
  Schema.Struct({
    status: Schema.Literal("refused"),
    reason: Schema.String,
  }),
]);

const decodeWebhookReceiveResult = Schema.decodeUnknownOption(WebhookReceiveResultSchema);

const jsonResponse = (status: number, body: object): Response => Response.json(body, { status, headers: NO_STORE });

const parseDeclaredContentLength = (headers: Headers): Option.Option<number> => {
  const maybeRaw = Option.fromNullOr(headers.get("content-length"));
  if (Option.isNone(maybeRaw)) return Option.none();
  const trimmed = maybeRaw.value.trim();
  if (!/^[0-9]+$/.test(trimmed)) return Option.none();
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? Option.some(parsed) : Option.none();
};

const readUtf8BodyWithinLimit = async (request: Request, maxBodyBytes: number): Promise<Option.Option<string>> => {
  const maybeContentLength = parseDeclaredContentLength(request.headers);
  if (Option.exists(maybeContentLength, (length) => length > maxBodyBytes)) {
    return Option.none();
  }
  const maybeBody = Option.fromNullOr(request.body);
  if (Option.isNone(maybeBody)) {
    return Option.some("");
  }
  const reader = maybeBody.value.getReader();
  const chunks: Array<Uint8Array> = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBodyBytes) {
        await reader.cancel();
        return Option.none();
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return Option.some(new TextDecoder("utf-8").decode(combined));
};

const lowercaseHeaders = (headers: Headers): Readonly<Record<string, string>> => {
  const collected: Record<string, string> = {};
  headers.forEach((value, key) => {
    collected[key.toLowerCase()] = value;
  });
  return collected;
};

const selectWebhookConnectors = (
  installed: ReadonlyArray<InstalledConnector>,
  maybeMounts: Option.Option<ReadonlyArray<string>>,
): ReadonlyArray<InstalledConnector> => {
  const seen = new Set<string>();
  const selectUnique = (connector: InstalledConnector): InstalledConnector => {
    if (seen.has(connector.mount)) {
      throw new Error(`connector ${connector.mount} is listed more than once for webhook HTTP ingress`);
    }
    seen.add(connector.mount);
    return connector;
  };
  if (Option.isSome(maybeMounts)) {
    return maybeMounts.value.map((mount) =>
      selectUnique(
        Option.getOrThrowWith(
          Arr.findFirst(installed, (one) => one.mount === mount),
          () => new Error(`${mount} is no connector this organization installs`),
        ),
      ),
    );
  }
  return installed.filter((connector) => Option.isSome(Option.fromUndefinedOr(connector.identity.webhookIngress))).map(selectUnique);
};

/**
 * Registers `POST /connectors/<mount>/webhook` HTTP ingress routes on `http` for each selected installed connector.
 *
 * Each route enforces the configured byte limit, forwards lowercase headers and the raw UTF-8 body (along with optional
 * `x-jive-connection-id` and mount secret) to the connector component's `events:receive` action, refuses unauthorized
 * deliveries without leaking secrets, and dispatches received resource events to matching workflows via
 * `dispatchResourceEvents`.
 */
export const installConnectorEventsHttp = (http: HttpRouter, input: ConnectorEventsHttpInput): ReadonlyArray<string> => {
  if (!Number.isInteger(input.maxBodyBytes) || input.maxBodyBytes < 1) {
    throw new Error(`maxBodyBytes must be a positive integer (got ${String(input.maxBodyBytes)})`);
  }
  const selected = selectWebhookConnectors(input.installed, input.maybeMounts);
  const paths: Array<string> = [];

  for (const connector of selected) {
    const { mount } = connector;
    const path = connectorEventsHttpPath(mount);
    const effectiveMaxBodyBytes = Option.match(Option.fromUndefinedOr(connector.identity.webhookIngress), {
      onNone: () => input.maxBodyBytes,
      onSome: (ingress) => Math.min(input.maxBodyBytes, ingress.maxBodyBytes),
    });
    const receiveRef = componentFunction<"action">(input.components, { mount, module: "events", name: "receive" });

    http.route({
      path,
      method: "POST",
      handler: httpActionGeneric(async (ctx, request) => {
        const maybeRawBody = await readUtf8BodyWithinLimit(request, effectiveMaxBodyBytes);
        if (Option.isNone(maybeRawBody)) {
          return jsonResponse(413, { status: "refused", reason: "Webhook payload is too large." });
        }
        const headers = lowercaseHeaders(request.headers);
        const maybeConnectionId = Option.filter(
          Option.map(Option.fromNullOr(request.headers.get(CONNECTOR_EVENTS_CONNECTION_ID_HEADER)), (value) => value.trim()),
          (value) => value.length > 0,
        );
        const maybeSecret = Option.filter(input.maybeSecretForMount(mount), (value) => value.length > 0);

        const rawAnswer = await ctx.runAction(receiveRef, {
          organization: input.organization,
          headers,
          body: maybeRawBody.value,
          ...Record.getSomes({ connectionId: maybeConnectionId, secret: maybeSecret }),
        });

        const maybeDecoded = decodeWebhookReceiveResult(rawAnswer);
        if (Option.isNone(maybeDecoded)) {
          return jsonResponse(502, { status: "refused", reason: "Invalid connector webhook response." });
        }
        const answer = maybeDecoded.value;
        switch (answer.status) {
          case "refused":
            return jsonResponse(401, { status: "refused", reason: "Webhook delivery refused." });
          case "ignored":
            return jsonResponse(200, { status: "ignored", ...Record.getSomes({ reason: answer.reason }) });
          case "received": {
            const summary = await dispatchResourceEvents(ctx, {
              workflows: input.workflows,
              deliverResourceEventRef: input.deliverResourceEvent,
              events: answer.events,
            });
            return jsonResponse(200, { status: "received", ...summary });
          }
        }
      }),
    });
    paths.push(path);
  }

  return paths;
};

export { deliverResourceEventResultValidator };
