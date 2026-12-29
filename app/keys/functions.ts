import {
  actionGeneric,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  queryGeneric,
  type ActionBuilder,
  type DataModelFromSchemaDefinition,
  type GenericActionCtx,
  type GenericDatabaseReader,
  type MutationBuilder,
  type QueryBuilder,
  type SchemaDefinition,
} from "convex/server";
import { ConvexError, v, type Infer } from "convex/values";
import { Option, Schema } from "effect";
import type { computeLauncherTables } from "@jive-sh/workflow-platform";
import type { sessionSyncTables } from "../session-sync/index";
import { TEAM_AUTH_DEFAULTS, type TeamAuthSettings, type teamTables } from "../teams/index";
import { isLiveComputeLaunch, requireKeyPerson, requirePasskeyCaller, type WorkerPasskeyRpIds } from "./auth";
import {
  generateCredentialId,
  generatePasskeyRootKey,
  generateSshKey,
  openOrganizationKey,
  passkeyKeyBinding,
  refuseAnotherSitesAssertion,
  refuseInvalidChallenge,
  refuseInvalidCredentialId,
  refuseInvalidOrigin,
  refuseInvalidRpId,
  refuseInvalidSignedBytes,
  refuseInvalidSshData,
  sealOrganizationKey,
  signPasskeyBytes,
  signSshBytes,
  sshKeyBinding,
  toArrayBuffer,
} from "./crypto";
import { type keyTables, type PublicPasskey, publicPasskeyValidator, sshPublicKeyValidator } from "./tables";

/** Default Convex module name exporting `keyFunctions` (matches `src/template/src/convex/keys.ts` and deploy init). */
export const DEFAULT_KEYS_MODULE = "keys";

const PASSKEY_NOT_FOUND = "No passkey credential matches that relying party for this organization.";
const PASSKEY_KEY_NOT_INITIALIZED = "This organization has no passkey signing key yet.";
const SSH_KEY_NOT_INITIALIZED = "This organization has no SSH key yet.";

/** What these functions read: the key tables, team memberships, synced sessions, and the launches a compute worker is checked against. */
type KeyModel = DataModelFromSchemaDefinition<
  SchemaDefinition<typeof keyTables & typeof computeLauncherTables & typeof teamTables & typeof sessionSyncTables, true>
>;

const action: ActionBuilder<KeyModel, "public"> = actionGeneric;
const query: QueryBuilder<KeyModel, "public"> = queryGeneric;
const internalAction: ActionBuilder<KeyModel, "internal"> = internalActionGeneric;
const internalQuery: QueryBuilder<KeyModel, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<KeyModel, "internal"> = internalMutationGeneric;

export interface KeyFunctionsInput {
  /** The Jive organization whose server this is. */
  readonly organization: string;
  /** The app module exporting these functions, used for internal action/query references. */
  readonly module: string;
  /**
   * Per-workflow allowlist of relying-party ids (`rpId`) that automated `work` workers may look up and sign passkey
   * assertions for (for example `{ publishing: ["www.npmjs.com"] }`). Empty, no worker may use passkey APIs.
   */
  readonly workerPasskeyRpIds: WorkerPasskeyRpIds;
}

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

const publishedPasskey = ({ credentialId, publicKeySpki, rpId }: PublicPasskey): PublicPasskey => ({ credentialId, publicKeySpki, rpId });

type PasskeySigningMaterial =
  | { readonly status: "workerRefused" }
  | { readonly status: "notFound" }
  | { readonly status: "noKey" }
  | {
      readonly status: "ready";
      readonly credentialId: string;
      readonly publicKeySpki: string;
      readonly sealedPrivateKey: string;
      readonly keyVersion: number;
    };

interface PasskeyAssertion {
  readonly credentialId: string;
  readonly publicKeySpki: string;
  readonly signature: ArrayBuffer;
}

interface SshSignature {
  readonly publicKey: string;
  readonly signature: ArrayBuffer;
}

// ---- what the internal functions take and answer ---------------------------------------------------------------------

const keyStateArgs = v.object({ rpId: v.optional(v.string()) });
const keyStateValidator = v.object({
  passkeyKey: v.union(v.null(), v.object({ publicKeySpki: v.string() })),
  sshKey: v.union(v.null(), sshPublicKeyValidator),
  passkey: v.union(v.null(), publicPasskeyValidator),
});
/** Which keys the organization has, and its passkey for the site asked about, as `_keyState` sends it: null for each it lacks. */
const KeyState = Schema.Struct({
  passkeyKey: Schema.OptionFromNullOr(Schema.Struct({ publicKeySpki: Schema.String })),
  sshKey: Schema.OptionFromNullOr(Schema.Struct({ publicKey: Schema.String })),
  passkey: Schema.OptionFromNullOr(
    Schema.Struct({
      credentialId: Schema.String,
      publicKeySpki: Schema.String,
      rpId: Schema.String,
    }),
  ),
});
const SshSigningMaterial = Schema.Struct({
  publicKey: Schema.String,
  sealedPrivateKey: Schema.String,
  keyVersion: Schema.Number,
});
/** `_sshForSigning` answers nothing, which Convex hands over as null, before the organization's keys are made. */
const decodeSshSigningMaterial = Schema.decodeUnknownSync(Schema.OptionFromNullOr(SshSigningMaterial));
const encodeKeyState = Schema.encodeSync(KeyState);
const decodeKeyState = Schema.decodeSync(KeyState);

const storePasskeyKeyArgs = v.object({ publicKeySpki: v.string(), sealedPrivateKey: v.string(), keyVersion: v.number() });
const storedPasskeyKeyValidator = v.object({ publicKeySpki: v.string(), created: v.boolean() });
const storeSshKeyArgs = v.object({ publicKey: v.string(), sealedPrivateKey: v.string(), keyVersion: v.number() });
const storedSshKeyValidator = v.object({ publicKey: v.string(), created: v.boolean() });
const storePasskeyCredentialArgs = v.object({ rpId: v.string(), credentialId: v.string(), origin: v.optional(v.string()) });
const passkeyForSigningArgs = v.object({
  rpId: v.string(),
  credentialId: v.optional(v.string()),
  computeWorker: v.optional(v.object({ device: v.string(), workflows: v.array(v.string()) })),
});
/** Null when the organization has no passkey for the site. */
const lookedUpPasskeyValidator = v.union(v.null(), publicPasskeyValidator);

const internalFunctionsOf = (module: string) => ({
  keyState: makeFunctionReference<"query", Infer<typeof keyStateArgs>, Infer<typeof keyStateValidator>>(`${module}:_keyState`),
  storePasskeyKey: makeFunctionReference<"mutation", Infer<typeof storePasskeyKeyArgs>, Infer<typeof storedPasskeyKeyValidator>>(`${module}:_storePasskeyKey`),
  storePasskeyCredential: makeFunctionReference<"mutation", Infer<typeof storePasskeyCredentialArgs>, PublicPasskey>(`${module}:_storePasskeyCredential`),
  passkeyForSigning: makeFunctionReference<"query", Infer<typeof passkeyForSigningArgs>, PasskeySigningMaterial>(`${module}:_passkeyForSigning`),
  storeSshKey: makeFunctionReference<"mutation", Infer<typeof storeSshKeyArgs>, Infer<typeof storedSshKeyValidator>>(`${module}:_storeSshKey`),
  sshForSigning: makeFunctionReference<"query", Record<string, never>, typeof SshSigningMaterial.Type | void>(`${module}:_sshForSigning`),
});

type InternalFunctions = ReturnType<typeof internalFunctionsOf>;

/** The functions on `module` for deploy hooks, this server's own code and mounted connectors. */
const referencesOf = (module: string) => ({
  initialize: makeFunctionReference<
    "action",
    Record<string, never>,
    {
      readonly passkeyPublicKeySpki: string;
      readonly sshPublicKey: string;
      readonly created: { readonly passkeyKey: boolean; readonly sshKey: boolean };
    }
  >(`${module}:initialize`),
  lookupPasskeyInternal: makeFunctionReference<"query", { readonly rpId: string }, Infer<typeof lookedUpPasskeyValidator>>(`${module}:lookupPasskeyInternal`),
  signSshInternal: makeFunctionReference<"action", { readonly data: ArrayBuffer }, SshSignature>(`${module}:signSshInternal`),
});

// ---- the rows ----------------------------------------------------------------------------------------------------------

type KeyReader = GenericDatabaseReader<KeyModel>;

const findPasskeyKey = async (db: KeyReader, organization: string) =>
  Option.fromNullOr(
    await db
      .query("organizationPasskeyKeys")
      .withIndex("by_organization", (q) => q.eq("organization", organization))
      .unique(),
  );

const findSshKey = async (db: KeyReader, organization: string) =>
  Option.fromNullOr(
    await db
      .query("organizationSshKeys")
      .withIndex("by_organization", (q) => q.eq("organization", organization))
      .unique(),
  );

const findPasskeyOfSite = async (db: KeyReader, organization: string, rpId: string) =>
  Option.fromNullOr(
    await db
      .query("organizationPasskeys")
      .withIndex("by_organization_rp", (q) => q.eq("organization", organization).eq("rpId", rpId))
      .unique(),
  );

const findPasskeyOfCredential = async (db: KeyReader, organization: string, credentialId: string) =>
  Option.fromNullOr(
    await db
      .query("organizationPasskeys")
      .withIndex("by_organization_credential", (q) => q.eq("organization", organization).eq("credentialId", credentialId))
      .unique(),
  );

// ---- signing -----------------------------------------------------------------------------------------------------------

const connectionKeyOfServer = (): Option.Option<string> => Option.fromUndefinedOr(process.env["CONNECTION_KEY"]);

/** The one place a passkey assertion is signed: only over bytes that name `rpId` themselves. */
const signPasskeyWithMaterial = async ({
  organization,
  rpId,
  material,
  signedBytes,
}: {
  readonly organization: string;
  readonly rpId: string;
  readonly material: PasskeySigningMaterial;
  readonly signedBytes: ArrayBuffer;
}): Promise<PasskeyAssertion> => {
  if (material.status === "workerRefused") {
    throw new ConvexError({ tag: "KeyAccessRefused", message: "This compute worker is no longer active." });
  }
  if (material.status === "notFound") throw new ConvexError({ tag: "PasskeyNotFound", message: PASSKEY_NOT_FOUND });
  if (material.status === "noKey") throw new ConvexError({ tag: "KeyNotInitialized", message: PASSKEY_KEY_NOT_INITIALIZED });
  await refuseAnotherSitesAssertion({ rpId, signedBytes });
  const privateKeyPkcs8 = await openOrganizationKey(
    connectionKeyOfServer(),
    { sealed: material.sealedPrivateKey, keyVersion: material.keyVersion },
    passkeyKeyBinding(organization),
  );
  const signature = await signPasskeyBytes(privateKeyPkcs8, new Uint8Array(signedBytes));
  return { credentialId: material.credentialId, publicKeySpki: material.publicKeySpki, signature: toArrayBuffer(signature) };
};

/** `keyFunctionsWith` for an organization whose keys are exported from its `keys` module and whose workers use none of them. */
export const keyFunctions = ({ organization }: Pick<KeyFunctionsInput, "organization">, teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS) =>
  keyFunctionsWith({ organization, module: DEFAULT_KEYS_MODULE, workerPasskeyRpIds: {} }, teams);

/**
 * The organization's passkey and SSH key functions, exported from its Convex `keys` module:
 * - Internal initialization (`initialize`, idempotent, run during deploy) creates the org's single sealed P-256 root
 *   passkey key and sealed Ed25519 SSH key if missing without rotating existing keys.
 * - Public APIs (`createPasskey`, `lookupPasskey`, `listPasskeys`, `signPasskeyAssertion`, `sshPublicKey`,
 *   `signWithSshKey`) require an organization session and local authorization.
 * - Internal org-server APIs: `lookupPasskeyInternal` and `signSshInternal`. No function here signs a passkey assertion for
 *   a connector: that goes through `connectors:signPasskey`, which holds each connector to the sites it declares.
 */
export const keyFunctionsWith = ({ organization, module, workerPasskeyRpIds }: KeyFunctionsInput, teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS) => {
  for (const rpId of Object.values(workerPasskeyRpIds).flat()) refuseInvalidRpId(rpId);
  const internal = internalFunctionsOf(module);
  type Running = Pick<GenericActionCtx<KeyModel>, "runQuery" | "runMutation">;

  const ensurePasskeyRootKey = async (ctx: Running): Promise<Infer<typeof storedPasskeyKeyValidator>> => {
    const generated = await generatePasskeyRootKey();
    const sealed = await sealOrganizationKey(connectionKeyOfServer(), generated.privateKeyPkcs8, passkeyKeyBinding(organization));
    return await ctx.runMutation(internal.storePasskeyKey, {
      publicKeySpki: generated.publicKeySpki,
      sealedPrivateKey: sealed.sealed,
      keyVersion: sealed.keyVersion,
    });
  };

  const ensureSshKey = async (ctx: Running): Promise<Infer<typeof storedSshKeyValidator>> => {
    const generated = await generateSshKey();
    const sealed = await sealOrganizationKey(connectionKeyOfServer(), generated.privateKeyPkcs8, sshKeyBinding(organization));
    return await ctx.runMutation(internal.storeSshKey, {
      publicKey: generated.publicKey,
      sealedPrivateKey: sealed.sealed,
      keyVersion: sealed.keyVersion,
    });
  };

  const signSsh = async (ctx: Running, data: ArrayBuffer): Promise<SshSignature> => {
    refuseInvalidSshData(data);
    const maybeMaterial = decodeSshSigningMaterial(await ctx.runQuery(internal.sshForSigning, {}));
    if (Option.isNone(maybeMaterial)) throw new ConvexError({ tag: "KeyNotInitialized", message: SSH_KEY_NOT_INITIALIZED });
    const { publicKey, sealedPrivateKey, keyVersion } = maybeMaterial.value;
    const privateKeyPkcs8 = await openOrganizationKey(connectionKeyOfServer(), { sealed: sealedPrivateKey, keyVersion }, sshKeyBinding(organization));
    const signature = await signSshBytes(privateKeyPkcs8, new Uint8Array(data));
    return { publicKey, signature: toArrayBuffer(signature) };
  };

  return {
    /** Internal function references on `module` for deploy hooks and mounted connectors. */
    references: referencesOf(module),

    /**
     * Idempotent organization key initialization, safe to run on every deploy: creates the organization's single P-256
     * passkey root key and Ed25519 SSH key if missing, sealed under `CONNECTION_KEY`, and never rotates existing keys.
     */
    initialize: internalAction({
      args: {},
      returns: v.object({
        passkeyPublicKeySpki: v.string(),
        sshPublicKey: v.string(),
        created: v.object({ passkeyKey: v.boolean(), sshKey: v.boolean() }),
      }),
      handler: async (ctx) => {
        const state = decodeKeyState(await ctx.runQuery(internal.keyState, {}));
        const passkey = await Option.match(state.passkeyKey, {
          onNone: () => ensurePasskeyRootKey(ctx),
          onSome: ({ publicKeySpki }) => Promise.resolve({ publicKeySpki, created: false }),
        });
        const ssh = await Option.match(state.sshKey, {
          onNone: () => ensureSshKey(ctx),
          onSome: ({ publicKey }) => Promise.resolve({ publicKey, created: false }),
        });
        return {
          passkeyPublicKeySpki: passkey.publicKeySpki,
          sshPublicKey: ssh.publicKey,
          created: { passkeyKey: passkey.created, sshKey: ssh.created },
        };
      },
    }),

    /**
     * General, site-agnostic passkey registration for an organization owner. Idempotent per `rpId`: returns the
     * existing credential if already registered, or creates one backed by the organization's single P-256 root key
     * (generating the root key first if `initialize` has not run yet). No signing is performed (`fmt: "none"`).
     */
    createPasskey: action({
      args: {
        rpId: v.string(),
        origin: v.optional(v.string()),
        challenge: v.optional(v.union(v.string(), v.bytes())),
        sessionToken: v.string(),
      },
      returns: publicPasskeyValidator,
      handler: async (ctx, args): Promise<PublicPasskey> => {
        const { rpId } = args;
        await requireKeyPerson(
          ctx,
          {
            organization,
            ownerOnly: true,
            capability: "keys:manage",
            sessionToken: args.sessionToken,
          },
          teams,
        );
        refuseInvalidRpId(rpId);
        const maybeOrigin = Option.fromUndefinedOr(args.origin);
        if (Option.isSome(maybeOrigin)) refuseInvalidOrigin(maybeOrigin.value, rpId);
        const maybeChallenge = Option.fromUndefinedOr(args.challenge);
        if (Option.isSome(maybeChallenge)) refuseInvalidChallenge(maybeChallenge.value);

        const state = decodeKeyState(await ctx.runQuery(internal.keyState, { rpId }));
        if (Option.isSome(state.passkey)) return state.passkey.value;
        if (Option.isNone(state.passkeyKey)) await ensurePasskeyRootKey(ctx);

        return await ctx.runMutation(internal.storePasskeyCredential, {
          rpId,
          credentialId: generateCredentialId(),
          ...Option.match(maybeOrigin, { onNone: () => ({}), onSome: (named) => ({ origin: named }) }),
        });
      },
    }),

    /**
     * Public passkey metadata for `rpId` (or null when none is registered), so the daemon or extension can match
     * `allowCredentials` on `credentials.get`. Accessible to signed-in org members/owners, or a scoped `work` worker
     * authorized for `rpId`.
     */
    lookupPasskey: query({
      args: { rpId: v.string(), sessionToken: v.string() },
      returns: lookedUpPasskeyValidator,
      handler: async (ctx, args) => {
        const { rpId } = args;
        const caller = await requirePasskeyCaller(
          ctx,
          {
            organization,
            rpId,
            allowMember: true,
            workerPasskeyRpIds,
            sessionToken: args.sessionToken,
          },
          teams,
        );
        if (caller.kind === "worker") {
          const live = await isLiveComputeLaunch(ctx.db, organization, caller.worker.device, caller.worker.workflows);
          if (!live) throw new ConvexError({ tag: "KeyAccessRefused", message: "This compute worker is no longer active." });
        }
        refuseInvalidRpId(rpId);
        return Option.match(await findPasskeyOfSite(ctx.db, organization, rpId), { onNone: answerNull, onSome: publishedPasskey });
      },
    }),

    /**
     * Lists every registered passkey for this organization (public metadata only, sorted by `rpId`). Accessible to
     * signed-in organization owners and members.
     */
    listPasskeys: query({
      args: { sessionToken: v.string() },
      returns: v.array(publicPasskeyValidator),
      handler: async (ctx, args): Promise<Array<PublicPasskey>> => {
        await requireKeyPerson(
          ctx,
          {
            organization,
            ownerOnly: false,
            capability: "keys:read",
            sessionToken: args.sessionToken,
          },
          teams,
        );
        const rows = await ctx.db
          .query("organizationPasskeys")
          .withIndex("by_organization_rp", (q) => q.eq("organization", organization))
          .take(256);
        return rows.map(publishedPasskey).sort((a, b) => a.rpId.localeCompare(b.rpId));
      },
    }),

    /**
     * Signs WebAuthn assertion bytes (`authenticatorData || sha256(clientDataJSON)`) with the organization's sealed
     * P-256 root key, verifying `credentialId` belongs to this organization and `rpId`. Returns raw ECDSA `r||s`.
     * Accessible to organization owners and to `work` workers scoped to `rpId` via `workerPasskeyRpIds`.
     */
    signPasskeyAssertion: action({
      args: {
        rpId: v.string(),
        credentialId: v.string(),
        signedBytes: v.bytes(),
        sessionToken: v.string(),
      },
      returns: v.object({ signature: v.bytes() }),
      handler: async (ctx, args): Promise<{ signature: ArrayBuffer }> => {
        const { rpId, credentialId, signedBytes } = args;
        const caller = await requirePasskeyCaller(
          ctx,
          {
            organization,
            rpId,
            allowMember: false,
            workerPasskeyRpIds,
            sessionToken: args.sessionToken,
          },
          teams,
        );
        refuseInvalidRpId(rpId);
        refuseInvalidCredentialId(credentialId);
        refuseInvalidSignedBytes(signedBytes);

        const material = await ctx.runQuery(internal.passkeyForSigning, {
          rpId,
          credentialId,
          ...(caller.kind === "worker"
            ? {
                computeWorker: {
                  device: caller.worker.device,
                  workflows: [...caller.worker.workflows],
                },
              }
            : {}),
        });
        const { signature } = await signPasskeyWithMaterial({
          organization,
          rpId,
          material,
          signedBytes,
        });
        return { signature };
      },
    }),

    /** The organization's OpenSSH public key (`ssh-ed25519 ... jive.sh`), or null before initialization. */
    sshPublicKey: query({
      args: { sessionToken: v.string() },
      returns: v.union(v.null(), sshPublicKeyValidator),
      handler: async (ctx, args) => {
        await requireKeyPerson(
          ctx,
          {
            organization,
            ownerOnly: false,
            capability: "keys:read",
            sessionToken: args.sessionToken,
          },
          teams,
        );
        return Option.match(await findSshKey(ctx.db, organization), { onNone: answerNull, onSome: ({ publicKey }) => ({ publicKey }) });
      },
    }),

    /**
     * Signs `data` with the organization's sealed Ed25519 SSH key and returns the RFC 8709 wire signature
     * (`string "ssh-ed25519" || string <64 bytes>`). Restricted to organization owners.
     */
    signWithSshKey: action({
      args: { data: v.bytes(), sessionToken: v.string() },
      returns: v.object({ signature: v.bytes() }),
      handler: async (ctx, args): Promise<{ signature: ArrayBuffer }> => {
        const { data } = args;
        await requireKeyPerson(
          ctx,
          {
            organization,
            ownerOnly: true,
            capability: "keys:signSsh",
            sessionToken: args.sessionToken,
          },
          teams,
        );
        const { signature } = await signSsh(ctx, data);
        return { signature };
      },
    }),

    /** Internal passkey lookup for org-server code and mounted connectors (no HTTP loopback). */
    lookupPasskeyInternal: internalQuery({
      args: { rpId: v.string() },
      returns: lookedUpPasskeyValidator,
      handler: async (ctx, { rpId }) => {
        refuseInvalidRpId(rpId);
        return Option.match(await findPasskeyOfSite(ctx.db, organization, rpId), { onNone: answerNull, onSome: publishedPasskey });
      },
    }),

    /** Internal SSH signing for org-server actions (no HTTP loopback). */
    signSshInternal: internalAction({
      args: { data: v.bytes() },
      returns: v.object({ publicKey: v.string(), signature: v.bytes() }),
      handler: async (ctx, { data }) => await signSsh(ctx, data),
    }),

    // Internal storage helpers called only by actions in this module. Never public, never return plaintext private keys.

    _keyState: internalQuery({
      args: keyStateArgs,
      returns: keyStateValidator,
      handler: async (ctx, args) =>
        encodeKeyState({
          passkeyKey: Option.map(await findPasskeyKey(ctx.db, organization), ({ publicKeySpki }) => ({ publicKeySpki })),
          sshKey: Option.map(await findSshKey(ctx.db, organization), ({ publicKey }) => ({ publicKey })),
          passkey: Option.map(
            await Option.match(Option.fromUndefinedOr(args.rpId), {
              onNone: () => Promise.resolve(Option.none()),
              onSome: (site) => findPasskeyOfSite(ctx.db, organization, site),
            }),
            publishedPasskey,
          ),
        }),
    }),

    _storePasskeyKey: internalMutation({
      args: storePasskeyKeyArgs,
      returns: storedPasskeyKeyValidator,
      handler: async (ctx, args) => {
        const maybeExisting = await findPasskeyKey(ctx.db, organization);
        if (Option.isSome(maybeExisting)) return { publicKeySpki: maybeExisting.value.publicKeySpki, created: false };
        await ctx.db.insert("organizationPasskeyKeys", { organization, ...args, createdAt: Date.now() });
        return { publicKeySpki: args.publicKeySpki, created: true };
      },
    }),

    _storePasskeyCredential: internalMutation({
      args: storePasskeyCredentialArgs,
      returns: publicPasskeyValidator,
      handler: async (ctx, args): Promise<PublicPasskey> => {
        const { rpId, credentialId } = args;
        const maybeExisting = await findPasskeyOfSite(ctx.db, organization, rpId);
        if (Option.isSome(maybeExisting)) return publishedPasskey(maybeExisting.value);
        const maybeRootKey = await findPasskeyKey(ctx.db, organization);
        if (Option.isNone(maybeRootKey)) throw new ConvexError({ tag: "KeyNotInitialized", message: PASSKEY_KEY_NOT_INITIALIZED });
        const { publicKeySpki } = maybeRootKey.value;
        await ctx.db.insert("organizationPasskeys", {
          organization,
          rpId,
          credentialId,
          publicKeySpki,
          ...Option.match(Option.fromUndefinedOr(args.origin), { onNone: () => ({}), onSome: (named) => ({ origin: named }) }),
          createdAt: Date.now(),
        });
        return { credentialId, publicKeySpki, rpId };
      },
    }),

    _passkeyForSigning: internalQuery({
      args: passkeyForSigningArgs,
      handler: async (ctx, args): Promise<PasskeySigningMaterial> => {
        const { rpId } = args;
        const maybeComputeWorker = Option.fromUndefinedOr(args.computeWorker);
        if (Option.isSome(maybeComputeWorker)) {
          const { device, workflows } = maybeComputeWorker.value;
          if (!(await isLiveComputeLaunch(ctx.db, organization, device, workflows))) return { status: "workerRefused" };
        }
        const maybePasskey = await Option.match(Option.fromUndefinedOr(args.credentialId), {
          onNone: () => findPasskeyOfSite(ctx.db, organization, rpId),
          onSome: (named) => findPasskeyOfCredential(ctx.db, organization, named),
        });
        if (Option.isNone(maybePasskey) || maybePasskey.value.rpId !== rpId) return { status: "notFound" };
        const maybeRootKey = await findPasskeyKey(ctx.db, organization);
        if (Option.isNone(maybeRootKey)) return { status: "noKey" };
        return {
          status: "ready",
          credentialId: maybePasskey.value.credentialId,
          publicKeySpki: maybePasskey.value.publicKeySpki,
          sealedPrivateKey: maybeRootKey.value.sealedPrivateKey,
          keyVersion: maybeRootKey.value.keyVersion,
        };
      },
    }),

    _storeSshKey: internalMutation({
      args: storeSshKeyArgs,
      returns: storedSshKeyValidator,
      handler: async (ctx, args) => {
        const maybeExisting = await findSshKey(ctx.db, organization);
        if (Option.isSome(maybeExisting)) return { publicKey: maybeExisting.value.publicKey, created: false };
        await ctx.db.insert("organizationSshKeys", { organization, ...args, createdAt: Date.now() });
        return { publicKey: args.publicKey, created: true };
      },
    }),

    _sshForSigning: internalQuery({
      args: {},
      handler: async (ctx) =>
        Option.match(await findSshKey(ctx.db, organization), {
          onNone: answerNull,
          onSome: ({ publicKey, sealedPrivateKey, keyVersion }) => ({ publicKey, sealedPrivateKey, keyVersion }),
        }),
    }),
  };
};

/**
 * Signs a passkey assertion inside one of the organization's own actions. It checks that the organization has a passkey
 * for `rpId` and that the bytes are an assertion for it, not who asks: the calling action decides that.
 */
export const signOrganizationPasskey = async (
  ctx: { runQuery(reference: InternalFunctions["passkeyForSigning"], args: Infer<typeof passkeyForSigningArgs>): Promise<PasskeySigningMaterial> },
  input: {
    readonly organization: string;
    /** The app module exporting the key functions: `DEFAULT_KEYS_MODULE` unless it is named otherwise. */
    readonly module: string;
    readonly rpId: string;
    /** With none, the organization's passkey for `rpId` signs, whatever its id. */
    readonly maybeCredentialId: Option.Option<string>;
    readonly signedBytes: ArrayBuffer;
  },
): Promise<PasskeyAssertion> => {
  const { organization, module, rpId, maybeCredentialId, signedBytes } = input;
  refuseInvalidRpId(rpId);
  if (Option.isSome(maybeCredentialId)) refuseInvalidCredentialId(maybeCredentialId.value);
  refuseInvalidSignedBytes(signedBytes);
  const material = await ctx.runQuery(internalFunctionsOf(module).passkeyForSigning, {
    rpId,
    ...Option.match(maybeCredentialId, {
      onNone: () => ({}),
      onSome: (credentialId) => ({ credentialId }),
    }),
  });
  return await signPasskeyWithMaterial({
    organization,
    rpId,
    material,
    signedBytes,
  });
};

/**
 * Direct org-server helper for signing SSH data inside an action, invoking `keys:signSshInternal` in-process with no
 * HTTP loopback.
 */
export const signOrganizationSsh = async (
  ctx: { runAction(reference: ReturnType<typeof referencesOf>["signSshInternal"], args: { readonly data: ArrayBuffer }): Promise<SshSignature> },
  { module, data }: { readonly module: string; readonly data: ArrayBuffer },
): Promise<SshSignature> => await ctx.runAction(referencesOf(module).signSshInternal, { data });
