import { organizationAuthConfig } from "../../app/index"
import { organization } from "./installed"

/** The test's own key sets in place of GitHub's and Jive's, set on the local deployment before the push. */
export default organizationAuthConfig({ organization, githubActionsJwks: process.env.GITHUB_ACTIONS_JWKS, jive: { jwks: process.env.JIVE_JWKS, accessJwks: process.env.JIVE_ACCESS_JWKS } })
