import { githubIdentity } from "jive-connector-github"
import type { InstalledConnector } from "../app/connectors/inventory"

/** GitHub's pipeline identity as jive-connector-github declares it: the tests' jobs are GitHub Actions jobs. */
export const GITHUB_PIPELINE = githubIdentity.pipelineIdentity
export const GITHUB_ACTIONS_ISSUER = GITHUB_PIPELINE.issuer
export const GITHUB_ACTIONS_JWKS_URL = GITHUB_PIPELINE.jwksUrl

/** An organization that installs the GitHub connector, so its gate trusts GitHub Actions jobs. */
export const WITH_GITHUB: ReadonlyArray<InstalledConnector> = [{ mount: "github", identity: githubIdentity, requestedResources: true }]
