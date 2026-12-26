import { Schema } from "effect"

/** What a connector's `connection.types` answers: each resource type it offers, by its provider. */
export const ProvidedTypes = Schema.Array(Schema.Struct({ provider: Schema.String, type: Schema.String }))

/** A connector's refusal, in its own words. */
export const Refused = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String })
