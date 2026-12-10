import { organizationAuthConfig } from "jive-abstract-organization/app/auth-config.js"
import { organization } from "./organization"

/**
 * Who may call this server: a GitHub Actions job of one of the organization's repositories, through the CI gate, and
 * the organization's workers and people, by tokens Jive's server signs.
 */
export default organizationAuthConfig({ organization })
