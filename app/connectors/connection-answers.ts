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

/** A connector's refusal, in its own words. */
export const Refused = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});
