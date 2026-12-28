import type { Option } from "effect";
import { ADMIN_TEAM } from "../../src/shared/organization-definition";

/**
 * Organization-level capabilities and permission primitives wired onto teams in IaC.
 *
 * Every organization has a built-in `admin` team (`ADMIN_TEAM`) that holds `orgPermissions.all` (`"*"`). Additional
 * teams declare the exact organization capabilities, scoped passkey permissions, and resource-provider grants they hold.
 */

export { ADMIN_TEAM };

export const ORG_CAPABILITIES = [
  "*",
  "connectors:read",
  "connectors:manage",
  "connectors:grant",
  "workflows:read",
  "workflows:manage",
  "workflows:comment",
  "workflows:work",
  "workflows:intake",
  "dependencies:read",
  "dependencies:manage",
  "keys:read",
  "keys:manage",
  "keys:signPasskey",
  "keys:signSsh",
  "compute:grant",
  "teams:read",
  "teams:manage",
] as const;

export type OrgCapability = (typeof ORG_CAPABILITIES)[number];

const ORG_CAPABILITY_SET: ReadonlySet<string> = new Set(ORG_CAPABILITIES);

export const isOrgCapability = (value: unknown): value is OrgCapability => typeof value === "string" && ORG_CAPABILITY_SET.has(value);

export interface OrgCapabilityPermission {
  readonly kind: "capability";
  readonly capability: OrgCapability;
}

export interface PasskeyPermission {
  readonly kind: "passkey";
  readonly rpId: string;
  readonly action: "read" | "sign";
}

export interface ResourceGrantPermission {
  readonly kind: "resource";
  readonly provider: string;
  readonly resourceType: string;
  /** Resource module name on the connector (e.g. `"repositories"`, `"workers"`). */
  readonly module: string;
  /** Installed connector mount name (e.g. `"github"`, `"computeDigitalOcean"`). */
  readonly connectorMount: string;
  /** Canonical resource instance ID (e.g. `"jive-sh/organization"`, or `"*"`). */
  readonly instance: string;
  readonly maybeImmutableId: Option.Option<string>;
  readonly maybeResourceName: Option.Option<string>;
  readonly permissions: ReadonlyArray<string>;
}

export type TeamPermission = OrgCapabilityPermission | PasskeyPermission | ResourceGrantPermission;
export type PermissionEntry = TeamPermission | ReadonlyArray<TeamPermission>;

const cap = (capability: OrgCapability): OrgCapabilityPermission => ({ kind: "capability", capability });

/**
 * Typed organization capability constants for wiring team permissions in IaC.
 */
export const orgPermissions = {
  /** Full administrative access to every organization capability. */
  all: cap("*"),
  connectors: {
    /** Read installed connectors, connections, and sign-in warnings. */
    read: cap("connectors:read"),
    /** Connect/disconnect connectors, complete setup steps, reassign repository accounts, and pick required repos. */
    manage: cap("connectors:manage"),
    /** Write connector resource grants directly (`connectors:allow`). */
    grant: cap("connectors:grant"),
  },
  workflows: {
    /** Read workflow lists, graphs, runs, tasks, counts, requirements, spending limits, pause state, and proposals. */
    read: cap("workflows:read"),
    /** Bind/unbind workflow resources and change budgets, run limits, spending limits, and workflow pause state. */
    manage: cap("workflows:manage"),
    /** Read, add, react to, and edit workflow diagram comments. */
    comment: cap("workflows:comment"),
    /** Take and complete workflow runs from local workers proxied through `jive-daemon`. */
    work: cap("workflows:work"),
    /** Submit workflow feedback items from local workers proxied through `jive-daemon`. */
    intake: cap("workflows:intake"),
  },
  dependencies: {
    /** Read recorded package additions. */
    read: cap("dependencies:read"),
    /** Add connector and workflow packages (`dependencies:add`). */
    manage: cap("dependencies:manage"),
  },
  keys: {
    /** Read public passkey metadata and the organization's SSH public key. */
    read: cap("keys:read"),
    /** Create new passkey credentials (`keys:createPasskey`). */
    manage: cap("keys:manage"),
    /** Sign WebAuthn passkey assertions for any registered relying party. */
    signPasskey: cap("keys:signPasskey"),
    /** Sign SSH payloads with the organization's SSH key. */
    signSsh: cap("keys:signSsh"),
    /** Scoped passkey permission for one relying party (`rpId`). */
    passkey: (rpId: string, action: "read" | "sign"): PasskeyPermission => {
      if (rpId.trim().length === 0 || rpId.length > 253 || rpId !== rpId.trim()) {
        throw new Error(`Invalid passkey rpId: ${JSON.stringify(rpId)}`);
      }
      return { kind: "passkey", rpId, action };
    },
  },
  compute: {
    /** Write compute connector grants (`compute:allow`). */
    grant: cap("compute:grant"),
  },
  teams: {
    /** Read declared teams and their member assignments. */
    read: cap("teams:read"),
    /** Assign and remove users' team memberships in the organization's Convex database. */
    manage: cap("teams:manage"),
  },
} as const;
