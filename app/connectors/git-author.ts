import { actionGeneric, type ActionBuilder, type GenericDataModel } from "convex/server";
import { Array, Option, Predicate, Result, Schema } from "effect";
import {
  GIT_AUTHOR_MISSING_BY_CODE,
  GitAuthorFieldSchema,
  GitAuthorUnavailableCodeSchema,
  resolveGitAuthorArgsFields,
  resolveGitAuthorArgsValidator,
  resolveGitAuthorResultValidator,
  type GitAuthorUnavailableCode,
  type ResolveGitAuthorArgs,
  type ResolveGitAuthorResult,
} from "../../src/shared/git-author";
import { resolvePersonCaller } from "../callers";
import { authorizePersonCapability, type OrganizationResource, type TeamAuthSettings } from "../teams/index";
import { resolveImmutableId } from "./authorization";
import { readCatalog } from "./catalog";
import { findNamed, readCliState } from "./cli-state";
import { findComponentFunction } from "./component-function";
import { connectionProvides } from "./connection-selection";
import type { InstalledConnector } from "./inventory";

export { resolveGitAuthorArgsFields, resolveGitAuthorArgsValidator, resolveGitAuthorResultValidator, type ResolveGitAuthorArgs, type ResolveGitAuthorResult };

const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;

const GIT_HOST_PROVIDER = "git-host";
const GIT_HOST_ORGANIZATION_RESOURCE = "organization";
const DEFAULT_ORGANIZATION_MODULE = "organizations";
const AUTHOR_IDENTITY_OPERATION = "authorIdentity";
const GIT_HOST_ORGANIZATION_TARGET = { provider: GIT_HOST_PROVIDER, resource: GIT_HOST_ORGANIZATION_RESOURCE } as const;

const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+$/;

interface EnabledResource {
  readonly provider: string;
  readonly resourceType: string;
}

export interface GitAuthorFunctionsInput extends TeamAuthSettings {
  readonly organization: string;
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly components: Readonly<Record<string, object>>;
  /** The Convex module that exports the connector functions, whose `_cliState` this reads. */
  readonly module: string;
  /** Resources declared in the organization's IaC, checked for declared `git-host.organization` owners. */
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
}

const isValidOwner = (owner: string): boolean => {
  return owner.length > 0 && owner === owner.trim() && owner !== "*" && !CONTROL_CHAR_PATTERN.test(owner) && !/\s/.test(owner) && !owner.includes("/");
};

const isValidConnectionSpecifier = (specifier: string): boolean => {
  return specifier.length > 0 && specifier === specifier.trim() && !CONTROL_CHAR_PATTERN.test(specifier) && !/\s/.test(specifier);
};

const isValidAuthorName = (value: string): boolean => value.length > 0 && value === value.trim() && !CONTROL_CHAR_PATTERN.test(value) && !/[<>]/.test(value);

const isValidAuthorEmail = (value: string): boolean => {
  return value.length > 0 && value === value.trim() && !CONTROL_CHAR_PATTERN.test(value) && EMAIL_PATTERN.test(value);
};

const isMissingComponentFunctionError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : Predicate.isString(error) ? error : "";
  return /(?:no such export|could(?: not|n't) find (?:public |internal )?function|could not find module for:|function not found|not a function)/i.test(message);
};

const isOrganizationResourceEnabled = (maybeEnabled: Option.Option<ReadonlyArray<EnabledResource>>): boolean => {
  return Option.match(maybeEnabled, {
    onNone: () => true,
    onSome: (enabled) => enabled.some((entry) => entry.provider === GIT_HOST_PROVIDER && entry.resourceType === GIT_HOST_ORGANIZATION_RESOURCE),
  });
};

const matchesOwnerReach = (entry: string, ownerLower: string, maybeImmutableId: Option.Option<string>): boolean => {
  return entry === "*" || entry.toLowerCase() === ownerLower || Option.exists(maybeImmutableId, (immutableId) => entry === immutableId);
};

const reachesOwner = (maybeReach: Option.Option<ReadonlyArray<string>>, owner: string, maybeImmutableId: Option.Option<string>): boolean => {
  const ownerLower = owner.toLowerCase();
  return Option.match(maybeReach, {
    onNone: () => true,
    onSome: (reach) => reach.some((entry) => matchesOwnerReach(entry, ownerLower, maybeImmutableId)),
  });
};

const cleanReason = (raw: string, fallback: string): string => {
  const trimmed = raw.trim();
  return trimmed.length > 0 && !CONTROL_CHAR_PATTERN.test(trimmed) ? trimmed : fallback;
};

const refused = (reason: string): ResolveGitAuthorResult => ({ status: "refused", reason });

const unavailable = (code: GitAuthorUnavailableCode, reason: string): ResolveGitAuthorResult => ({
  status: "unavailable",
  code,
  missing: [...GIT_AUTHOR_MISSING_BY_CODE[code]],
  reason,
});

const unsupportedConnector = (system: string): ResolveGitAuthorResult => {
  return unavailable("unsupported_connector", `Connector ${system} does not support reading verified Git commit authors.`);
};

const ConnectorUnavailableAnswer = Schema.Struct({
  status: Schema.Literal("unavailable"),
  maybeCode: Schema.OptionFromOptionalKey(GitAuthorUnavailableCodeSchema),
  maybeMissing: Schema.OptionFromOptionalKey(Schema.Array(GitAuthorFieldSchema)),
  reason: Schema.String,
}).pipe(Schema.encodeKeys({ maybeCode: "code", maybeMissing: "missing" }));

const ConnectorAuthorIdentityAnswer = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("found"),
    name: Schema.String,
    email: Schema.String,
  }),
  ConnectorUnavailableAnswer,
  Schema.Struct({
    status: Schema.Literal("missing"),
  }),
  Schema.Struct({
    status: Schema.Literal("refused"),
    reason: Schema.String,
  }),
]);

/**
 * Member-authorized read-only Git commit author resolution (`connectors:resolveGitAuthor`).
 *
 * Authenticates exclusively through `resolvePersonCaller` and `authorizePersonCapability` (`connectors:read`,
 * `ownerOnlyFallback: false`), verifies the declared `git-host.organization` owner (requiring no repository
 * declaration), rechecks the exact selected active connection with zero fallback, calls the connector's read-only
 * `organizations:authorIdentity` action without issuing tokens or touching signing keys, and returns a strictly
 * whitelisted author pair or typed refusal/unavailability.
 */
export const gitAuthorFunctions = (input: GitAuthorFunctionsInput) => {
  const { organization, components } = input;

  return {
    resolveGitAuthor: action({
      args: resolveGitAuthorArgsFields,
      returns: resolveGitAuthorResultValidator,
      handler: async (ctx, args): Promise<ResolveGitAuthorResult> => {
        const who = await resolvePersonCaller(ctx, { organization, sessionToken: args.sessionToken });
        if (who.status !== "allowed") return refused(who.reason);

        const canRead = await authorizePersonCapability(ctx, {
          organization,
          person: who.caller,
          teams: input,
          capability: "connectors:read",
          ownerOnlyFallback: false,
        });
        if (!canRead) return refused("Only a member of this organization may read its connectors.");

        if (!isValidOwner(args.owner)) return refused("Expected a valid Git host organization owner.");
        if (!isValidConnectionSpecifier(args.connection)) return refused("Expected a valid connection specifier.");

        const ownerLower = args.owner.toLowerCase();
        const matchingDeclared = input.declaredResources.filter((resource) => {
          return (
            resource.provider === GIT_HOST_PROVIDER &&
            resource.resourceType === GIT_HOST_ORGANIZATION_RESOURCE &&
            resource.id !== "*" &&
            resource.id.toLowerCase() === ownerLower
          );
        });
        if (matchingDeclared.length === 0) {
          return refused(`Git host organization "${args.owner}" is not declared for this organization.`);
        }

        const state = await readCliState(ctx, input.module);
        const catalog = await readCatalog(ctx, input, state);
        const maybeActive = findNamed(catalog.active, args.connection);
        if (Option.isNone(maybeActive)) {
          return refused(`Connection ${args.connection} is not an active connection of this organization.`);
        }
        const active = maybeActive.value;

        const maybeDeclared = Array.findFirst(matchingDeclared, (resource) => resource.connector.mount === active.connector.mount);
        if (Option.isNone(maybeDeclared)) {
          return refused(`Connection ${active.connectionId} on mount ${active.connector.mount} does not match declared Git host organization "${args.owner}".`);
        }
        const declared = maybeDeclared.value;

        if (!connectionProvides(active, GIT_HOST_ORGANIZATION_TARGET)) {
          return refused(`Connection ${active.connectionId} does not provide ${GIT_HOST_PROVIDER}.${GIT_HOST_ORGANIZATION_RESOURCE}.`);
        }

        if (!isOrganizationResourceEnabled(active.maybeEnabledResources)) {
          return refused(`Connection ${active.connectionId} does not enable ${GIT_HOST_PROVIDER}.${GIT_HOST_ORGANIZATION_RESOURCE}.`);
        }

        const immutableResolved = resolveImmutableId({
          declaredResources: input.declaredResources,
          matchedGrants: [],
          connectorMount: active.connector.mount,
          provider: GIT_HOST_PROVIDER,
          resourceType: GIT_HOST_ORGANIZATION_RESOURCE,
          instance: declared.id,
        });
        if (Result.isFailure(immutableResolved)) return refused(immutableResolved.failure);

        if (!reachesOwner(active.maybeReach, declared.id, immutableResolved.success)) {
          return refused(`Connection ${active.connectionId} does not reach Git host organization "${declared.id}".`);
        }
        const targetId = Option.getOrElse(immutableResolved.success, () => declared.id);

        const maybeSchemaResourceType = Option.flatMap(active.maybeProviders, (providers) => {
          const maybeProvider = Array.findFirst(providers, (one) => one.provider === GIT_HOST_PROVIDER);
          return Option.flatMap(maybeProvider, ({ resourceTypes }) => Array.findFirst(resourceTypes, ({ name }) => name === GIT_HOST_ORGANIZATION_RESOURCE));
        });
        const maybeSchemaOperation = Option.flatMap(maybeSchemaResourceType, ({ operations }) => {
          return Array.findFirst(operations, (op) => op.name === AUTHOR_IDENTITY_OPERATION);
        });
        if (Option.isSome(maybeSchemaResourceType) && Option.isNone(maybeSchemaOperation)) {
          return unsupportedConnector(active.connector.identity.system);
        }

        const moduleName = Option.match(maybeSchemaResourceType, {
          onNone: () => (declared.module.trim().length > 0 ? declared.module : DEFAULT_ORGANIZATION_MODULE),
          onSome: ({ module }) => (module.trim().length > 0 ? module : DEFAULT_ORGANIZATION_MODULE),
        });
        const maybeExecution = Option.flatMap(maybeSchemaOperation, (op) => Option.fromUndefinedOr(op.execution));
        const execution = Option.getOrElse(maybeExecution, () => "action" as const);
        const at = { mount: active.connector.mount, module: moduleName, name: AUTHOR_IDENTITY_OPERATION };
        const callArgs = { connection: active.componentConnection, organization, id: targetId };

        let rawAnswer: unknown;
        try {
          switch (execution) {
            case "query": {
              const maybeQuery = findComponentFunction<"query">(components, at);
              if (Option.isNone(maybeQuery)) return unsupportedConnector(active.connector.identity.system);
              rawAnswer = await ctx.runQuery(maybeQuery.value, callArgs);
              break;
            }
            case "mutation": {
              const maybeMutation = findComponentFunction<"mutation">(components, at);
              if (Option.isNone(maybeMutation)) return unsupportedConnector(active.connector.identity.system);
              rawAnswer = await ctx.runMutation(maybeMutation.value, callArgs);
              break;
            }
            case "action": {
              const maybeAction = findComponentFunction<"action">(components, at);
              if (Option.isNone(maybeAction)) return unsupportedConnector(active.connector.identity.system);
              rawAnswer = await ctx.runAction(maybeAction.value, callArgs);
              break;
            }
          }
        } catch (error) {
          if (isMissingComponentFunctionError(error)) return unsupportedConnector(active.connector.identity.system);
          return unavailable("provider_unavailable", `Reading the Git commit author from ${active.connector.identity.system} failed.`);
        }

        const maybeDecoded = Schema.decodeUnknownOption(ConnectorAuthorIdentityAnswer)(rawAnswer);
        if (Option.isNone(maybeDecoded)) {
          return unavailable("provider_unavailable", `Connector ${active.connector.identity.system} returned an unreadable Git author response.`);
        }
        const decoded = maybeDecoded.value;
        switch (decoded.status) {
          case "found": {
            const nameBlank = decoded.name.trim().length === 0;
            const emailBlank = decoded.email.trim().length === 0;
            if (nameBlank && emailBlank) {
              return unavailable("missing_author", "The selected Git host connection has no verified commit author name or email.");
            }
            if (nameBlank) {
              return unavailable("missing_name", "The selected Git host connection has no verified commit author name.");
            }
            if (emailBlank) {
              return unavailable("missing_email", "The selected Git host connection has no verified commit author email.");
            }
            if (!isValidAuthorName(decoded.name) || !isValidAuthorEmail(decoded.email)) {
              return unavailable("provider_unavailable", `Connector ${active.connector.identity.system} returned an invalid Git commit author.`);
            }
            return {
              status: "resolved",
              author: { name: decoded.name, email: decoded.email },
              connectionId: active.connectionId,
              mount: active.connector.mount,
            };
          }
          case "unavailable": {
            const code = Option.getOrElse(decoded.maybeCode, () => "provider_unavailable" as const);
            return unavailable(code, cleanReason(decoded.reason, "The selected Git host connection could not provide a verified commit author."));
          }
          case "missing":
            return refused(`Git host organization "${declared.id}" was not found through connection ${active.connectionId}.`);
          case "refused":
            return refused(cleanReason(decoded.reason, "The Git host connector refused to read the commit author."));
        }
      },
    }),
  };
};
