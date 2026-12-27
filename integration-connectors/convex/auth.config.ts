import { Option } from "effect";
import { organizationAuthConfigWithKeys, publishedKeys } from "../../app/index";
import { connectors, organization } from "./installed";

const pipelineJwks = Option.getOrThrow(Option.fromUndefinedOr(process.env["GITHUB_ACTIONS_JWKS"]));

/** The test's own key sets in place of GitHub's and Jive's, set on the local deployment before the push. */
export default organizationAuthConfigWithKeys({
  ...publishedKeys(),
  organization,
  installed: connectors,
  pipelineJwksOf: () => pipelineJwks,
  jiveJwks: Option.getOrThrow(Option.fromUndefinedOr(process.env["JIVE_JWKS"])),
  jiveAccessJwks: Option.getOrThrow(Option.fromUndefinedOr(process.env["JIVE_ACCESS_JWKS"])),
});
