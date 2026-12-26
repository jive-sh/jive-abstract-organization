import { Option } from "effect";
import { organizationAuthConfigWithKeys, publishedKeys } from "../../app/index";
import { jwks } from "./keys";

// Only Jive's issuer, with this run's own keys: the tokens the test signs are the only ones the backend trusts.
export default organizationAuthConfigWithKeys({
  ...publishedKeys(),
  organization: "fixture",
  installed: [],
  jiveJwks: jwks,
  jiveAccessJwks: jwks,
  maybeOwn: Option.some({ issuer: "https://worker-fixture.invalid", jwks }),
});
