import { organizationAuthConfig } from "jive-abstract-organization/app/auth-config.js";
import { connectors, organization } from "./installed";

/**
 * Who may call this server via JWT: a pipeline job of one of the organization's repositories, through the CI gate, from
 * the pipelines its installed git host connectors declare, this server's own compute workers, and (during Phase 1
 * dual-accept rollout) legacy Jive-signed worker and person access tokens when `sessionToken` is omitted. People and
 * local workers prefer push-synced per-organization session tokens (`syncedSessions`).
 */
export default organizationAuthConfig({ organization, installed: connectors });
