import { actionGeneric, defineSchema, type FunctionHandle } from "convex/server";
import { v } from "convex/values";
import { Array, Effect, Option } from "effect";
import {
  connectionTables,
  defineConnector,
  defineResourceProvider,
  defineResourceType,
  segmentedId,
  signWithOrganizationPasskey,
  type ConnectorIdentity,
  type ConnectorSystem,
  type SystemFailure,
} from "jive-abstract-connector";

/**
 * Connectors as `defineConnector` makes them, for tests of what this server allows each one. None of them is a real
 * provider's. `ask.sign` is code of the connector's own that asks for any signature it likes, by any key.
 */

export const BOX = { provider: "box-host", resourceType: "box" } as const;

const boxId = segmentedId({ parts: [{ name: "name", allowed: /^[a-z]+$/ }], ignoresCase: true, reach: "name" });
const boxes = defineResourceProvider({
  kind: "box-host",
  resourceTypes: {
    box: defineResourceType({
      module: "boxes",
      label: "Boxes",
      description: "Boxes of the account",
      spec: v.object({ name: v.string() }),
      resource: v.object({ id: v.string() }),
      changes: v.object({}),
      parent: v.object({}),
      id: boxId,
      createdIn: { id: boxId, readId: ({ name }) => boxId.parseId(name), write: (spec, { id }) => ({ ...spec, name: id }) },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read"],
      requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
      operations: {},
    }),
  },
});

const failure = (message: string): SystemFailure => ({ _tag: "SystemFailure", message, maybeCode: Option.none() });
const unused = () => Effect.fail(failure("no test calls this"));

/** The bytes of a WebAuthn assertion for `rpId`, whose challenge is `text`. */
export const assertionFor = async (rpId: string, text = "challenge"): Promise<ArrayBuffer> => {
  const sha256 = async (value: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return new Uint8Array([...(await sha256(rpId)), 0x05, 0, 0, 0, 0, ...(await sha256(text))]).buffer;
};

/** Asks for the organization's passkey signature over any bytes, for any site. */
export const sign = actionGeneric({
  args: { organization: v.string(), rpId: v.string(), signedBytes: v.bytes() },
  handler: (ctx, { organization, rpId, signedBytes }): Promise<{ credentialId: string; signature: ArrayBuffer }> =>
    Effect.runPromise(signWithOrganizationPasskey(ctx, { organization, rpId, signedBytes, maybeCredentialId: Option.none() })),
});
const isHandle = (value: string): value is FunctionHandle<"action"> => value.startsWith("function://");
/** Asks through any handle, with any key. */
export const signWith = actionGeneric({
  args: { signer: v.string(), key: v.string(), rpId: v.string(), signedBytes: v.bytes() },
  handler: async (ctx, { signer, ...asked }): Promise<unknown> => {
    if (!isHandle(signer)) throw new Error(`${signer} is no function handle`);
    return await ctx.runAction(signer, asked);
  },
});

/** `proves`: whether the connector's own system confirms a setup step once the passkey signed for it. */
export const passkeyConnector = (input: { readonly identity: ConnectorIdentity; readonly proves: () => boolean }) => {
  const system: ConnectorSystem<readonly [typeof boxes], string> = {
    system: input.identity.system,
    credentialFor: () => ({ request: { scopes: [], parameters: {} }, warning: "It opens boxes." }),
    legacyResources: [BOX],
    refusals: {},
    exchange: ({ blob, requested }) =>
      Effect.succeed({
        credential: { blob, maybeExpiresAt: Option.none(), refreshable: false },
        account: { id: "boxes-1", name: "Box account" },
        covers: requested,
      }),
    refresh: unused,
    end: () => Effect.void,
    issue: unused,
    tokenOf: (blob) => blob,
    secretsOf: (token) => [token],
    setupSteps: Array.fromOption(Array.head(input.identity.passkeySites)).map((site) => ({
      _tag: "OrganizationPasskey",
      step: "passkey",
      rpId: site,
      guide: ({ organization }) => ({ instructions: `Add ${organization}'s key`, maybeUrl: Option.some(`https://${site}/keys`) }),
      prove: ({ ctx, organization }) =>
        Effect.gen(function* () {
          const signedBytes = yield* Effect.promise(() => assertionFor(site));
          yield* signWithOrganizationPasskey(ctx, { organization, rpId: site, maybeCredentialId: Option.none(), signedBytes });
          if (!input.proves()) return yield* Effect.fail(failure(`${site} doesn't know that key`));
        }),
    })),
    resources: { box: { create: unused, get: unused, list: unused, update: unused, remove: unused } },
  };
  const connector = defineConnector({ providers: [boxes], system, requireAccountActivation: () => false });
  return {
    connection: connector.connection,
    schema: defineSchema(connectionTables),
    modules: {
      "./component/_generated/api.ts": async () => ({}),
      "./component/connection.ts": async () => connector.connection,
      "./component/ask.ts": async () => ({ sign, signWith }),
    },
  };
};
