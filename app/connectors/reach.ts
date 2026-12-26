import { Option, Predicate } from "effect";
import type { ConnectorConnectDeclaration } from "jive-abstract-connector";
import { GITHUB_OWNER_LOGIN_VARIABLE } from "../ci-gate/claims";
import type { InstalledConnector } from "./inventory";

/**
 * How a person signs in to a connector, by what its identity declares (`signIn`), or none. A connector built before
 * jive-abstract-connector 0.13.0 declares it under another name: it can't be signed in to until it is updated, and what
 * is connected through it keeps working.
 */
export const declaredSignInOf = ({ identity }: InstalledConnector): Option.Option<ConnectorConnectDeclaration> =>
  Predicate.hasProperty(identity, "signIn") && identity.signIn._tag === "Offered" ? Option.some(identity.signIn.declaration) : Option.none();

export type SignInReach = { readonly status: "limited"; readonly reach: ReadonlyArray<string> } | { readonly status: "refused"; readonly reason: string };

/**
 * What a sign-in to a connector may act on for this organization, by what the connector's identity declares (`reach`,
 * in the connector's own names):
 * - `account`: everything the account holds.
 * - `repositoryOwner`: the owner of the organization's repositories (`ORGANIZATION_GITHUB_OWNER_LOGIN`, which the deploy
 *   sets). With none set the reach is `*`, which the connector's shared sign-in refuses.
 *
 * A connector that declares neither is refused. It could be one whose names need the limit.
 */
export const signInReachOf = ({ identity }: InstalledConnector): SignInReach => {
  switch (identity.reach) {
    case "account":
      return { status: "limited", reach: ["*"] };
    case "repositoryOwner": {
      const maybeLogin = Option.filter(Option.fromUndefinedOr(process.env[GITHUB_OWNER_LOGIN_VARIABLE]), (login) => login !== "");
      return { status: "limited", reach: [Option.match(maybeLogin, { onNone: () => "*", onSome: (login) => login.toLowerCase() })] };
    }
    // A connector built before identities declared a reach, or by code the type checker never saw.
    default:
      return { status: "refused", reason: `${identity.name} doesn't say what a sign-in may act on. Update its connector.` };
  }
};
