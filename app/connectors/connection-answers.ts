import { Schema } from "effect";

/** A resource type of one provider, as a connector's offers and an account's resources name it. */
export const ResourceType = Schema.Struct({ provider: Schema.String, resourceType: Schema.String });

/** What a connector's `connection.types` answers: each resource type it offers, by its provider. */
export const ProvidedTypes = Schema.Array(Schema.Struct({ provider: Schema.String, type: Schema.String }));

/** What a connector's `connection.forOrganization` answers, as far as naming each of the organization's connections goes. */
export const AttachedConnections = Schema.Array(Schema.Struct({ connection: Schema.String }));

/** What a connector's `connection.offers` answers: each resource type a person can enable. */
export const Offers = Schema.mutable(
  Schema.Array(
    Schema.Struct({
      ...ResourceType.fields,
      label: Schema.String,
      description: Schema.String,
      permissions: Schema.mutable(Schema.Array(Schema.String)),
    }),
  ),
);

/** A connector's refusal, in its own words. */
export const Refused = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String });
