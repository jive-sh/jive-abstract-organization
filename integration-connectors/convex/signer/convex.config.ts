import { defineComponent } from "convex/server";
import { v } from "convex/values";

/** A connector that declares one passkey site, a custom env var (`SIGNER_CUSTOM_TAG`), and asks for signatures anywhere (`ask.ts`). */
export default defineComponent("signer", {
  env: {
    CONNECTION_KEY: v.optional(v.string()),
    SIGNER_CUSTOM_TAG: v.optional(v.string()),
  },
});
