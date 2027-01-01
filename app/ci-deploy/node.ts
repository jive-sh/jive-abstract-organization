import { brotliCompress, constants as zlibConstants } from "node:zlib";
import { internalActionGeneric, type ActionBuilder, type GenericDataModel } from "convex/server";
import { v } from "convex/values";
import { Option, Predicate, Result, Schema } from "effect";
import {
  CI_DEPLOY_KEY_NOT_CONFIGURED_REASON,
  FinishPushDiffSchema,
  ORGANIZATION_DEPLOY_KEY_VARIABLE,
  WaitForSchemaStatusSchema,
  ciDeployPushResultValidator,
  resolveLoopbackCloudOrigin,
  sanitizeDeployError,
  type CiDeployPushResult,
  type CiDeployPushSuccess,
  type FinishPushDiff,
} from "./protocol";

const internalAction: ActionBuilder<GenericDataModel, "internal"> = internalActionGeneric;

const WAIT_FOR_SCHEMA_STEP_TIMEOUT_MS = 10_000;
const WAIT_FOR_SCHEMA_POLL_DELAY_MS = 500;
const DEFAULT_SCHEMA_TIMEOUT_MS = 120_000;

const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));
const decodeWaitStatus = Schema.decodeUnknownOption(WaitForSchemaStatusSchema);
const decodeFinishPushDiff = Schema.decodeUnknownOption(FinishPushDiffSchema);

/** Brotli-compresses UTF-8 JSON text with text mode and quality 4 for Convex `/api/deploy2/*` requests. */
export const defaultBrotliCompress = (input: string): Promise<Uint8Array<ArrayBuffer>> =>
  new Promise((resolve, reject) => {
    brotliCompress(
      Buffer.from(input, "utf8"),
      {
        params: {
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
        },
      },
      (error, result) => {
        const maybeError = Option.fromNullOr(error);
        if (Option.isSome(maybeError)) {
          reject(maybeError.value);
          return;
        }
        const copy = new Uint8Array(new ArrayBuffer(result.byteLength));
        copy.set(result);
        resolve(copy);
      },
    );
  });

const defaultSleep = (ms: number): Promise<boolean> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(true), ms);
  });

export interface ExecuteDeploy2PushDependencies {
  readonly fetchFn: typeof fetch;
  readonly compressFn: (input: string) => Promise<Uint8Array<ArrayBuffer>>;
  readonly sleepFn: (ms: number) => Promise<unknown>;
  readonly nowFn: () => number;
  readonly schemaTimeoutMs: number;
}

export const EXECUTE_DEPLOY2_PUSH_DEFAULTS: ExecuteDeploy2PushDependencies = {
  fetchFn: fetch,
  compressFn: defaultBrotliCompress,
  sleepFn: defaultSleep,
  nowFn: () => Date.now(),
  schemaTimeoutMs: DEFAULT_SCHEMA_TIMEOUT_MS,
};

export interface ExecuteDeploy2PushInput extends ExecuteDeploy2PushDependencies {
  readonly cloudOrigin: string;
  readonly deployKey: string;
  readonly rawBundleJson: string;
  readonly dryRun: boolean;
  readonly maybeMessage: Option.Option<string>;
}

const parseJsonRecord = (raw: string, label: string): Readonly<Record<string, unknown>> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${label} is not valid JSON.`);
  }
  if (!Predicate.isObject(parsed) || globalThis.Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  const maybeRecord = decodeRecord(parsed);
  if (Option.isNone(maybeRecord)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return maybeRecord.value;
};

const summarizeFinishDiff = (diff: FinishPushDiff): { readonly changedComponents: number; readonly addedModules: number; readonly removedModules: number } => {
  const source = Option.getOrElse(diff.diff, () => ({
    added: diff.added,
    removed: diff.removed,
    componentDiffs: diff.componentDiffs,
  }));
  let addedModules = Option.match(source.added, { onNone: () => 0, onSome: (items) => items.length });
  let removedModules = Option.match(source.removed, { onNone: () => 0, onSome: (items) => items.length });
  const componentEntries = Option.match(source.componentDiffs, {
    onNone: () => [],
    onSome: (record) => Object.values(record),
  });
  for (const entry of componentEntries) {
    const modules = Option.getOrElse(entry.moduleDiff, () => ({ added: entry.added, removed: entry.removed }));
    addedModules += Option.match(modules.added, { onNone: () => 0, onSome: (items) => items.length });
    removedModules += Option.match(modules.removed, { onNone: () => 0, onSome: (items) => items.length });
  }
  const changedComponents = componentEntries.length > 0 ? componentEntries.length : addedModules + removedModules > 0 ? 1 : 0;
  return { changedComponents, addedModules, removedModules };
};

const postDeploy2 = async (input: {
  readonly url: string;
  readonly step: string;
  readonly deployKey: string;
  readonly body: string | Uint8Array<ArrayBuffer>;
  readonly compressed: boolean;
  readonly fetchFn: typeof fetch;
}): Promise<unknown> => {
  const { url, step, deployKey, body, compressed, fetchFn } = input;
  const maybeKey = Option.some(deployKey);
  const headers: Record<string, string> = {
    "Authorization": `Convex ${deployKey}`,
    "Content-Type": "application/json",
    ...(compressed ? { "Content-Encoding": "br" } : {}),
  };
  const responseOutcome = await fetchFn(url, {
    method: "POST",
    headers,
    body,
    redirect: "error",
  }).then(
    (res) => Result.succeed(res),
    (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      return Result.fail(`Convex deploy2 ${step} request failed: ${sanitizeDeployError(detail, maybeKey)}`);
    },
  );
  if (Result.isFailure(responseOutcome)) {
    throw new Error(responseOutcome.failure);
  }
  const response = responseOutcome.success;
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    const suffix = text.trim().length > 0 ? `: ${text.trim().slice(0, 1024)}` : "";
    throw new Error(sanitizeDeployError(`Convex deploy2 ${step} failed with HTTP ${response.status}${suffix}`, maybeKey));
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Convex deploy2 ${step} returned invalid JSON.`);
  }
};

/**
 * Executes the Convex `/api/deploy2` loopback push sequence (`start_push` -> `wait_for_schema` -> `finish_push`),
 * overwriting `adminKey` with the server's own deploy key, forcing `forCodegen: false`, compressing `start_push` and
 * `finish_push` with Brotli, and sanitizing all error output so the deploy key never leaks.
 */
export const executeDeploy2Push = async (input: ExecuteDeploy2PushInput): Promise<CiDeployPushSuccess> => {
  const { cloudOrigin, deployKey, rawBundleJson, dryRun, maybeMessage, fetchFn, compressFn, sleepFn, nowFn, schemaTimeoutMs } = input;
  const maybeKey = Option.some(deployKey);
  const runPush = async (): Promise<CiDeployPushSuccess> => {
    const bundle = parseJsonRecord(rawBundleJson, "Deploy bundle");
    const startPushPayload = {
      ...bundle,
      adminKey: deployKey,
      forCodegen: false,
      dryRun,
    };
    const compressedStartPush = await compressFn(JSON.stringify(startPushPayload));
    const rawStartPush = await postDeploy2({
      url: `${cloudOrigin}/api/deploy2/start_push`,
      step: "start_push",
      deployKey,
      body: compressedStartPush,
      compressed: true,
      fetchFn,
    });
    const maybeStartPush = decodeRecord(rawStartPush);
    if (Option.isNone(maybeStartPush) || globalThis.Array.isArray(rawStartPush)) {
      throw new Error("Convex deploy2 start_push returned an unreadable response.");
    }
    const startPush = maybeStartPush.value;
    const maybeSchemaChange = Object.hasOwn(startPush, "schemaChange") ? Option.fromUndefinedOr(startPush["schemaChange"]) : Option.none();
    if (Option.isNone(maybeSchemaChange)) {
      throw new Error("Convex deploy2 start_push response is missing schemaChange.");
    }

    const deadline = nowFn() + schemaTimeoutMs;
    while (true) {
      if (nowFn() > deadline) {
        throw new Error(`Timed out waiting for Convex schema validation after ${schemaTimeoutMs}ms.`);
      }
      const rawWait = await postDeploy2({
        url: `${cloudOrigin}/api/deploy2/wait_for_schema`,
        step: "wait_for_schema",
        deployKey,
        body: JSON.stringify({
          adminKey: deployKey,
          schemaChange: maybeSchemaChange.value,
          timeoutMs: WAIT_FOR_SCHEMA_STEP_TIMEOUT_MS,
        }),
        compressed: false,
        fetchFn,
      });
      const maybeWaitStatus = decodeWaitStatus(rawWait);
      if (Option.isNone(maybeWaitStatus)) {
        throw new Error("Convex deploy2 wait_for_schema returned an unreadable status.");
      }
      const status = maybeWaitStatus.value;
      if (status.type === "complete") {
        break;
      }
      if (status.type === "failed") {
        const detail = Option.getOrElse(status.error, () => "schema validation failed");
        throw new Error(`Convex deploy2 schema validation failed: ${sanitizeDeployError(detail, maybeKey)}`);
      }
      if (status.type === "raceDetected") {
        throw new Error("Convex deploy2 schema validation failed due to a concurrent deploy (raceDetected).");
      }
      if (nowFn() >= deadline) {
        throw new Error(`Timed out waiting for Convex schema validation after ${schemaTimeoutMs}ms.`);
      }
      await sleepFn(WAIT_FOR_SCHEMA_POLL_DELAY_MS);
    }

    if (dryRun) {
      return {
        status: "pushed",
        dryRun: true,
        changedComponents: 0,
        addedModules: 0,
        removedModules: 0,
      };
    }

    const finishPushPayload = {
      adminKey: deployKey,
      startPush,
      dryRun: false,
      ...(Option.isSome(maybeMessage) ? { message: maybeMessage.value } : {}),
    };
    const compressedFinishPush = await compressFn(JSON.stringify(finishPushPayload));
    const rawFinishPush = await postDeploy2({
      url: `${cloudOrigin}/api/deploy2/finish_push`,
      step: "finish_push",
      deployKey,
      body: compressedFinishPush,
      compressed: true,
      fetchFn,
    });
    const maybeDiff = decodeFinishPushDiff(rawFinishPush);
    if (Option.isNone(maybeDiff)) {
      throw new Error("Convex deploy2 finish_push returned an unreadable diff.");
    }
    const counts = summarizeFinishDiff(maybeDiff.value);
    return {
      status: "pushed",
      dryRun: false,
      ...counts,
    };
  };
  const outcome = await runPush().then(
    (res) => Result.succeed(res),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return Result.fail(sanitizeDeployError(message, maybeKey));
    },
  );
  if (Result.isFailure(outcome)) {
    throw new Error(outcome.failure);
  }
  return outcome.success;
};

/**
 * Node-only (`"use node"`) internal action factory for pushing a compiled Convex bundle from storage to the server's
 * own loopback `/api/deploy2/*` endpoints. Always deletes the uploaded bundle from storage in a `finally` block.
 */
export const ciDeployPushFunctions = (options: ExecuteDeploy2PushDependencies = EXECUTE_DEPLOY2_PUSH_DEFAULTS) => ({
  push: internalAction({
    args: {
      storageId: v.id("_storage"),
      dryRun: v.boolean(),
      message: v.optional(v.string()),
    },
    returns: ciDeployPushResultValidator,
    handler: async (ctx, args): Promise<CiDeployPushResult> => {
      try {
        const maybeDeployKey = Option.filter(
          Option.map(Option.fromUndefinedOr(process.env[ORGANIZATION_DEPLOY_KEY_VARIABLE]), (value) => value.trim()),
          (value) => value.length > 0,
        );
        if (Option.isNone(maybeDeployKey)) {
          return { status: "refused", reason: CI_DEPLOY_KEY_NOT_CONFIGURED_REASON };
        }
        const cloudOrigin = resolveLoopbackCloudOrigin(process.env);
        if (Result.isFailure(cloudOrigin)) {
          throw new Error(cloudOrigin.failure);
        }
        const maybeBlob = Option.fromNullOr(await ctx.storage.get(args.storageId));
        if (Option.isNone(maybeBlob)) {
          throw new Error("Uploaded deploy bundle was not found in storage.");
        }
        const rawBundleJson = await maybeBlob.value.text();
        return await executeDeploy2Push({
          ...options,
          cloudOrigin: cloudOrigin.success,
          deployKey: maybeDeployKey.value,
          rawBundleJson,
          dryRun: args.dryRun,
          maybeMessage: Option.fromUndefinedOr(args.message),
        });
      } finally {
        try {
          await ctx.storage.delete(args.storageId);
        } catch {
          // Storage cleanup errors must not mask the deploy push result or failure.
        }
      }
    },
  }),
});
