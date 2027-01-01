import { makeFunctionReference, type DefaultFunctionArgs, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { Option, Result, Schema } from "effect";
import { Refused } from "./connection-answers";

export type UninstallConnectorOutcome =
  | { readonly status: "committed"; readonly package: string; readonly commit: string; readonly repository: string }
  | {
      readonly status: "uninstalling";
      readonly package: string;
      readonly commit: string;
      readonly repository: string;
      readonly alreadyPending: boolean;
    }
  | { readonly status: "not_installed"; readonly package: string }
  | { readonly status: "needsGitHost"; readonly reason: string }
  | { readonly status: "refused"; readonly reason: string };

/** The organization app's own way to remove a connector's package, in place of its `dependencies` functions. */
export type UninstallConnector = (
  ctx: GenericActionCtx<GenericDataModel>,
  args: { readonly package: string; readonly mount: string; readonly connector: string },
) => Promise<UninstallConnectorOutcome>;

const Availability = Schema.Union([
  Schema.Struct({ available: Schema.Literal(true) }),
  Schema.Struct({ available: Schema.Literal(false), reason: Schema.String }),
  Refused,
]);

const Removal = Schema.Struct({
  package: Schema.String,
  commit: Schema.String,
  repository: Schema.String,
});

const Removed = Schema.Union([
  Schema.Struct({ status: Schema.Literal("committed"), ...Removal.fields }),
  Schema.Struct({ status: Schema.Literal("uninstalling"), ...Removal.fields, alreadyPending: Schema.Boolean }),
  Schema.Struct({ status: Schema.Literal("not_installed"), package: Schema.String }),
  Schema.Struct({ status: Schema.Literal("needsGitHost"), reason: Schema.String }),
  Refused,
]);

/**
 * Pre-flights whether the organization can uninstall a connector package before disconnecting any accounts.
 * Uses `maybeUninstallConnector` when provided, otherwise checks `${dependenciesModule}:uninstallAvailability`.
 */
export const checkUninstallAvailability = async (
  ctx: GenericActionCtx<GenericDataModel>,
  input: {
    readonly package: string;
    readonly maybeUninstallConnector: Option.Option<UninstallConnector>;
    /** The Convex module that exports `dependencyFunctions`. An organization may have none. */
    readonly dependenciesModule: string;
    readonly sessionToken: string;
  },
): Promise<Result.Result<true, string>> => {
  if (Option.isSome(input.maybeUninstallConnector)) return Result.succeed(true);
  const reference = makeFunctionReference<"action", DefaultFunctionArgs, unknown>(`${input.dependenciesModule}:uninstallAvailability`);
  const readAvailability = async (): Promise<Option.Option<unknown>> => {
    try {
      return Option.some(await ctx.runAction(reference, { package: input.package, sessionToken: input.sessionToken }));
    } catch {
      return Option.none();
    }
  };
  const maybeAnswer = await readAvailability();
  if (Option.isNone(maybeAnswer)) {
    return Result.fail(`Connector ${input.package} cannot be uninstalled because automatic connector removal is not enabled on this organization.`);
  }
  return Option.match(Schema.decodeUnknownOption(Availability)(maybeAnswer.value), {
    onNone: () => Result.fail(`Could not verify whether ${input.package} can be uninstalled.`),
    onSome: (answer) => {
      if ("available" in answer) return answer.available ? Result.succeed(true) : Result.fail(answer.reason);
      return Result.fail(answer.reason);
    },
  });
};

/**
 * Removes an installed connector package after all of its accounts have been disconnected, using
 * `maybeUninstallConnector` when configured or `${dependenciesModule}:remove` otherwise.
 */
export const uninstallConnector = async (
  ctx: GenericActionCtx<GenericDataModel>,
  input: {
    readonly connector: string;
    readonly mount: string;
    readonly package: string;
    readonly maybeUninstallConnector: Option.Option<UninstallConnector>;
    /** The Convex module that exports `dependencyFunctions`. An organization may have none. */
    readonly dependenciesModule: string;
    readonly sessionToken: string;
  },
): Promise<UninstallConnectorOutcome> => {
  if (Option.isSome(input.maybeUninstallConnector)) {
    return await input.maybeUninstallConnector.value(ctx, {
      package: input.package,
      mount: input.mount,
      connector: input.connector,
    });
  }
  const reference = makeFunctionReference<"action", DefaultFunctionArgs, unknown>(`${input.dependenciesModule}:remove`);
  const answer = await ctx.runAction(reference, { package: input.package, sessionToken: input.sessionToken });
  const maybeRemoved = Schema.decodeUnknownOption(Removed)(answer);
  if (Option.isNone(maybeRemoved)) {
    throw new Error(`Uninstall outcome for ${input.package} is indeterminate: dependencies module returned an unreadable response.`);
  }
  return maybeRemoved.value;
};
