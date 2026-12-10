import manifest from "../../package.json"

/**
 * The Jive organization this server is, as `package.json` names it for the deploy (`jive.organization.name`): the name
 * its connectors keep its connections under, and the audience of every token for it. It has a module of its own so the
 * auth config, which Convex evaluates within one second when the app is pushed, reads it without loading every
 * connector and workflow package that `installed.ts` imports.
 */
export const organization: string = manifest.jive.organization.name
