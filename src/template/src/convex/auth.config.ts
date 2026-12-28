import { organizationAuthConfig } from "jive-abstract-organization/app/auth-config.js";
import { connectors, organization } from "./installed";

/**
 * Who may call this server via JWT: a pipeline job of one of the organization's repositories, through the CI gate, from
 * the pipelines its installed git host connectors declare, and this server's own compute workers. People and local
 * workers authenticate via push-synced per-organization session tokens (`syncedSessions`).
 */
export default organizationAuthConfig({ organization, installed: connectors });
