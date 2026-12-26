import { queryGeneric } from "convex/server";
import { v } from "convex/values";
import { Option } from "effect";

export { sign } from "../../../test/passkey-connectors";

/** Reports which environment variables Convex wired into this component, for verifying per-connector isolation. */
export const readEnv = queryGeneric({
  args: { names: v.array(v.string()) },
  handler: async (_ctx, { names }) => Object.fromEntries(names.map((name) => [name, Option.getOrNull(Option.fromUndefinedOr(process.env[name]))])),
});
