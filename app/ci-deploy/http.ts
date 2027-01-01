import { makeFunctionReference, type DefaultFunctionArgs } from "convex/server";
import { Array, Option, Record, Schema } from "effect";
import { pipelineIdentitiesOf } from "../ci-gate/claims";
import { ciArguments, ciOrganizationDeployOperation, verifiedPipelineIdentity, type CiOrganizationDeployOperation } from "../ci-gate/http";
import type { InstalledConnector } from "../connectors/inventory";
import {
  CI_DEPLOY_FINALIZE_PATH,
  CI_DEPLOY_KEY_NOT_CONFIGURED_REASON,
  CI_DEPLOY_PUSH_PATH,
  CI_DEPLOY_UPLOAD_URL_PATH,
  CiDeployFinalizeHttpArgsSchema,
  hasConfiguredOrganizationDeployKey,
} from "./protocol";

export interface CiDeployHttpOptions {
  readonly pushModule: string;
  readonly finalizeModule: string;
  readonly installed: ReadonlyArray<InstalledConnector>;
}

export const CI_DEPLOY_HTTP_DEFAULTS: CiDeployHttpOptions = {
  pushModule: "ciDeployNode",
  finalizeModule: "ciDeploy",
  installed: [],
};

const isOptionalBoolean = (value: unknown): boolean => Option.isNone(Option.fromUndefinedOr(value)) || typeof value === "boolean";
const decodeBoolean = Schema.decodeUnknownOption(Schema.Boolean);
const decodeNonEmptyString = Schema.decodeUnknownOption(Schema.NonEmptyString);
const decodeFinalizeHttpArgs = Schema.decodeUnknownOption(CiDeployFinalizeHttpArgsSchema);
const encodeFinalizeHttpArgs = Schema.encodeSync(CiDeployFinalizeHttpArgsSchema);

/**
 * Extracts the OIDC-verified repository (`owner/name`) from the verified pipeline identity attached by `installCiHttp`,
 * respecting connector-declared claim names when `installed` connectors are supplied.
 */
const verifiedRepositoryFromIdentity = (identity: Readonly<Record<string, unknown>>, installed: ReadonlyArray<InstalledConnector>): Option.Option<string> => {
  const claimName = Option.match(
    Array.findFirst(pipelineIdentitiesOf(installed), ({ issuer }) => issuer === identity["issuer"]),
    {
      onNone: () => "repository",
      onSome: ({ claims }) => claims.repository,
    },
  );
  return decodeNonEmptyString(identity[claimName]);
};

/**
 * Organization-deploy-only HTTP operations (`/ci/deploy/upload-url`, `/ci/deploy/push`, `/ci/deploy/finalize`), each
 * gated by `ciOrganizationDeployOperation` (verified GitHub Actions OIDC token matching this server's recorded
 * `ORGANIZATION_SOURCE_REPOSITORY_ID` on `refs/heads/main`).
 */
export const ciDeployHttpOperations = (options: CiDeployHttpOptions = CI_DEPLOY_HTTP_DEFAULTS): Readonly<Record<string, CiOrganizationDeployOperation>> => {
  const pushRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>(`${options.pushModule}:push`);
  const finalizeRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>(`${options.finalizeModule}:finalize`);

  return {
    [CI_DEPLOY_UPLOAD_URL_PATH]: ciOrganizationDeployOperation(async (ctx) => {
      if (!hasConfiguredOrganizationDeployKey()) {
        return { status: "refused" as const, reason: CI_DEPLOY_KEY_NOT_CONFIGURED_REASON };
      }
      const uploadUrl = await ctx.storage.generateUploadUrl();
      return { status: "ready" as const, uploadUrl };
    }, {}),

    [CI_DEPLOY_PUSH_PATH]: ciOrganizationDeployOperation(
      async (ctx, args: { readonly storageId: string; readonly dryRun: unknown; readonly message: unknown }) => {
        const dryRun = Option.getOrElse(decodeBoolean(args.dryRun), () => false);
        const maybeMessage = decodeNonEmptyString(args.message);
        return await ctx.runAction(pushRef, {
          storageId: args.storageId,
          dryRun,
          ...Record.getSomes({ message: maybeMessage }),
        });
      },
      {
        storageId: ciArguments.string,
        dryRun: isOptionalBoolean,
        message: ciArguments.optionalString,
      },
    ),

    [CI_DEPLOY_FINALIZE_PATH]: ciOrganizationDeployOperation(
      async (
        ctx,
        rawArgs: {
          readonly sessionSyncSecret: unknown;
          readonly connect: unknown;
          readonly pendingGitHostHandoff: unknown;
          readonly creatorAccountId: unknown;
          readonly setupResources: unknown;
          readonly bindings: unknown;
          readonly setupBindings: unknown;
        },
      ) => {
        const maybeDecoded = decodeFinalizeHttpArgs(rawArgs);
        if (Option.isNone(maybeDecoded)) return;
        if (!hasConfiguredOrganizationDeployKey()) {
          return { status: "refused" as const, reason: CI_DEPLOY_KEY_NOT_CONFIGURED_REASON };
        }
        const maybeVerifiedRepo = Option.flatMap(verifiedPipelineIdentity(ctx), (identity) => verifiedRepositoryFromIdentity(identity, options.installed));
        if (Option.isNone(maybeVerifiedRepo)) {
          throw new Error("Verified pipeline identity does not include a repository claim.");
        }
        const encodedArgs = encodeFinalizeHttpArgs(maybeDecoded.value);
        return await ctx.runAction(finalizeRef, {
          ...encodedArgs,
          verifiedRepository: maybeVerifiedRepo.value,
        });
      },
      {
        sessionSyncSecret: ciArguments.optionalString,
        connect: ciArguments.optional,
        pendingGitHostHandoff: ciArguments.optional,
        creatorAccountId: ciArguments.optionalString,
        setupResources: ciArguments.optional,
        bindings: ciArguments.optional,
        setupBindings: ciArguments.optional,
      },
    ),
  };
};
