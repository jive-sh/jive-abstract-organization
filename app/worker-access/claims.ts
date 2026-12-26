import { ConvexError } from "convex/values";
import { Option } from "effect";

/**
 * WHO A WORKER IS: a token Jive's server signed for one machine of the organization's owner, for one purpose, which lasts
 * 10 minutes; or a token the organization's own server signed for a compute worker its launcher started
 * (`organization-tokens.ts`), which names that worker as its device and lasts until its deadline. The organization's
 * server checks the signature, issuer, audience and expiry (`auth.config.ts`), then `workerOf` checks what it says.
 * Nothing here accepts a key, a session or another purpose's token.
 */

/** Jive's issuer: the only one a worker's token may have, and the one `organizationAuthConfig` trusts. */
export const WORKER_ISSUER = "https://api.jive.sh";

export { organizationAudience } from "../../src/shared/organization-ci";

/** What an access token for a person of this organization is made for: the app's token, signed by Jive's server with `typ` `jive-organization-access+jwt`. */
export const organizationAccessAudience = (organization: string): string => `jive-organization-access:${organization}`;

/**
 * What a token may do. `work` takes tasks and reports on them; `intake` adds feedback items, nothing else. A token has
 * exactly one, and a purpose Jive adds later (such as a reader's) opens nothing here.
 */
export const WORKER_PURPOSES = ["work", "intake"] as const;
export type WorkerPurpose = (typeof WORKER_PURPOSES)[number];

export interface Worker {
  /** Who signed the token: Jive's server, for a person's machine, or this organization's server, for a compute worker. */
  readonly issuedBy: "jive" | "organization";
  /** The machine: Jive's id of the device the token was issued to, never what a caller passes. */
  readonly device: string;
  /** Its name as Jive knows it, for records. */
  readonly deviceName: string;
  /** The workflows the purpose may touch, as Jive's server decided them. */
  readonly workflows: ReadonlyArray<string>;
}

const isName = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 200;
const isWorkflowList = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.length > 0 && value.length <= 20 && value.every(isName);

/** What a caller is told it may not do: one answer, so a token of another organization or purpose learns nothing. */
export const REFUSED = "This worker's token doesn't allow this.";

const refuse = (): never => {
  throw new ConvexError({ tag: "WorkerRefused", message: REFUSED });
};

const issuedByOf = (issuer: unknown, maybeOwnIssuer: Option.Option<string>): Option.Option<Worker["issuedBy"]> => {
  if (issuer === WORKER_ISSUER) return Option.some("jive");
  return Option.map(
    Option.filter(maybeOwnIssuer, (own) => own === issuer),
    () => "organization",
  );
};

/**
 * The worker a token names, for one organization and purpose. The identity is Convex's, already checked against the
 * issuer's keys, the audience and the expiry: this checks what it claims, before anything is read or written.
 */
export const workerOf = (
  maybeIdentity: Option.Option<Readonly<Record<string, unknown>>>,
  expected: {
    readonly organization: string;
    readonly purpose: WorkerPurpose;
    /** This server's own issuer (`CONVEX_SITE_URL`), whose tokens name only a compute worker; with none, it signs none. */
    readonly maybeOwnIssuer: Option.Option<string>;
  },
): Worker => {
  if (Option.isNone(maybeIdentity)) return refuse();
  const identity = maybeIdentity.value;
  const maybeIssuedBy = issuedByOf(identity["issuer"], expected.maybeOwnIssuer);
  if (Option.isNone(maybeIssuedBy)) return refuse();
  const issuedBy = maybeIssuedBy.value;
  if (issuedBy === "organization") {
    const compute = typeof identity["device"] === "string" && identity["device"].startsWith("compute:");
    const maybeWorkerKind = Option.fromUndefinedOr(identity["workerKind"]);
    if (compute ? expected.purpose !== "work" || Option.isSome(maybeWorkerKind) : !Option.contains(maybeWorkerKind, "managed")) return refuse();
  }
  if (identity["organization"] !== expected.organization) return refuse();
  if (identity["purpose"] !== expected.purpose) return refuse();
  const { device, deviceName, workflows } = identity;
  if (!isName(device) || !isName(deviceName) || !isWorkflowList(workflows)) return refuse();
  return { issuedBy, device, deviceName, workflows };
};

/** Refuses a workflow the token doesn't name; used for every workflow a call names, its own and any it reads or writes. */
export const refuseWorkflow = (worker: Worker, workflow: string): void => {
  if (!worker.workflows.includes(workflow)) refuse();
};
