import type { ConnectorIdentity } from "jive-abstract-connector";

export const signerIdentity = {
  system: "signer",
  name: "Signer",
  signIn: { _tag: "NotOffered" },
  reach: "account",
  passkeySites: ["sign.example"],
} as const satisfies ConnectorIdentity;
