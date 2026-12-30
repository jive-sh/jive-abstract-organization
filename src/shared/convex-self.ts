import { Option, Schema } from "effect";

export const CONVEX_SELF_MOUNT = "backendHostConvex";
export const DEPLOYMENT_KEY_METHOD = "deployment-key";

const decodeCredentialFields = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)));

/** Check both the component's reply and the deployed app's reply before passing a refusal on. */
export const safeConvexRefusal = ({ reason, blob }: { readonly reason: string; readonly blob: string }): string => {
  // The connector declares fixed reasons. Withhold even a partial key echo from an unexpected implementation.
  const safe = Option.exists(decodeCredentialFields(blob), (fields) =>
    Object.values(fields).every((value) => value.split("|").every((part) => !reason.includes(part))),
  );
  return safe && !reason.includes(blob) && !/prod:|[|\r\n]/.test(reason) ? reason : "reason withheld";
};
