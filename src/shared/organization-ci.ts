export const CI_CALLER_PATH = "/ci/caller"

export const organizationHttpBase = (recorded: string, explicit?: string): string => {
  const url = new URL(explicit ?? recorded)
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("Expected an organization HTTP Actions origin")
  }
  if (explicit !== undefined) return url.origin
  if (url.hostname.endsWith(".convex.cloud")) url.hostname = url.hostname.replace(/\.convex\.cloud$/, ".convex.site")
  if (!url.hostname.endsWith(".convex.site")) throw new Error("The organization needs an explicit HTTP Actions origin")
  return url.origin
}

/** What a token for this organization is made for (a worker's, or a job's for the CI gate), so a token of one organization opens no other. */
export const organizationAudience = (organization: string): string => `jive-organization:${organization}`

/**
 * The deployment variable naming the GitHub account (its immutable id) whose repositories are this organization's:
 * the organization's deploy sets it from its own job, whose repository is the organization's. Unset, no job is let in.
 */
export const GITHUB_OWNER_ID_VARIABLE = "ORGANIZATION_GITHUB_OWNER_ID"

/**
 * The deployment variable naming that GitHub account's login, which the deploy sets beside its id: what a shared GitHub
 * sign-in reaches for this organization. A job is let in by the owner's id, never its login, which can be renamed.
 */
export const GITHUB_OWNER_LOGIN_VARIABLE = "ORGANIZATION_GITHUB_OWNER_LOGIN"
