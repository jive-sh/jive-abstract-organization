import { makeFunctionReference, type DefaultFunctionArgs, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { Array, Option, Record, Schema } from "effect";
import { Refused } from "./connection-answers";

export type InstallConnectorOutcome =
  | { readonly status: "committed"; readonly package: string; readonly version: string; readonly commit: string; readonly repository: string }
  | {
      readonly status: "installing";
      readonly package: string;
      readonly version: string;
      readonly commit: string;
      readonly repository: string;
      readonly alreadyPending: boolean;
    }
  | { readonly status: "needsGitHost"; readonly reason: string }
  | { readonly status: "refused"; readonly reason: string };

/** The organization app's own way to add a connector's package, in place of its `dependencies` functions. */
export type InstallConnector = (ctx: GenericActionCtx<GenericDataModel>, args: { readonly package: string }) => Promise<InstallConnectorOutcome>;

const Addition = Schema.Struct({ package: Schema.String, version: Schema.String, commit: Schema.String, repository: Schema.String });
const Additions = Schema.Struct({
  status: Schema.Literal("read"),
  additions: Schema.Array(Schema.Struct({ ...Addition.fields, deployed: Schema.Boolean })),
});
const Added = Schema.Union([
  Schema.Struct({ status: Schema.Literal("committed"), ...Addition.fields }),
  Schema.Struct({ status: Schema.Literal("needsGitHost"), reason: Schema.String }),
  Refused,
]);
const refused = (reason: string) => ({ status: "refused" as const, reason });

/**
 * Adds the package of a connector the organization doesn't install, by committing it to the organization's repository,
 * whose next deploy installs it. One added before and not deployed yet is answered as it is, and not added again.
 */
export const installMissing = async (
  ctx: GenericActionCtx<GenericDataModel>,
  input: {
    readonly connector: string;
    readonly package: string;
    readonly maybeInstallConnector: Option.Option<InstallConnector>;
    /** The Convex module that exports `dependencyFunctions`. An organization may have none. */
    readonly dependenciesModule: string;
    readonly maybeSessionToken?: Option.Option<string>;
  },
) => {
  const sessionArgs = Record.getSomes({ sessionToken: input.maybeSessionToken ?? Option.none() });
  const installing = ({ package: name, version, commit, repository }: typeof Addition.Type, alreadyPending: boolean) => ({
    status: "installing" as const,
    connector: input.connector,
    package: name,
    version,
    commit,
    repository,
    alreadyPending,
  });

  if (Option.isSome(input.maybeInstallConnector)) {
    const outcome = await input.maybeInstallConnector.value(ctx, { package: input.package });
    switch (outcome.status) {
      case "committed":
        return installing(outcome, false);
      case "installing":
        return installing(outcome, outcome.alreadyPending);
      case "needsGitHost":
        return outcome;
      case "refused":
        return outcome;
    }
  }

  const findPending = async () => {
    const additions = makeFunctionReference<"query", DefaultFunctionArgs, unknown>(`${input.dependenciesModule}:additions`);
    try {
      return Option.flatMap(Schema.decodeUnknownOption(Additions)(await ctx.runQuery(additions, sessionArgs)), (read) =>
        Array.findFirst(read.additions, (one) => one.package === input.package && !one.deployed),
      );
    } catch {
      return Option.none();
    }
  };
  const maybePending = await findPending();
  if (Option.isSome(maybePending)) return installing(maybePending.value, true);

  const add = async () => {
    try {
      return Option.some(
        await ctx.runAction(makeFunctionReference<"action", DefaultFunctionArgs, unknown>(`${input.dependenciesModule}:add`), {
          package: input.package,
          ...sessionArgs,
        }),
      );
    } catch {
      return Option.none();
    }
  };
  const maybeAnswer = await add();
  if (Option.isNone(maybeAnswer))
    return refused(`Connector ${input.package} is not installed and automatic connector installation is not enabled on this organization.`);
  return Option.match(Schema.decodeUnknownOption(Added)(maybeAnswer.value), {
    onNone: () => refused(`Could not install ${input.package}.`),
    onSome: (added) => (added.status === "committed" ? installing(added, false) : added),
  });
};
