export const CI_CALLER_PATH = "/ci/caller";
/** HTTP endpoint exchanged once per CI job (`jive login --ci`): verifies GitHub OIDC (`aud: jive-organization:<org>`) and mints a short-lived CI session token. */
export const CI_SESSION_PATH = "/ci/session";
/** HTTP endpoint issuing a short-lived Convex storage upload URL for a compiled organization deploy bundle. */
export const CI_DEPLOY_UPLOAD_URL_PATH = "/ci/deploy/upload-url";
/** HTTP endpoint triggering the server-side `"use node"` `deploy2` push from an uploaded storage bundle. */
export const CI_DEPLOY_PUSH_PATH = "/ci/deploy/push";
/** HTTP endpoint running post-push environment updates, connector setup, workflow binding/registration, and readback. */
export const CI_DEPLOY_FINALIZE_PATH = "/ci/deploy/finalize";
/** The deployment variable holding this server's own Convex deploy key, used only inside server-side deploy actions. */
export const ORGANIZATION_DEPLOY_KEY_VARIABLE = "ORGANIZATION_DEPLOY_KEY";
/** Structured refusal reason returned by `/ci/deploy/*` when `ORGANIZATION_DEPLOY_KEY` is not configured on this server. */
export const CI_DEPLOY_KEY_NOT_CONFIGURED_REASON = "deploy-key-not-configured";

const bareOriginOf = (address: string): URL => {
  const url = new URL(address);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  ) {
    throw new Error("Expected an organization HTTP Actions origin");
  }
  return url;
};

/** The HTTP Actions origin someone names for an organization's server, checked to be a bare HTTPS origin or a loopback one. */
export const namedHttpBase = (named: string): string => bareOriginOf(named).origin;

/** The HTTP Actions origin that goes with the address Jive recorded for an organization's server on Convex's cloud. */
export const organizationHttpBase = (recorded: string): string => {
  const url = bareOriginOf(recorded);
  if (url.hostname.endsWith(".convex.cloud")) url.hostname = url.hostname.replace(/\.convex\.cloud$/, ".convex.site");
  if (!url.hostname.endsWith(".convex.site")) throw new Error("The organization needs an explicit HTTP Actions origin");
  return url.origin;
};

/** What a token for this organization is made for (a worker's, or a job's for the CI gate), so a token of one organization opens no other. */
export const organizationAudience = (organization: string): string => `jive-organization:${organization}`;

/**
 * The deployment variable naming the GitHub account (its immutable id) whose repositories are this organization's:
 * the organization's deploy sets it from its own job, whose repository is the organization's. Unset, no job is let in.
 */
export const GITHUB_OWNER_ID_VARIABLE = "ORGANIZATION_GITHUB_OWNER_ID";

/**
 * The deployment variable naming that GitHub account's login, which the deploy sets beside its id: what a shared GitHub
 * sign-in reaches for this organization. A job is let in by the owner's id, never its login, which can be renamed.
 */
export const GITHUB_OWNER_LOGIN_VARIABLE = "ORGANIZATION_GITHUB_OWNER_LOGIN";
