import { internalActionGeneric, type ActionBuilder, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { v, type Infer } from "convex/values";
import { Array, Option, Schema } from "effect";
import { gitHost } from "jive-resource-provider-git-host";
import { SIGNATURE_WARNINGS } from "../../src/shared/repository-signatures";
import type { OrganizationResource } from "../teams/index";
import { componentFunction } from "./component-function";
import { ListedConnection } from "./connection-answers";
import type { InstalledConnector } from "./inventory";
import type { RepositoryAccounts } from "./repository-accounts";
import { withSingleGrant } from "./single-grant";

const internalAction: ActionBuilder<GenericDataModel, "internal"> = internalActionGeneric;
const repository = gitHost.resourceTypes.repository;
const isRepository = ({ provider, resourceType }: { readonly provider: string; readonly resourceType: string }) =>
  provider === gitHost.kind && resourceType === "repository";
const SetupStep = Schema.Struct({ _tag: Schema.String, completedAt: Schema.OptionFromOptionalKey(Schema.Number) });
const RepositoryAccount = Schema.Struct({
  ...ListedConnection.fields,
  setup: Schema.OptionFromOptionalKey(Schema.Array(SetupStep)),
});
const readAccounts = Schema.decodeUnknownSync(Schema.Array(RepositoryAccount));
type Connections = ReturnType<typeof readAccounts>;
const readRepository = Schema.decodeUnknownOption(
  Schema.Struct({
    status: Schema.Literal("found"),
    resource: Schema.Struct({ id: Schema.String, immutableId: Schema.String, requireSignedCommits: Schema.OptionFromOptionalKey(Schema.Boolean) }),
  }),
);
const refused = Schema.is(Schema.Struct({ status: Schema.Literal("refused") }));
const enabled = Schema.is(Schema.Struct({ status: Schema.Literal("ready"), resource: Schema.Struct({ requireSignedCommits: Schema.Literal(true) }) }));
const report = v.object({
  applied: v.number(),
  alreadyEnabled: v.number(),
  skipped: v.number(),
  warnings: v.array(v.object({ repository: v.string(), reason: v.union(...Object.values(SIGNATURE_WARNINGS).map((reason) => v.literal(reason))) })),
});
type Outcome = "applied" | "alreadyEnabled" | keyof typeof SIGNATURE_WARNINGS;

/** Only the deployed declaration chooses the mounts and repositories this action can administer. */
export const reconcileDeclaredResources = (input: {
  readonly organization: string;
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly components: Readonly<Record<string, object>>;
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
  readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>;
}) => {
  const { organization, components, maybeRepositoryAccounts } = input;
  const repositories = input.declaredResources.filter((resource) => isRepository(resource) && resource.id !== "*");

  const reconcile = async (ctx: GenericActionCtx<GenericDataModel>, resource: OrganizationResource, connections: Connections): Promise<Outcome> => {
    const { connector, id, resourceType, maybeImmutableId } = resource;
    const { mount } = connector;
    const call = (connection: string, name: "get" | "update") =>
      withSingleGrant(
        ctx,
        {
          organization,
          components,
          connection: { connector, componentConnection: connection },
          holderPrefix: "organization:repository-signatures",
          grant: { resourceType, instance: id, permission: repository.requires[name] },
        },
        (caller) =>
          ctx.runAction(componentFunction<"action">(components, { mount, module: repository.module, name }), {
            caller,
            connection,
            id,
            ...(name === "update" ? { changes: { requireSignedCommits: true } } : {}),
          }),
      );

    for (const reader of connections) {
      let maybeFound: ReturnType<typeof readRepository>;
      try {
        maybeFound = readRepository(await call(reader.connection, "get"));
      } catch {
        continue;
      }
      if (Option.isNone(maybeFound)) continue;
      const current = maybeFound.value.resource;
      if (current.id !== id || Option.exists(maybeImmutableId, (pin) => pin !== current.immutableId)) return "identity";
      if (Option.contains(current.requireSignedCommits, true)) return "alreadyEnabled";

      let writer = reader;
      if (Option.isSome(maybeRepositoryAccounts)) {
        const account = maybeRepositoryAccounts.value;
        const maybeWriterId = await account.findAccount(ctx, mount, { id: current.immutableId, name: id }).catch(() => Option.none<string>());
        const maybeWriter = Option.flatMap(maybeWriterId, (writerId) => Array.findFirst(connections, ({ connection }) => connection === writerId));
        if (Option.isNone(maybeWriter)) return "account";
        writer = maybeWriter.value;
      }
      if (Option.exists(writer.setup, (steps) => steps.some((step) => step._tag === "OrganizationSshKey" && Option.isNone(step.completedAt)))) return "sshKey";
      try {
        const answer = await call(writer.connection, "update");
        if (refused(answer)) return "refused";
        return enabled(answer) ? "applied" : "update";
      } catch {
        return "update";
      }
    }
    return "read";
  };

  return internalAction({
    args: {},
    returns: report,
    handler: async (ctx): Promise<Infer<typeof report>> => {
      const summary: Infer<typeof report> = { applied: 0, alreadyEnabled: 0, skipped: 0, warnings: [] };
      for (const connector of input.installed) {
        const { mount } = connector;
        const declared = repositories.filter((resource) => resource.connector.mount === mount);
        if (declared.length === 0) continue;
        let connections: Connections;
        try {
          const query = componentFunction<"query">(components, { mount, module: "connection", name: "forOrganization" });
          connections = readAccounts(await ctx.runQuery(query, { organization })).filter(
            ({ resources: maybeResources }) => Option.isNone(maybeResources) || maybeResources.value.some(isRepository),
          );
        } catch {
          for (const { id } of declared) summary.warnings.push({ repository: id, reason: SIGNATURE_WARNINGS.accounts });
          summary.skipped += declared.length;
          continue;
        }
        if (connections.length === 0) {
          summary.skipped += declared.length;
          continue;
        }
        for (const resource of declared) {
          const outcome = await reconcile(ctx, resource, connections);
          if (outcome === "applied" || outcome === "alreadyEnabled") summary[outcome]++;
          else {
            summary.skipped++;
            summary.warnings.push({ repository: resource.id, reason: SIGNATURE_WARNINGS[outcome] });
          }
        }
      }
      return summary;
    },
  });
};
