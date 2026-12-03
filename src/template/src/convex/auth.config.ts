import { organizationAuthConfig } from "jive-abstract-organization/app/index.js"
import { organization } from "./installed"

/**
 * Who may call this server: a GitHub Actions job of one of the organization's repositories, through the CI gate, and
 * the organization's workers and people, by tokens Jive's server signs. `GITHUB_ACTIONS_JWKS` is unset in production,
 * where GitHub's own keys are used; a local test sets it to keys of its own.
 */
export default organizationAuthConfig({ organization, githubActionsJwks: process.env.GITHUB_ACTIONS_JWKS })
