import { internalActionGeneric, internalQueryGeneric, type ActionBuilder, type GenericDataModel, type QueryBuilder } from "convex/server";
import { v, type Infer } from "convex/values";
import { Array, Option, Record, Schema } from "effect";
import { sealCredential } from "jive-abstract-connector";
import { CONVEX_SELF_MOUNT, DEPLOYMENT_KEY_METHOD, safeConvexRefusal } from "../../src/shared/convex-self";
import { ORGANIZATION_REQUIRED_RESOURCES } from "../required-resources";
import { requestedResourceValidator } from "./catalog";
import { findComponentFunction } from "./component-function";
import type { ConnectRecords } from "./connect-records";
import { AttachedConnections, ProvidedTypes, Refused } from "./connection-answers";
import type { InstalledConnector, InventoryReader } from "./inventory";
import { signInReachOf } from "./reach";
import type { RepositoryAccounts } from "./repository-accounts";

const internalAction: ActionBuilder<GenericDataModel, "internal"> = internalActionGeneric;
const internalQuery: QueryBuilder<GenericDataModel, "internal"> = internalQueryGeneric;

export const pendingGitHostHandoffTargetValidator = v.union(
  v.object({ status: v.literal("alreadyConnected") }),
  v.object({ status: v.literal("noGitHostConnector") }),
  v.object({
    status: v.literal("ready"),
    connectors: v.array(v.object({ mount: v.string(), system: v.string() })),
  }),
);
export type PendingGitHostHandoffTarget = Infer<typeof pendingGitHostHandoffTargetValidator>;

export const pendingHandoffImportValidator = v.object({
  mount: v.string(),
  system: v.string(),
  account: v.object({ id: v.string(), name: v.string() }),
  blob: v.optional(v.string()),
  sealed: v.optional(v.string()),
  keyVersion: v.optional(v.number()),
  fromSystem: v.optional(v.string()),
  expiresAt: v.union(v.number(), v.null()),
  refreshable: v.boolean(),
  reach: v.optional(v.array(v.string())),
  owner: v.optional(v.string()),
  resources: v.optional(v.array(requestedResourceValidator)),
});
export type PendingHandoffImport = Infer<typeof pendingHandoffImportValidator>;

export const importPendingHandoffResultValidator = v.union(
  v.object({ status: v.literal("imported"), connectionId: v.string() }),
  v.object({ status: v.literal("alreadyConnected") }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);
export type ImportPendingHandoffResult = Infer<typeof importPendingHandoffResultValidator>;

const Connected = Schema.Struct({
  status: Schema.Literal("connected"),
  connection: Schema.String,
});
const ConnectionMethods = Schema.Array(Schema.Struct({ method: Schema.OptionFromOptionalKey(Schema.String) }));
const ConnectionOptions = Schema.Array(Schema.Struct({ id: Schema.String }));
const decodeConnection = Schema.decodeUnknownOption(Schema.Union([Connected, Refused]));
const convexSelfTargetValidator = v.union(
  v.object({ status: v.literal("notInstalled") }),
  v.object({ status: v.literal("unsupported") }),
  v.object({ status: v.literal("alreadyConnected") }),
  v.object({ status: v.literal("ready"), mount: v.literal(CONVEX_SELF_MOUNT) }),
);
const convexSelfResultValidator = v.union(
  v.object({ status: v.literal("connected"), connection: v.string() }),
  v.object({ status: v.literal("alreadyConnected") }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);
const encodeExpiry = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));
const refused = (reason: string) => ({
  status: "refused" as const,
  reason,
});

const deployingRequiredResources = ORGANIZATION_REQUIRED_RESOURCES.filter(({ deploysServer }) => deploysServer);

const providesDeployingResource = (types: typeof ProvidedTypes.Type): boolean =>
  types.some(({ provider, type }) => deployingRequiredResources.some((required) => required.provider === provider && required.type === type));

/** Internal functions for installing connections claimed from `@jive-sh/server` during deploy. */
export const handoffFunctions = (input: {
  readonly organization: string;
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly components: Readonly<Record<string, object>>;
  readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>;
  readonly records: ConnectRecords;
}) => {
  const { organization, components, maybeRepositoryAccounts, records } = input;

  // The claim happens between the query and the action. Read the connector again before using the claimed key.
  const convexSelfTarget = async (ctx: InventoryReader) => {
    const mount = CONVEX_SELF_MOUNT;
    const maybeConnector = Array.findFirst(input.installed, (one) => one.mount === mount);
    if (Option.isNone(maybeConnector)) return { status: "notInstalled" } as const;
    const maybeAttached = findComponentFunction<"query">(components, { mount, module: "connection", name: "forOrganization" });
    if (Option.isNone(maybeAttached)) return { status: "notInstalled" } as const;
    const maybeOptions = findComponentFunction<"query">(components, { mount, module: "connection", name: "options" });
    const maybeConnect = findComponentFunction<"action">(components, { mount, module: "connection", name: "connect" });
    if (Option.isNone(maybeOptions) || Option.isNone(maybeConnect)) return { status: "unsupported" } as const;
    try {
      const attached = Schema.decodeUnknownSync(ConnectionMethods)(await ctx.runQuery(maybeAttached.value, { organization }));
      if (attached.some(({ method }) => Option.contains(method, DEPLOYMENT_KEY_METHOD))) return { status: "alreadyConnected" } as const;
      const options = Schema.decodeUnknownSync(ConnectionOptions)(await ctx.runQuery(maybeOptions.value, {}));
      if (!options.some(({ id }) => id === DEPLOYMENT_KEY_METHOD)) return { status: "unsupported" } as const;
      return { status: "ready", mount, system: maybeConnector.value.identity.system, connect: maybeConnect.value, attached } as const;
    } catch {
      // Convex also gives references for missing exports. A legacy connector may fail only when queried.
      return { status: "unsupported" } as const;
    }
  };

  return {
    pendingConvexSelfConnectionTarget: internalQuery({
      args: {},
      returns: convexSelfTargetValidator,
      handler: async (ctx): Promise<Infer<typeof convexSelfTargetValidator>> => {
        const target = await convexSelfTarget(ctx);
        return target.status === "ready" ? { status: "ready", mount: target.mount } : target;
      },
    }),

    connectConvexSelf: internalAction({
      args: { method: v.string(), reach: v.array(v.string()), requested: v.array(requestedResourceValidator), blob: v.string() },
      returns: convexSelfResultValidator,
      handler: async (ctx, args): Promise<Infer<typeof convexSelfResultValidator>> => {
        if (args.method !== DEPLOYMENT_KEY_METHOD) return refused("The Convex self-connection requires a deployment key.");
        const target = await convexSelfTarget(ctx);
        if (target.status === "alreadyConnected") return target;
        if (target.status !== "ready") return refused("No installed Convex connector supports a deployment key.");
        const { mount, system, connect, attached } = target;
        const { method, reach, requested, blob } = args;
        let answer: unknown;
        try {
          answer = await ctx.runAction(connect, { organization, method, reach, requested, blob });
        } catch {
          return refused("The Convex connector failed to connect.");
        }
        const maybeResult = decodeConnection(answer);
        if (Option.isNone(maybeResult)) return refused("The Convex connector returned an unexpected response shape.");
        const result = maybeResult.value;
        if (result.status === "refused") return refused(safeConvexRefusal({ reason: result.reason, blob }));
        if (attached.length === 0) {
          try {
            await records.nameConnection(ctx, { connector: system, mount, alias: "default", connectionId: `${mount}:${result.connection}` });
          } catch {
            // A server without connectorCliTables still keeps the connection.
          }
        }
        return result;
      },
    }),

    /**
     * Checks whether any installed connector providing the organization's deploying `git-host` repository resource
     * already has a connection. Returns `{ status: "ready", connectors }` only when at least one matching connector is
     * installed and none has a connection yet.
     */
    pendingGitHostHandoffTarget: internalQuery({
      args: {},
      returns: pendingGitHostHandoffTargetValidator,
      handler: async (ctx): Promise<PendingGitHostHandoffTarget> => {
        const candidates: Array<{
          readonly mount: string;
          readonly system: string;
        }> = [];
        for (const connector of input.installed) {
          const {
            mount,
            identity: { system },
          } = connector;
          const maybeReads = Option.all({
            types: findComponentFunction<"query">(components, {
              mount,
              module: "connection",
              name: "types",
            }),
            forOrganization: findComponentFunction<"query">(components, {
              mount,
              module: "connection",
              name: "forOrganization",
            }),
          });
          if (Option.isNone(maybeReads)) continue;
          const types = Schema.decodeUnknownSync(ProvidedTypes)(await ctx.runQuery(maybeReads.value.types, {}));
          if (!providesDeployingResource(types)) continue;
          const attached = Schema.decodeUnknownSync(AttachedConnections)(
            await ctx.runQuery(maybeReads.value.forOrganization, {
              organization,
            }),
          );
          if (attached.length > 0) return { status: "alreadyConnected" };
          candidates.push({ mount, system });
        }
        return candidates.length === 0 ? { status: "noGitHostConnector" } : { status: "ready", connectors: candidates };
      },
    }),

    /**
     * Imports a claimed pending `git-host` connector handoff into the installed connector component when that connector
     * currently has no connection for this organization. Prefers `connection:import`, falling back to `connection:importSealed`
     * (sealing a plaintext blob in-process under `CONNECTION_KEY`) or `connection:connect`. Never logs or echoes credentials.
     */
    importPendingHandoff: internalAction({
      args: pendingHandoffImportValidator.fields,
      returns: importPendingHandoffResultValidator,
      handler: async (ctx, args): Promise<ImportPendingHandoffResult> => {
        const maybeConnector = Array.findFirst(input.installed, (one) => one.mount === args.mount);
        if (Option.isNone(maybeConnector)) return refused(`${args.mount} is not an installed connector of this organization.`);
        const connector = maybeConnector.value;
        const {
          mount,
          identity: { system },
        } = connector;
        if (system !== args.system) return refused(`Connector ${mount} implements ${system}, not ${args.system}.`);
        const maybeReads = Option.all({
          types: findComponentFunction<"query">(components, {
            mount,
            module: "connection",
            name: "types",
          }),
          forOrganization: findComponentFunction<"query">(components, {
            mount,
            module: "connection",
            name: "forOrganization",
          }),
        });
        if (Option.isNone(maybeReads)) return refused(`Connector ${mount} does not expose connection metadata queries.`);
        const types = Schema.decodeUnknownSync(ProvidedTypes)(await ctx.runQuery(maybeReads.value.types, {}));
        if (!providesDeployingResource(types)) return refused(`Connector ${mount} does not provide the organization's deploying repository resource.`);
        const attached = Schema.decodeUnknownSync(AttachedConnections)(
          await ctx.runQuery(maybeReads.value.forOrganization, {
            organization,
          }),
        );
        if (attached.length > 0) return { status: "alreadyConnected" };

        const signInReach = signInReachOf(connector);
        if (signInReach.status === "refused") return refused(signInReach.reason);
        const maybeGivenReach = Option.filter(Option.fromUndefinedOr(args.reach), Array.isReadonlyArrayNonEmpty);
        const effectiveReach =
          connector.identity.reach === "repositoryOwner" ? [...signInReach.reach] : [...Option.getOrElse(maybeGivenReach, () => signInReach.reach)];

        const maybeGivenResources = Option.filter(Option.fromUndefinedOr(args.resources), Array.isReadonlyArrayNonEmpty);
        const defaultResources = deployingRequiredResources
          .filter((required) => types.some((one) => one.provider === required.provider && one.type === required.type))
          .map(({ provider, type }) => ({ provider, resourceType: type }));
        const resources = [...Option.getOrElse(maybeGivenResources, () => defaultResources)];

        const maybeBlob = Option.filter(Option.fromUndefinedOr(args.blob), (value) => value.length > 0);
        const maybeSealed = Option.filter(Option.fromUndefinedOr(args.sealed), (value) => value.length > 0);
        const maybeKeyVersion = Option.fromUndefinedOr(args.keyVersion);
        const maybeFromSystem = Option.filter(Option.fromUndefinedOr(args.fromSystem), (value) => value.length > 0);
        const maybeOwner = Option.filter(Option.fromUndefinedOr(args.owner), (value) => value.length > 0);
        const maybeExpiresAt = Option.fromNullOr(args.expiresAt);

        const isMissingExport = (error: unknown): boolean =>
          error instanceof Error && /(?:no such export|Could not find (?:public |internal )?function|not a function)/i.test(error.message);

        const maybeImport = findComponentFunction<"action">(components, {
          mount,
          module: "connection",
          name: "import",
        });
        const maybeImportSealed = findComponentFunction<"action">(components, {
          mount,
          module: "connection",
          name: "importSealed",
        });
        const maybeConnect = findComponentFunction<"action">(components, {
          mount,
          module: "connection",
          name: "connect",
        });

        let maybeAnswer = Option.none<unknown>();
        if (Option.isSome(maybeImport)) {
          try {
            maybeAnswer = Option.some(
              await ctx.runAction(maybeImport.value, {
                organization,
                account: args.account,
                reach: effectiveReach,
                ...encodeExpiry({ expiresAt: maybeExpiresAt }),
                refreshable: args.refreshable,
                resources,
                ...Record.getSomes({
                  blob: maybeBlob,
                  sealed: maybeSealed,
                  fromSystem: maybeFromSystem,
                  owner: maybeOwner,
                }),
                ...Record.getSomes({ keyVersion: maybeKeyVersion }),
              }),
            );
          } catch (error) {
            if (!isMissingExport(error)) return refused(`Connector ${system} refused importing the pending handoff connection.`);
          }
        }
        if (Option.isNone(maybeAnswer) && Option.isSome(maybeImportSealed)) {
          const targetOrganization = Option.match(maybeOwner, {
            onNone: () => organization,
            onSome: (owner) => `account:${owner}`,
          });
          const maybeUses = Option.map(maybeOwner, () => [{ organization, reach: effectiveReach }]);
          let sealedPayload: {
            readonly sealed: string;
            readonly keyVersion: number;
            readonly fromSystem: string;
          };
          if (Option.isSome(maybeSealed) && Option.isSome(maybeKeyVersion)) {
            sealedPayload = {
              sealed: maybeSealed.value,
              keyVersion: maybeKeyVersion.value,
              fromSystem: Option.getOrElse(maybeFromSystem, () => system),
            };
          } else if (Option.isSome(maybeBlob)) {
            const sealed = await sealCredential(
              Option.fromUndefinedOr(process.env["CONNECTION_KEY"]),
              maybeBlob.value,
              JSON.stringify([targetOrganization, system]),
            );
            if (typeof sealed === "string") return refused(`This server's CONNECTION_KEY can't seal (${sealed}).`);
            sealedPayload = {
              sealed: sealed.sealed,
              keyVersion: sealed.keyVersion,
              fromSystem: system,
            };
          } else {
            return refused("Pending handoff payload carries no credential.");
          }
          try {
            maybeAnswer = Option.some(
              await ctx.runAction(maybeImportSealed.value, {
                organization: targetOrganization,
                ...sealedPayload,
                ...encodeExpiry({ expiresAt: maybeExpiresAt }),
                refreshable: args.refreshable,
                account: args.account,
                reach: Option.isSome(maybeUses) ? [] : effectiveReach,
                ...Record.getSomes({ uses: maybeUses }),
                resources,
              }),
            );
          } catch (error) {
            if (!isMissingExport(error)) return refused(`Connector ${system} refused importing the pending handoff connection.`);
          }
        }
        if (Option.isNone(maybeAnswer) && Option.isSome(maybeConnect) && Option.isSome(maybeBlob)) {
          try {
            maybeAnswer = Option.some(
              await ctx.runAction(maybeConnect.value, {
                organization,
                reach: effectiveReach,
                blob: maybeBlob.value,
                requested: resources,
              }),
            );
          } catch (error) {
            if (!isMissingExport(error)) return refused(`Connector ${system} refused importing the pending handoff connection.`);
          }
        }
        if (Option.isNone(maybeAnswer)) {
          return refused(`Connector ${system} does not support importing a pending handoff connection.`);
        }

        const maybeConnected = Schema.decodeUnknownOption(Connected)(maybeAnswer.value);
        if (Option.isNone(maybeConnected)) return refused(`Connector ${system} refused importing the pending handoff connection.`);
        const connectionId = `${mount}:${maybeConnected.value.connection}`;
        try {
          await records.nameConnection(ctx, {
            connector: system,
            mount,
            alias: "default",
            connectionId,
          });
        } catch {
          // A server without connectorCliTables still keeps the imported connection.
        }
        if (Option.isSome(maybeRepositoryAccounts)) await maybeRepositoryAccounts.value.reconcileSignIn(ctx, mount, false);
        return { status: "imported", connectionId };
      },
    }),
  };
};
