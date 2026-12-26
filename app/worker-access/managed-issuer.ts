import { Equal, Option } from "effect";
import { WORKER_PURPOSES, type WorkerPurpose } from "./claims";
import { findSigningKey, organizationWorkerAudience, signOrganizationWorkerJwt } from "./organization-tokens";

/** The verified membership and current computer key behind a worker request. */
export interface ManagedWorkerAuthorization {
  readonly organization: string;
  readonly account: string;
  readonly role: "owner" | "member";
  readonly device: string;
  readonly deviceName: string;
  /** Fingerprint of the registered key that verified the machine's proof. */
  readonly deviceKeyFingerprint: string;
  /** The authorization's deadline in Unix milliseconds, including the session and proof limits. */
  readonly expiresAt: number;
}

/** Each call verifies the proof for this organization and purpose against the authority's current state. */
export interface ManagedWorkerAuthority<Proof> {
  findAuthorization(request: {
    readonly organization: string;
    readonly purpose: WorkerPurpose;
    readonly proof: Proof;
  }): Promise<Option.Option<ManagedWorkerAuthorization>>;
}

const MAX_TOKEN_SECONDS = 600;
const refused = () => new Error("Worker grant is unavailable.");

const isName = (text: string): boolean => text.length > 0 && text.length <= 200;

/** Whether an owner's machine may be given a worker's token. A compute worker's token is signed by the launcher alone. */
const mayWork = ({ organization, role, account, device, deviceName, deviceKeyFingerprint, expiresAt }: ManagedWorkerAuthorization, expected: string): boolean =>
  organization === expected &&
  role === "owner" &&
  account !== "" &&
  isName(device) &&
  !device.startsWith("compute:") &&
  isName(deviceName) &&
  deviceKeyFingerprint !== "" &&
  Number.isSafeInteger(expiresAt);

/** Whether the authority still says of the same machine what it said before, for at least as long as the token lasts. */
const stillHolds = (latest: ManagedWorkerAuthorization, before: ManagedWorkerAuthorization, tokenExpiresAt: number): boolean =>
  latest.organization === before.organization &&
  latest.account === before.account &&
  latest.role === before.role &&
  latest.device === before.device &&
  latest.deviceName === before.deviceName &&
  latest.deviceKeyFingerprint === before.deviceKeyFingerprint &&
  Number.isSafeInteger(latest.expiresAt) &&
  latest.expiresAt >= tokenExpiresAt;

/** What an issuer uses unless it is told otherwise: the key the deploy gave this server, and the time. */
export const MANAGED_ISSUER_DEFAULTS = { findSigningKey, now: (): number => Date.now() };

/**
 * Issues a token with the organization's own ES256 key. The caller supplies the authority and the
 * workflow allowlists from server configuration. No route calls this until a device authority is installed.
 */
export const managedWorkerIssuer =
  <Proof>(input: {
    readonly organization: string;
    readonly issuer: string;
    readonly workflows: Readonly<Record<WorkerPurpose, ReadonlyArray<string>>>;
    readonly authority: ManagedWorkerAuthority<Proof>;
    readonly findSigningKey: () => Option.Option<string>;
    readonly now: () => number;
  }) =>
  async (purpose: WorkerPurpose, proof: Proof): Promise<{ readonly token: string; readonly expiresAt: number }> => {
    const { organization, issuer, authority, now } = input;
    if (!WORKER_PURPOSES.includes(purpose)) throw refused();
    const workflows = [...input.workflows[purpose]];
    if (workflows.length === 0 || workflows.length > 20 || !workflows.every(isName)) throw refused();
    const findAuthorization = () => authority.findAuthorization({ organization, purpose, proof }).catch(() => Option.none<ManagedWorkerAuthorization>());
    const maybeVerified = Option.filter(await findAuthorization(), (one) => mayWork(one, organization));
    if (Option.isNone(maybeVerified)) throw refused();
    const authorization = { ...maybeVerified.value };

    const iat = Math.floor(now() / 1000);
    const exp = Math.min(iat + MAX_TOKEN_SECONDS, Math.floor(authorization.expiresAt / 1000));
    if (exp <= iat) throw refused();
    const expiresAt = exp * 1000;
    const maybeSigningKey = input.findSigningKey();
    const token = await signOrganizationWorkerJwt(maybeSigningKey, {
      iss: issuer,
      aud: organizationWorkerAudience(organization),
      sub: authorization.account,
      iat,
      exp,
      organization,
      purpose,
      device: authorization.device,
      deviceName: authorization.deviceName,
      workerKind: "managed",
      workflows,
    }).catch(() => {
      throw refused();
    });

    // Membership, the machine's key or the server's own may have changed while the token was signed.
    const isStillAuthorized = Option.exists(await findAuthorization(), (latest) => stillHolds(latest, authorization, expiresAt));
    if (!isStillAuthorized || expiresAt <= now() || !Equal.equals(input.findSigningKey(), maybeSigningKey)) throw refused();
    return { token, expiresAt };
  };
