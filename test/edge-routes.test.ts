import { afterEach, describe, expect, test } from "bun:test";
import { Option } from "effect";
import {
  edgeRoutingKeyOfAccount,
  edgeWebhookUrlOf,
  organizationDomainOfServer,
  organizationWebhookUrlOf,
  registerEdgeWebhookRoute,
  renderConnectInstructions,
} from "../app/connectors/edge-routes";
import { GITHUB } from "./connector-server";

const ENV_VARS = ["JIVE_ORG_DOMAIN", "JIVE_ORG_UUID", "JIVE_ORG_DOMAIN_SUFFIX", "EDGE_WEBHOOK_URL", "EDGE_ROUTES_TOKEN"] as const;

afterEach(() => {
  for (const name of ENV_VARS) delete process.env[name];
});

describe("edge webhook URL rendering and opt-in PUT /routes registration", () => {
  test("renders immutable https://<org-uuid>.org.jive.sh/connectors/<mount>/webhook and never exposes .convex.site", () => {
    expect(organizationWebhookUrlOf("github")).toBe("https://<org-uuid>.org.jive.sh/connectors/github/webhook");

    process.env["JIVE_ORG_UUID"] = "11111111-2222-3333-4444-555555555555";
    expect(organizationDomainOfServer()).toEqual(Option.some("11111111-2222-3333-4444-555555555555.org.jive.sh"));
    expect(organizationWebhookUrlOf("github")).toBe("https://11111111-2222-3333-4444-555555555555.org.jive.sh/connectors/github/webhook");

    process.env["JIVE_ORG_DOMAIN"] = "fiery-rat-314.convex.site";
    expect(organizationWebhookUrlOf("github")).toBe("https://11111111-2222-3333-4444-555555555555.org.jive.sh/connectors/github/webhook");
    expect(organizationWebhookUrlOf("github")).not.toContain(".convex.site");

    const rendered = renderConnectInstructions({
      instructions: "Org: {{organization}}\nWebhook: {{webhookUrl}}\nEdge: {{edgeWebhookUrl}}",
      mount: "github",
      system: "github",
      organization: "jive-sh",
    });
    expect(rendered).toBe(
      "Org: jive-sh\nWebhook: https://11111111-2222-3333-4444-555555555555.org.jive.sh/connectors/github/webhook\nEdge: https://webhook.api.jive.sh/github",
    );
    expect(edgeWebhookUrlOf("github")).toBe("https://webhook.api.jive.sh/github");
  });

  test("extracts routing key for shared app accounts only and registers PUT /routes when configured, failing open when unset or unreachable", async () => {
    expect(edgeRoutingKeyOfAccount({ id: "app:9001" })).toEqual(Option.some("9001"));
    expect(edgeRoutingKeyOfAccount({ id: "custom-app:123:9001" })).toEqual(Option.none());
    expect(edgeRoutingKeyOfAccount({ id: "42" })).toEqual(Option.none());

    const githubWithIngress = {
      ...GITHUB,
      identity: {
        ...GITHUB.identity,
        webhookIngress: {
          connector: "github",
          edgeVerify: { kind: "ip-allowlist-static" as const, cidrs: ["192.30.252.0/22"] },
          routingKey: { from: "jsonPath" as const, path: ["installation", "id"] },
          deliveryId: { from: "header" as const, name: "x-github-delivery" },
          maxBodyBytes: 1_048_576,
        },
      },
    };

    let calls = 0;
    const skipped = await registerEdgeWebhookRoute({
      connector: githubWithIngress,
      connectionId: "gitHub:c1",
      account: { id: "app:9001" },
      maybeFetch: Option.some(async () => {
        calls += 1;
        return new Response('{"ok":true}', { status: 200 });
      }),
    });
    expect(skipped).toEqual({ status: "skipped" });
    expect(calls).toBe(0);

    process.env["EDGE_ROUTES_TOKEN"] = "edge-secret-token";
    process.env["EDGE_WEBHOOK_URL"] = "https://webhook.api.jive.sh";
    process.env["JIVE_ORG_UUID"] = "11111111-2222-3333-4444-555555555555";
    const seen: Array<{ readonly url: string; readonly method: Option.Option<string>; readonly auth: Option.Option<string>; readonly body: unknown }> = [];
    const registered = await registerEdgeWebhookRoute({
      connector: githubWithIngress,
      connectionId: "gitHub:c1",
      account: { id: "app:9001" },
      maybeFetch: Option.some(async (url, init) => {
        const headers = new Headers(Option.getOrElse(Option.fromUndefinedOr(init.headers), () => ({})));
        const rawBody = Option.getOrElse(Option.fromNullishOr(init.body), () => "");
        seen.push({
          url,
          method: Option.fromUndefinedOr(init.method),
          auth: Option.fromNullOr(headers.get("authorization")),
          body: JSON.parse(String(rawBody)),
        });
        return new Response('{"ok":true}', { status: 200 });
      }),
    });
    expect(registered).toEqual({ status: "registered" });
    expect(seen).toEqual([
      {
        url: "https://webhook.api.jive.sh/routes",
        method: Option.some("PUT"),
        auth: Option.some("Bearer edge-secret-token"),
        body: {
          connector: "github",
          routingKey: "9001",
          orgUuid: "11111111-2222-3333-4444-555555555555",
          connectorMount: "github",
          connectionId: "gitHub:c1",
        },
      },
    ]);

    const failed = await registerEdgeWebhookRoute({
      connector: githubWithIngress,
      connectionId: "gitHub:c1",
      account: { id: "app:9001" },
      maybeFetch: Option.some(() => Promise.reject(new Error("edge offline"))),
    });
    expect(failed).toEqual({ status: "failed" });
  });
});
