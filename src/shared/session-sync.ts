/**
 * The Convex environment variable holding an organization server's shared HMAC secret for signed session-sync pushes
 * from `@jive-sh/server` (`POST /jive/session-sync`). Kept in `src/shared` since both the deploy CLI and the Convex
 * app import it.
 */
export const SESSION_SYNC_SECRET_VARIABLE = "JIVE_SESSION_SYNC_SECRET";
