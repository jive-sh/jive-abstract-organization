import { Schema } from "effect";

/** A resource type of one provider, as a connector's schema and an account's enabled resources name it. */
export const ResourceType = Schema.Struct({
  provider: Schema.String,
  resourceType: Schema.String,
});

/** What a connector's `connection.types` answers: each resource type it provides, by its provider. */
export const ProvidedTypes = Schema.Array(Schema.Struct({ provider: Schema.String, type: Schema.String }));

/** What a connector's `connection.types` answers when it also includes each resource type's permissions. */
export const ProvidedTypesWithPermissions = Schema.Array(
  Schema.Struct({
    provider: Schema.String,
    type: Schema.String,
    permissions: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
  }),
);

/** What a connector's `connection.forOrganization` answers, as far as naming each of the organization's connections goes. */
export const AttachedConnections = Schema.Array(Schema.Struct({ connection: Schema.String }));

/** Connection details shared by the app's groups and the CLI's catalog. Older connectors may omit the method and resources. */
export const ListedConnection = Schema.Struct({
  connection: Schema.String,
  method: Schema.OptionFromOptionalKey(Schema.String),
  resources: Schema.OptionFromOptionalKey(Schema.Array(ResourceType)),
});

/** A connector's refusal, in its own words. */
export const Refused = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});
