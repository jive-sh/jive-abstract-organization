import { organizationAuthConfig } from "../../app/index"
import { jwks } from "./keys"

// Only Jive's issuer, with this run's own keys: the tokens the test signs are the only ones the backend trusts.
export default organizationAuthConfig({ organization: "fixture", githubActionsJwks: jwks, jive: { jwks, accessJwks: jwks }, own: { issuer: "https://worker-fixture.invalid", jwks } })
