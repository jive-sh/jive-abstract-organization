import { mutationGeneric, type MutationBuilder } from "convex/server";
import { v } from "convex/values";
import { Array, Equal, Option, Record, Result } from "effect";
import { pipelineIdentitiesOf } from "../ci-gate/claims";
import type { TeamAuthSettings } from "../teams/index";
import { readCatalog, type ActiveConnection } from "./catalog";
import { ownerOf } from "./cli-caller";
import { findNamed, readStoredCliState, type CliModel } from "./cli-state";
import { isValidProviderName, isValidResourceName } from "./cli-tables";
import type { InstalledConnector } from "./inventory";

const mutation: MutationBuilder<CliModel, "public"> = mutationGeneric;

const refusal = v.object({ status: v.literal("refused"), reason: v.string() });
const scope = {
  scopeKind: v.union(v.literal("repository"), v.literal("workflow")),
  scopeId: v.string(),
  provider: v.string(),
  resource: v.optional(v.string()),
};
const refused = (reason: string) => ({ status: "refused" as const, reason });
const INVALID_PROVIDER = refused("Expected a valid resource provider name.");

/** Which connection an owner chooses: for a provider, for the whole organization, one repository or one workflow. */
export const connectionChoiceFunctions = (
  input: TeamAuthSettings & {
    readonly organization: string;
    readonly installed: ReadonlyArray<InstalledConnector>;
    readonly components: Readonly<Record<string, object>>;
  },
) => {
  const { organization, maybeTeams, teamsModule } = input;
  const caller = { organization, pipelineIdentities: pipelineIdentitiesOf(input.installed), maybeTeams, teamsModule };

  /** The connection an owner names, if it is attached and provides the provider, and the resource where they name one. */
  const findChosen = async (
    ctx: Parameters<typeof readCatalog>[0] & { readonly db: Parameters<typeof readStoredCliState>[0] },
    { connection, provider, maybeResource }: { readonly connection: string; readonly provider: string; readonly maybeResource: Option.Option<string> },
  ): Promise<Result.Result<ActiveConnection, ReturnType<typeof refused>>> => {
    const { active } = await readCatalog(ctx, input, await readStoredCliState(ctx.db, organization));
    const provides = ({ types }: ActiveConnection) =>
      types.some((one) => one.provider === provider && (Option.isNone(maybeResource) || one.type === maybeResource.value));
    return Result.filterOrFail(
      Result.fromOption(findNamed(active, connection), () => refused(`Connection ${connection} is not an active connection of this organization.`)),
      provides,
      () =>
        refused(
          Option.match(maybeResource, {
            onNone: () => `Connection ${connection} does not implement provider ${provider}.`,
            onSome: (resource) => `Connection ${connection} does not provide ${provider}.${resource}.`,
          }),
        ),
    );
  };

  return {
    /** Owner-only: configures the organization's default connection (`<connector>.<id>` or `<mount>:<id>`) for `<provider>`. */
    setProviderDefault: mutation({
      args: {
        provider: v.string(),
        connection: v.string(),
        sessionToken: v.string(),
      },
      returns: v.union(
        v.object({
          status: v.literal("updated"),
          provider: v.string(),
          ref: v.string(),
          connectionId: v.string(),
        }),
        refusal,
      ),
      handler: async (ctx, args) => {
        const { provider, connection } = args;
        const owner = await ownerOf(ctx, {
          ...caller,
          sessionToken: args.sessionToken,
        });
        if (Result.isFailure(owner)) return owner.failure;
        if (!isValidProviderName(provider)) return INVALID_PROVIDER;
        const chosen = await findChosen(ctx, { connection, provider, maybeResource: Option.none() });
        if (Result.isFailure(chosen)) return chosen.failure;
        const { ref, connectionId } = chosen.success;
        const maybeExisting = Option.fromNullOr(
          await ctx.db
            .query("connectorProviderDefaults")
            .withIndex("by_org_provider", (q) => q.eq("organization", organization).eq("provider", provider))
            .unique(),
        );
        const updatedAt = Date.now();
        if (Option.isSome(maybeExisting)) await ctx.db.patch(maybeExisting.value._id, { connectionId, updatedAt });
        else await ctx.db.insert("connectorProviderDefaults", { organization, provider, connectionId, updatedAt });
        return { status: "updated" as const, provider, ref, connectionId };
      },
    }),

    /** Owner-only: clears an explicit default for `<provider>`, reverting to the first connected connector implementing it. */
    clearProviderDefault: mutation({
      args: { provider: v.string(), sessionToken: v.string() },
      returns: v.union(v.object({ status: v.literal("cleared"), provider: v.string() }), refusal),
      handler: async (ctx, args) => {
        const { provider } = args;
        const owner = await ownerOf(ctx, {
          ...caller,
          sessionToken: args.sessionToken,
        });
        if (Result.isFailure(owner)) return owner.failure;
        if (!isValidProviderName(provider)) return INVALID_PROVIDER;
        const maybeExisting = Option.fromNullOr(
          await ctx.db
            .query("connectorProviderDefaults")
            .withIndex("by_org_provider", (q) => q.eq("organization", organization).eq("provider", provider))
            .unique(),
        );
        if (Option.isSome(maybeExisting)) await ctx.db.delete(maybeExisting.value._id);
        return { status: "cleared" as const, provider };
      },
    }),

    /** Owner-only: declares a generic binding mapping a repository or workflow + `<provider>` (optional `<resource>`) to a connection. */
    setBinding: mutation({
      args: { ...scope, connection: v.string(), sessionToken: v.string() },
      returns: v.union(
        v.object({
          status: v.literal("bound"),
          ...scope,
          ref: v.string(),
          connectionId: v.string(),
        }),
        refusal,
      ),
      handler: async (ctx, args) => {
        const { scopeKind, scopeId, provider, connection } = args;
        const owner = await ownerOf(ctx, {
          ...caller,
          sessionToken: args.sessionToken,
        });
        if (Result.isFailure(owner)) return owner.failure;
        const maybeResource = Option.fromUndefinedOr(args.resource);
        if (scopeId.trim().length === 0 || scopeId.length > 200) return refused("Expected a valid repository or workflow identifier.");
        if (!isValidProviderName(provider)) return INVALID_PROVIDER;
        if (Option.exists(maybeResource, (name) => !isValidResourceName(name))) return refused("Expected a valid resource name.");
        const chosen = await findChosen(ctx, { connection, provider, maybeResource });
        if (Result.isFailure(chosen)) return chosen.failure;
        const { ref, connectionId } = chosen.success;
        const bound = { scopeKind, scopeId, provider, ...Record.getSomes({ resource: maybeResource }) };
        const rows = await ctx.db
          .query("connectorRepositoryBindings")
          .withIndex("by_org_scope_provider", (q) =>
            q.eq("organization", organization).eq("scopeKind", scopeKind).eq("scopeId", scopeId).eq("provider", provider),
          )
          .take(256);
        const maybeExisting = Array.findFirst(rows, (row) => Equal.equals(Option.fromUndefinedOr(row.resource), maybeResource));
        const updatedAt = Date.now();
        if (Option.isSome(maybeExisting)) await ctx.db.patch(maybeExisting.value._id, { connectionId, updatedAt });
        else await ctx.db.insert("connectorRepositoryBindings", { organization, ...bound, connectionId, updatedAt });
        return { status: "bound" as const, ...bound, ref, connectionId };
      },
    }),

    /** Owner-only: removes a repository or workflow binding for `<provider>` (and optional `<resource>`). */
    removeBinding: mutation({
      args: { ...scope, sessionToken: v.string() },
      returns: v.union(v.object({ status: v.literal("removed") }), refusal),
      handler: async (ctx, args) => {
        const { scopeKind, scopeId, provider } = args;
        const owner = await ownerOf(ctx, {
          ...caller,
          sessionToken: args.sessionToken,
        });
        if (Result.isFailure(owner)) return owner.failure;
        const maybeResource = Option.fromUndefinedOr(args.resource);
        const rows = await ctx.db
          .query("connectorRepositoryBindings")
          .withIndex("by_org_scope_provider", (q) =>
            q.eq("organization", organization).eq("scopeKind", scopeKind).eq("scopeId", scopeId).eq("provider", provider),
          )
          .take(256);
        const maybeExisting = Array.findFirst(rows, (row) => Equal.equals(Option.fromUndefinedOr(row.resource), maybeResource));
        if (Option.isSome(maybeExisting)) await ctx.db.delete(maybeExisting.value._id);
        return { status: "removed" as const };
      },
    }),
  };
};
