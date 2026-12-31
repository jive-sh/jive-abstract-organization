import {
  actionGeneric,
  createFunctionHandle,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  type ActionBuilder,
  type DataModelFromSchemaDefinition,
  type DefaultFunctionArgs,
  type GenericActionCtx,
  type MutationBuilder,
  type QueryBuilder,
  type SchemaDefinition,
} from "convex/server";
import { ConvexError, v, type Infer } from "convex/values";
import { Array, Option, Schema } from "effect";
import { setupStepFlowAnswer, type SetupStepFlowAnswer } from "jive-abstract-connector";
import { resolvePersonCaller } from "../callers";
import { signOrganizationPasskey, type keyTables } from "../keys/index";
import { authorizePersonCapability, type TeamAuthSettings } from "../teams/index";
import { componentFunction, findComponentFunction } from "./component-function";
import { Refused } from "./connection-answers";
import { ConnectorInventory, type InstalledConnector } from "./inventory";
import { NOOP_CONNECTOR_TELEMETRY_EMITTER, type ConnectorSetupStepOutcome, type ConnectorTelemetryEmitter } from "./telemetry";

/**
 * How the organization's connectors use its passkey, for any connector and any site. A connector's identity declares the
 * sites it may ask a signature for (`passkeySites`), and this server holds it to them:
 *
 * 1. Each deploy (`configurePasskeySigners`) gives every connector that declares a site a handle to `signPasskey` and a
 *    new random key of its own. This server keeps only the key's hash, beside the connector's mount.
 * 2. `signPasskey` finds the mount by that key, reads what the connector installed there declares now, and signs only
 *    for one of those sites. The bytes signed must name the same site (`signOrganizationPasskey`).
 *
 * So a connector gets no signature for a site it didn't declare, whatever its code asks. It can't pass for another
 * connector either: it never sees another's key, and a handle says nothing of who runs it.
 */

type SignerModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof keyTables, true>>;
const action: ActionBuilder<SignerModel, "public"> = actionGeneric;
const mutation: MutationBuilder<SignerModel, "public"> = mutationGeneric;
const internalAction: ActionBuilder<SignerModel, "internal"> = internalActionGeneric;
const internalMutation: MutationBuilder<SignerModel, "internal"> = internalMutationGeneric;
const internalQuery: QueryBuilder<SignerModel, "internal"> = internalQueryGeneric;

/** One setup step of an account, as its connector lists it (`setupStepState` in jive-abstract-connector). */
export const OrganizationPasskeySetupStep = Schema.Struct({
  _tag: Schema.Literal("OrganizationPasskey"),
  step: Schema.String,
  rpId: Schema.String,
  instructions: Schema.String,
  url: Schema.OptionFromOptionalKey(Schema.String),
  signerConfigured: Schema.Boolean,
  completedAt: Schema.OptionFromOptionalKey(Schema.Number),
});

export const OrganizationSshKeySetupStep = Schema.Struct({
  _tag: Schema.Literal("OrganizationSshKey"),
  step: Schema.String,
  keyTitle: Schema.String,
  instructions: Schema.String,
  url: Schema.OptionFromOptionalKey(Schema.String),
  sshPublicKey: Schema.OptionFromOptionalKey(Schema.String),
  canAutomate: Schema.OptionFromOptionalKey(Schema.Boolean),
  completedAt: Schema.OptionFromOptionalKey(Schema.Number),
});

export const SetupStep = Schema.Union([OrganizationPasskeySetupStep, OrganizationSshKeySetupStep]);
export type SetupStep = typeof SetupStep.Type;

/** One account's passkey step as apps before 0.76.0 read it. */
export const passkeySetupValidator = v.object({
  rpId: v.string(),
  tfaSetupUrl: v.union(v.string(), v.null()),
  instructions: v.string(),
  signerConfigured: v.boolean(),
  verified: v.boolean(),
  verifiedAt: v.union(v.number(), v.null()),
});
export type PasskeySetup = Infer<typeof passkeySetupValidator>;
const encodePasskeySetup = Schema.encodeSync(
  Schema.Struct({
    rpId: Schema.String,
    tfaSetupUrl: Schema.OptionFromNullOr(Schema.String),
    instructions: Schema.String,
    signerConfigured: Schema.Boolean,
    verified: Schema.Boolean,
    verifiedAt: Schema.OptionFromNullOr(Schema.Number),
  }),
);

export const passkeySetupOf = (setup: ReadonlyArray<SetupStep>): Option.Option<PasskeySetup> =>
  Option.map(
    Array.findFirst(setup, (one) => one._tag === "OrganizationPasskey"),
    ({ rpId, url, instructions, signerConfigured, completedAt }) =>
      encodePasskeySetup({
        rpId,
        tfaSetupUrl: url,
        instructions,
        signerConfigured,
        verified: Option.isSome(completedAt),
        verifiedAt: completedAt,
      }),
  );

export const configurePasskeySignersResultValidator = v.object({
  configured: v.array(v.string()),
  skipped: v.array(v.string()),
});
export type ConfigurePasskeySignersResult = Infer<typeof configurePasskeySignersResultValidator>;

const setupStepArgs = v.object({ connectionId: v.string(), step: v.string(), sessionToken: v.string() });
type SetupStepArgs = Infer<typeof setupStepArgs>;

export const completeSetupStepResultValidator = v.union(
  v.object({ status: v.literal("completed") }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);
export type CompleteSetupStepResult = Infer<typeof completeSetupStepResultValidator>;

/** What a connector's `connection.forOrganization` answers that this reads. One older than jive-abstract-connector 0.14.0 names no setup. */
const AccountsWithSetup = Schema.Array(
  Schema.Struct({
    connection: Schema.String,
    setup: Schema.OptionFromOptionalKey(Schema.Array(SetupStep)),
  }),
);
/** What a connector's `connection.completeSetupStep` answers. */
const SetupStepAnswer = Schema.Union([Schema.Struct({ status: Schema.Literal("completed") }), Schema.Struct({ status: Schema.Literal("missing") }), Refused]);
const SetupFlowAnswer = Schema.Union([
  SetupStepAnswer,
  Schema.Struct({
    status: Schema.Literal("waiting"),
    requestId: Schema.String,
    step: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("device-code"),
        verificationUrl: Schema.String,
        verificationUrlComplete: Schema.optionalKey(Schema.String),
        userCode: Schema.String,
        expiresAt: Schema.Number,
        pollAfterMs: Schema.Number,
      }),
      Schema.Struct({ kind: Schema.Literal("oauth-pkce"), authorizationUrl: Schema.String, expiresAt: Schema.Number, pollAfterMs: Schema.Number }),
    ]),
  }),
]);
const MaybeMount = Schema.OptionFromNullOr(Schema.String);
const MaybePasskey = Schema.OptionFromNullOr(Schema.Struct({ credentialId: Schema.String }));
const KeyStateSsh = Schema.Struct({ sshKey: Schema.OptionFromNullOr(Schema.Struct({ publicKey: Schema.String })) });

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

const refused = (reason: string): { readonly status: "refused"; readonly reason: string } => ({ status: "refused", reason });
const NOT_CONNECTED = refused("That account is not connected.");
const NO_AUTOMATION = refused("This connector doesn't support automated setup for this step.");

/** The sites a connector may ask signatures for: none for one built before identities declared them. */
const passkeySitesOf = ({ identity }: InstalledConnector): ReadonlyArray<string> => (Array.isArray(identity.passkeySites) ? identity.passkeySites : []);

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const hashOf = async (key: string): Promise<string> => base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))));

const passkeySiteRefused = (message: string) => new ConvexError({ tag: "PasskeySiteRefused", message });

type RefusedReply = { readonly status: "refused"; readonly reason: string };

type SetupStepOutcomeInput = { readonly status: "completed" } | { readonly status: "waiting" } | { readonly status: "missing" } | RefusedReply;

const setupFlowOutcomeOf = (answer: SetupStepOutcomeInput): { readonly outcome: ConnectorSetupStepOutcome; readonly maybeReason: Option.Option<string> } => {
  if (answer.status === "completed") return { outcome: "completed", maybeReason: Option.none() };
  if (answer.status === "waiting") return { outcome: "waiting", maybeReason: Option.none() };
  if (answer.status === "missing") return { outcome: "missing", maybeReason: Option.some(NOT_CONNECTED.reason) };
  return { outcome: "refused", maybeReason: Option.some(answer.reason) };
};

export const passkeyConnectorFunctions = (
  input: TeamAuthSettings & {
    readonly organization: string;
    readonly installed: ReadonlyArray<InstalledConnector>;
    readonly components: Readonly<Record<string, object>>;
    /** The Convex module exporting the organization's keys. */
    readonly keysModule: string;
    /** The Convex module exporting these functions. */
    readonly module: string;
  },
  emitTelemetry: ConnectorTelemetryEmitter = NOOP_CONNECTOR_TELEMETRY_EMITTER,
) => {
  const { organization, components, keysModule } = input;
  const storeSigners = makeFunctionReference<"mutation", DefaultFunctionArgs, ConfigurePasskeySignersResult>(`${input.module}:_storePasskeySigners`);
  const signerMount = makeFunctionReference<"query", { keyHash: string }, unknown>(`${input.module}:_passkeySignerMount`);
  const signPasskey = makeFunctionReference<"action">(`${input.module}:signPasskey`);
  const lookupPasskey = makeFunctionReference<"query", { rpId: string }, unknown>(`${keysModule}:lookupPasskeyInternal`);
  const keyState = makeFunctionReference<"query", Record<string, never>, unknown>(`${keysModule}:_keyState`);
  const inventory = new ConnectorInventory(input);
  const findConnectionFunction = <Type extends "query" | "action">(mount: string, name: string) =>
    findComponentFunction<Type>(components, { mount, module: "connection", name });
  const systemOfMount = (mount: string): string =>
    Option.match(
      Array.findFirst(input.installed, (one) => one.mount === mount),
      { onNone: () => "", onSome: ({ identity }) => identity.system },
    );

  const prepareSetupStep = async (ctx: GenericActionCtx<SignerModel>, { connectionId, sessionToken, step }: SetupStepArgs, mode: "manual" | "automated") => {
    const who = await resolvePersonCaller(ctx, { organization, sessionToken });
    if (who.status !== "allowed") return { status: "unauthenticated", response: who } as const;
    const callerHolder = who.caller.holder;
    const refuseStep = (response: RefusedReply, connectorSystem: string, connectorMount: string, stepKind: string) =>
      ({ status: "refused", response, callerHolder, connectorSystem, connectorMount, stepKind }) as const;
    const canManage = await authorizePersonCapability(ctx, {
      organization,
      person: who.caller,
      teams: input,
      capability: "connectors:manage",
      ownerOnlyFallback: true,
    });
    if (!canManage) return refuseStep(refused("Only an owner of this organization may complete an account's setup."), "", "", "unknown");
    const maybeAddress = inventory.findAddress(connectionId);
    if (Option.isNone(maybeAddress)) return refuseStep(NOT_CONNECTED, "", "", "unknown");
    const {
      connector: { mount, identity },
      componentConnection: connection,
    } = maybeAddress.value;
    const connectorSystem = identity.system;
    const maybeList = findConnectionFunction<"query">(mount, "forOrganization");
    if (Option.isNone(maybeList)) return refuseStep(NOT_CONNECTED, connectorSystem, mount, "unknown");
    const accounts = Schema.decodeUnknownSync(AccountsWithSetup)(await ctx.runQuery(maybeList.value, { organization }));
    const maybeAccount = Array.findFirst(accounts, (one) => one.connection === connection);
    if (Option.isNone(maybeAccount)) return refuseStep(NOT_CONNECTED, connectorSystem, mount, "unknown");
    const maybeWanted = Option.flatMap(
      maybeAccount.value.setup,
      Array.findFirst((one) => one.step === step),
    );
    if (Option.isNone(maybeWanted)) return refuseStep(refused("That account has no such setup step."), connectorSystem, mount, "unknown");
    const wanted = maybeWanted.value;
    const stepKind = wanted._tag;
    if (mode === "automated" && (wanted._tag !== "OrganizationSshKey" || !Option.contains(wanted.canAutomate, true))) {
      return refuseStep(NO_AUTOMATION, connectorSystem, mount, stepKind);
    }
    const args = { connection, organization, step };
    if (wanted._tag === "OrganizationPasskey") {
      const maybePasskey = Schema.decodeUnknownSync(MaybePasskey)(await ctx.runQuery(lookupPasskey, { rpId: wanted.rpId }));
      if (Option.isNone(maybePasskey)) {
        return refuseStep(refused(`This organization has no passkey for ${wanted.rpId} yet.`), connectorSystem, mount, stepKind);
      }
      return { status: "ready", mount, connectorSystem, stepKind, callerHolder, args } as const;
    }
    const { sshKey: maybeSshKey } = Schema.decodeUnknownSync(KeyStateSsh)(await ctx.runQuery(keyState, {}));
    if (Option.isNone(maybeSshKey)) return refuseStep(refused("This organization has no SSH key yet."), connectorSystem, mount, stepKind);
    return { status: "ready", mount, connectorSystem, stepKind, callerHolder, args: { ...args, sshPublicKey: maybeSshKey.value.publicKey } } as const;
  };

  const automateSetupStep = async (
    ctx: GenericActionCtx<SignerModel>,
    args: SetupStepArgs,
    request: "start" | { readonly requestId: string },
  ): Promise<SetupStepFlowAnswer> => {
    const startedAt = Date.now();
    const operation = request === "start" ? "startSetupStep" : "pollSetupStep";
    const target = await prepareSetupStep(ctx, args, "automated");
    if (target.status === "unauthenticated") return target.response;
    if (target.status === "refused") {
      await emitTelemetry(ctx, {
        kind: "setup_step",
        operation,
        connectorSystem: target.connectorSystem,
        connectorMount: target.connectorMount,
        stepKind: target.stepKind,
        outcome: "refused",
        durationMs: Math.max(0, Date.now() - startedAt),
        maybeCallerHolder: Option.some(target.callerHolder),
        maybeReason: Option.some(target.response.reason),
      });
      return target.response;
    }
    const emitReady = async (outcome: ConnectorSetupStepOutcome, maybeReason: Option.Option<string>): Promise<void> => {
      await emitTelemetry(ctx, {
        kind: "setup_step",
        operation,
        connectorSystem: target.connectorSystem,
        connectorMount: target.mount,
        stepKind: target.stepKind,
        outcome,
        durationMs: Math.max(0, Date.now() - startedAt),
        maybeCallerHolder: Option.some(target.callerHolder),
        maybeReason,
      });
    };
    const name = request === "start" ? "startSetupStep" : "pollSetupStep";
    const maybeAction = findConnectionFunction<"action">(target.mount, name);
    if (Option.isNone(maybeAction)) {
      await emitReady("refused", Option.some(NO_AUTOMATION.reason));
      return NO_AUTOMATION;
    }
    const payload = request === "start" ? target.args : { ...target.args, requestId: request.requestId };
    try {
      const answer = Schema.decodeUnknownSync(SetupFlowAnswer)(await ctx.runAction(maybeAction.value, payload));
      const { outcome, maybeReason } = setupFlowOutcomeOf(answer);
      await emitReady(outcome, maybeReason);
      return answer;
    } catch (error) {
      // Convex's components proxy resolves even absent exports until the call runs.
      const missingExport = /no such export|could not find (?:public |internal )?function|not a function/i;
      if (error instanceof Error && error.message.includes(name) && missingExport.test(error.message)) {
        await emitReady("refused", Option.some(NO_AUTOMATION.reason));
        return NO_AUTOMATION;
      }
      await emitReady("error", Option.none());
      throw error;
    }
  };

  return {
    /**
     * Gives each installed connector that declares a passkey site its signer, with a new key, and forgets the keys of
     * connectors that declare none any more. Run on every deploy, after `keys:initialize`.
     */
    configurePasskeySigners: internalAction({
      args: {},
      returns: configurePasskeySignersResultValidator,
      handler: async (ctx): Promise<ConfigurePasskeySignersResult> => {
        const startedAt = Date.now();
        try {
          const signing = input.installed.filter((connector) => passkeySitesOf(connector).length > 0);
          // Made in an action, since a mutation's random values are seeded.
          const signers = await Promise.all(
            signing.map(async ({ mount }) => {
              const key = base64Url(crypto.getRandomValues(new Uint8Array(32)));
              return { mount, key, keyHash: await hashOf(key) };
            }),
          );
          const result = await ctx.runMutation(storeSigners, { signers });
          const durationMs = Math.max(0, Date.now() - startedAt);
          for (const mount of result.configured) {
            await emitTelemetry(ctx, {
              kind: "setup_step",
              operation: "configurePasskeySigners",
              connectorSystem: systemOfMount(mount),
              connectorMount: mount,
              stepKind: "passkey_signer_config",
              outcome: "completed",
              durationMs,
              maybeCallerHolder: Option.none(),
              maybeReason: Option.none(),
            });
          }
          for (const mount of result.skipped) {
            await emitTelemetry(ctx, {
              kind: "setup_step",
              operation: "configurePasskeySigners",
              connectorSystem: systemOfMount(mount),
              connectorMount: mount,
              stepKind: "passkey_signer_config",
              outcome: "skipped",
              durationMs,
              maybeCallerHolder: Option.none(),
              maybeReason: Option.some("connector does not accept passkey signer"),
            });
          }
          if (result.configured.length === 0 && result.skipped.length === 0) {
            await emitTelemetry(ctx, {
              kind: "setup_step",
              operation: "configurePasskeySigners",
              connectorSystem: "",
              connectorMount: "",
              stepKind: "passkey_signer_config",
              outcome: "completed",
              durationMs,
              maybeCallerHolder: Option.none(),
              maybeReason: Option.none(),
            });
          }
          return result;
        } catch (error) {
          await emitTelemetry(ctx, {
            kind: "setup_step",
            operation: "configurePasskeySigners",
            connectorSystem: "",
            connectorMount: "",
            stepKind: "passkey_signer_config",
            outcome: "error",
            durationMs: Math.max(0, Date.now() - startedAt),
            maybeCallerHolder: Option.none(),
            maybeReason: Option.none(),
          });
          throw error;
        }
      },
    }),

    /** Stores each signer's key hash in the same transaction that gives the connector the key. */
    _storePasskeySigners: internalMutation({
      args: { signers: v.array(v.object({ mount: v.string(), key: v.string(), keyHash: v.string() })) },
      returns: configurePasskeySignersResultValidator,
      handler: async (ctx, { signers }): Promise<ConfigurePasskeySignersResult> => {
        for (;;) {
          const earlier = await ctx.db
            .query("connectorPasskeySigners")
            .withIndex("by_organization_key", (q) => q.eq("organization", organization))
            .take(256);
          if (earlier.length === 0) break;
          for (const row of earlier) await ctx.db.delete(row._id);
        }
        const configured: Array<string> = [];
        const skipped: Array<string> = [];
        if (signers.length === 0) return { configured, skipped };
        const signer = await createFunctionHandle(signPasskey);
        for (const { mount, key, keyHash } of signers) {
          try {
            await ctx.runMutation(componentFunction<"mutation">(components, { mount, module: "connection", name: "configurePasskeySigner" }), {
              organization,
              signer,
              key,
            });
          } catch {
            // The connector takes no signer, so nothing may sign with this key. Its accounts say the signer is missing.
            skipped.push(mount);
            continue;
          }
          await ctx.db.insert("connectorPasskeySigners", { organization, mount, keyHash });
          configured.push(mount);
        }
        return { configured, skipped };
      },
    }),

    _passkeySignerMount: internalQuery({
      args: { keyHash: v.string() },
      returns: v.union(v.string(), v.null()),
      handler: async (ctx, { keyHash }) => {
        const maybeSigner = Option.fromNullOr(
          await ctx.db
            .query("connectorPasskeySigners")
            .withIndex("by_organization_key", (q) => q.eq("organization", organization).eq("keyHash", keyHash))
            .unique(),
        );
        return Option.match(maybeSigner, { onNone: answerNull, onSome: ({ mount }) => mount });
      },
    }),

    /**
     * Signs a WebAuthn assertion with the organization's passkey for the connector `key` belongs to, and only for a site
     * that connector's identity declares. Connectors reach it by the handle `configurePasskeySigners` gave them.
     */
    signPasskey: internalAction({
      args: { key: v.string(), rpId: v.string(), credentialId: v.optional(v.string()), signedBytes: v.bytes() },
      returns: v.object({ credentialId: v.string(), signature: v.bytes() }),
      handler: async (ctx, args): Promise<{ credentialId: string; signature: ArrayBuffer }> => {
        const startedAt = Date.now();
        const { key, rpId, signedBytes } = args;
        let connectorSystem = "";
        let connectorMount = "";
        const emitSign = async (outcome: ConnectorSetupStepOutcome, maybeReason: Option.Option<string>): Promise<void> => {
          await emitTelemetry(ctx, {
            kind: "setup_step",
            operation: "signPasskey",
            connectorSystem,
            connectorMount,
            stepKind: "passkey_sign",
            outcome,
            durationMs: Math.max(0, Date.now() - startedAt),
            maybeCallerHolder: Option.none(),
            maybeReason,
          });
        };
        const maybeMount = Schema.decodeUnknownSync(MaybeMount)(await ctx.runQuery(signerMount, { keyHash: await hashOf(key) }));
        const maybeConnector = Option.flatMap(maybeMount, (mount) => Array.findFirst(input.installed, (one) => one.mount === mount));
        if (Option.isNone(maybeConnector)) {
          await emitSign("refused", Option.some("No installed connector has that passkey signer."));
          throw passkeySiteRefused("No installed connector has that passkey signer.");
        }
        const connector = maybeConnector.value;
        connectorSystem = connector.identity.system;
        connectorMount = connector.mount;
        if (!passkeySitesOf(connector).includes(rpId)) {
          await emitSign("refused", Option.some("Connector does not declare requested passkey site."));
          throw passkeySiteRefused(`${connector.identity.name} doesn't declare ${rpId} as a site it uses the organization's passkey on.`);
        }
        try {
          const signed = await signOrganizationPasskey(ctx, {
            organization,
            module: keysModule,
            rpId,
            signedBytes,
            maybeCredentialId: Option.fromUndefinedOr(args.credentialId),
          });
          await emitSign("completed", Option.none());
          return { credentialId: signed.credentialId, signature: signed.signature };
        } catch (error) {
          await emitSign("error", Option.none());
          throw error;
        }
      },
    }),

    /**
     * An owner's "I've done it" on one setup step of one of the organization's accounts. The connector asks its own
     * system for proof before it records the step; the owner's word alone completes nothing.
     */
    completeSetupStep: action({
      args: setupStepArgs.fields,
      returns: completeSetupStepResultValidator,
      handler: async (ctx, args): Promise<CompleteSetupStepResult> => {
        const startedAt = Date.now();
        const target = await prepareSetupStep(ctx, args, "manual");
        if (target.status === "unauthenticated") return target.response;
        if (target.status === "refused") {
          await emitTelemetry(ctx, {
            kind: "setup_step",
            operation: "completeSetupStep",
            connectorSystem: target.connectorSystem,
            connectorMount: target.connectorMount,
            stepKind: target.stepKind,
            outcome: "refused",
            durationMs: Math.max(0, Date.now() - startedAt),
            maybeCallerHolder: Option.some(target.callerHolder),
            maybeReason: Option.some(target.response.reason),
          });
          return target.response;
        }
        const emitComplete = async (outcome: ConnectorSetupStepOutcome, maybeReason: Option.Option<string>): Promise<void> => {
          await emitTelemetry(ctx, {
            kind: "setup_step",
            operation: "completeSetupStep",
            connectorSystem: target.connectorSystem,
            connectorMount: target.mount,
            stepKind: target.stepKind,
            outcome,
            durationMs: Math.max(0, Date.now() - startedAt),
            maybeCallerHolder: Option.some(target.callerHolder),
            maybeReason,
          });
        };
        try {
          const completeStep = componentFunction<"action">(components, { mount: target.mount, module: "connection", name: "completeSetupStep" });
          const answer = Schema.decodeUnknownSync(SetupStepAnswer)(await ctx.runAction(completeStep, target.args));
          const { outcome, maybeReason } = setupFlowOutcomeOf(answer);
          await emitComplete(outcome, maybeReason);
          return answer.status === "missing" ? NOT_CONNECTED : answer;
        } catch (error) {
          await emitComplete("error", Option.none());
          throw error;
        }
      },
    }),

    startSetupStep: action({
      args: setupStepArgs.fields,
      returns: setupStepFlowAnswer,
      handler: (ctx, args) => automateSetupStep(ctx, args, "start"),
    }),

    pollSetupStep: action({
      args: { ...setupStepArgs.fields, requestId: v.string() },
      returns: setupStepFlowAnswer,
      handler: (ctx, args) => automateSetupStep(ctx, args, { requestId: args.requestId }),
    }),

    /**
     * What apps before 0.76.0 call instead of `completeSetupStep`. It took the owner's word, and a mutation can't ask the
     * connector's system for proof, so it completes nothing and says where to do it.
     */
    markPasskeyVerified: mutation({
      args: { connectionId: v.string(), sessionToken: v.string() },
      returns: v.object({ status: v.literal("refused"), reason: v.string() }),
      handler: () => refused("Update Jive to finish this account's setup."),
    }),
  };
};
