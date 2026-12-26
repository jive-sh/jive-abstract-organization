import { organizationAuthConfig } from "jive-abstract-organization/app/auth-config.js";
import { connectors, organization } from "./installed";

/**
 * Who may call this server: a pipeline job of one of the organization's repositories, through the CI gate, from the
 * pipelines its installed git host connectors declare, and the organization's workers and people, by tokens Jive's server
 * signs.
 */
export default organizationAuthConfig({ organization, installed: connectors });
