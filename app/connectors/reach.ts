import { Array, Option, Predicate } from "effect";
import { connectionOptionsOf, type ConnectorConnectDeclaration, type ConnectorConnectionOption, type ConnectorSignIn } from "jive-abstract-connector";
import { GITHUB_OWNER_LOGIN_VARIABLE } from "../ci-gate/claims";
import type { InstalledConnector } from "./inventory";

const isDeclaredSignInTag = (tag: unknown): tag is ConnectorSignIn["_tag"] => tag === "NotOffered" || tag === "None" || tag === "Offered" || tag === "Options";

/**
 * Normalized sign-in options declared by a connector's identity (`Offered` normalized to a single `"default"` option,
 * `Options` as declared, and `[]` for `NotOffered`, `None`, or a connector built before jive-abstract-connector 0.13.0).
 */
export const declaredSignInOptionsOf = ({ identity }: InstalledConnector): ReadonlyArray<ConnectorConnectionOption> =>
  Predicate.hasProperty(identity, "signIn") &&
  Predicate.isObject(identity.signIn) &&
  Predicate.hasProperty(identity.signIn, "_tag") &&
  isDeclaredSignInTag(identity.signIn._tag)
    ? connectionOptionsOf(identity.signIn)
    : [];

/** Whether a connector's identity declares explicit `Options` rather than a legacy single-option `Offered` sign-in. */
export const declaresExplicitOptions = ({ identity }: InstalledConnector): boolean =>
  Predicate.hasProperty(identity, "signIn") && Predicate.isObject(identity.signIn) && identity.signIn._tag === "Options";

/**
 * How a person signs in to a single-option connector, by what its identity declares (`signIn`), or none for connectors
 * with 0 or 2+ options. A connector built before jive-abstract-connector 0.13.0 declares it under another name: it
 * can't be signed in to until it is updated, and what is connected through it keeps working.
 */
export const declaredSignInOf = (connector: InstalledConnector): Option.Option<ConnectorConnectDeclaration> => {
  const options = declaredSignInOptionsOf(connector);
  return options.length === 1 ? Option.map(Array.head(options), ({ declaration }) => declaration) : Option.none();
};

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
