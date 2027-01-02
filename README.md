# jive-abstract-organization

The Jive abstract an organization extends. An organization is a Convex server, hosted by Jive in Jive's own Convex team
(managed) or by the organization (self-hosted), as the organization chose when it was created on `@jive-sh/server`
(`organizations:create`). It installs the connectors and workflows it uses, keeps its connectors' connections sealed
under its own key, binds the resources its workflows declare to those connections, lets its own repositories' deploy
jobs use its connectors through a CI gate, gives its workflows' steps to its workers, and gives those workflows the
implementations of the interfaces they use.

This package is a library: its pipeline publishes it to npm.

Jive's main server pushes account sessions to each organization. The organization stores the hash of
each derived session token and checks its own teams and policy on each request.

## Declarative organization (`src/index.ts` → generated `dist/convex/`, 0.87.0+)

Organizations declare their connectors, workflows, resources, and teams Alchemy-style in `src/index.ts` (importing
directly from `jive-abstract-organization`) with **zero `src/convex/` boilerplate files and zero `convex.json`**.

```ts
import { CONNECTOR_SPEC_DEFAULTS, ORGANIZATION_DEFAULTS, connector, createOrganization } from "jive-abstract-organization";
import { convexIdentity } from "jive-connector-convex";
import { githubIdentity } from "jive-connector-github";

export const backendHostConvex = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "backendHostConvex", identity: convexIdentity });
export const github = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "github", identity: githubIdentity, componentEnv: { REQUIRE_ACCOUNT_ACTIVATION: "true" } });

export const organizationDefinition = createOrganization({
  ...ORGANIZATION_DEFAULTS,
  name: "my-org",
  connectors: [backendHostConvex, github],
  workflows: [],
  resources: [],
  teams: [],
});

export default organizationDefinition;
```

- `jive-organization cicd build` validates `package.json` against `PackageJsonSchema` (writing Draft-07
  `package.schema.json` and setting `"$schema": "./package.schema.json"` via `buildPackageManifest`), evaluates
  `src/index.ts`, validates the declaration, and emits the full Convex backend into `dist/convex/` plus
  `dist/convex.json`.
- `jive-organization cicd audit` (supporting `--all` / `JIVE_AUDIT_FULL=1`) is built on `defineAuditCommand`: it
  validates `package.json` and verifies `package.schema.json` is present and up to date, delegates core library checks
  (`tsc`, affected `bun test`, `renovate.json`, `bun lint`, type-aware lint, `bun fmt`) to `jive-library cicd audit`,
  type-checks `dist/convex/tsconfig.json` without re-running `buildOrganization`, runs scoped Convex query scan linting,
  and validates `organizationDefinition`.
- `jive-organization dev` (`bun run dev`) runs `runDevServer` to watch `package.json` and keep `package.schema.json`
  current for editors while working.
- `jive-organization cicd deploy` builds `dist/` and deploys `dist/` to the organization's managed or self-hosted Convex
  server. Legacy organizations with hand-written `src/convex/` continue to work during migration.
- Organizations with custom Convex modules can pass `maybeExtensions: Option.some({ ...ORGANIZATION_EXTENSIONS_DEFAULTS, directory: "src/extensions", ... })`
  in `createOrganization(...)` without owning any of the generated core platform files.

### Dashboards and monitors on deploy

Add `maybeObservability` to `createOrganization` in `src/index.ts`. Use the
[`DashboardSpec` and `MonitorSpec` types](https://www.npmjs.com/package/jive-resource-provider-observability)
from the observability provider. For example, an organization with an installed observability connector can
declare a dashboard and an alert for the same service.

```ts
import { Option } from "effect";
import { ORGANIZATION_DEFAULTS, createOrganization } from "jive-abstract-organization";
import { connectors } from "./connectors";

export default createOrganization({
  ...ORGANIZATION_DEFAULTS,
  name: "my-org",
  connectors,
  maybeObservability: Option.some({
    dashboards: [
      {
        namespace: "production",
        name: "API health",
        widgets: [
          {
            id: "errors",
            title: "API errors",
            panelType: "line",
            layout: { x: 0, y: 0, w: 6, h: 4 },
            query: { kind: "metric", metric: "api.errors", aggregation: "sum" },
          },
        ],
      },
    ],
    monitors: [
      {
        namespace: "production",
        name: "API errors",
        query: { kind: "metric", metric: "api.errors", aggregation: "sum" },
        operator: "gte",
        threshold: 5,
        windowSeconds: 300,
        message: "Check the API error logs.",
      },
    ],
  }),
});
```

Here `./connectors` exports the organization's installed connectors. Before deploying the declaration, connect
an account with access to the namespace and enable the resource types you declare. The organization owner selects
that account with [`connectors:setProviderDefault`](#connectors) for `observability`. Deploys require that explicit
default. A missing, expired or ambiguous connection stops the deploy. Keep credentials in the connector. The build
includes the declaration in the deployed code, so never put secrets in queries, labels or messages.

Give each widget a unique ID within its dashboard. Set each monitor window to a positive whole number of seconds.
Each deploy matches resources by type, namespace and exact name. **A single existing match comes under management.**
The deploy creates missing resources, updates changed fields and leaves matching resources alone. It checks the
resource ID and immutable ID again before updating and sends the current dashboard version with each dashboard patch.
Omitted optional fields accept provider defaults. Dashboard tags are additive, so existing tags stay in place.
Removing or renaming a declaration leaves the old resource intact. Omit `maybeObservability`, use `Option.none()`,
or supply two empty arrays to skip reconciliation entirely.

Duplicate names in the same namespace and type, inconsistent IDs, connector refusals, version conflicts and
responses that do not preserve the declared values stop deployment before workflow registration. Earlier writes
remain in place. The deploy lists newly created resources again to catch duplicate names. Avoid concurrent deploys
to the same namespace because creation and monitor updates have no version check. Resolve any conflicts or check
the connector's support for the declared fields, then redeploy.
Both keyless and CLI deploys use the same internal action. No polling jobs or additional tables are needed.

### Workflows changed in code (`src/workflows.ts`)

By default the build keeps only each workflow's name, package and `maybeReview` from `src/index.ts`, and the generated
`installedWorkflows` module imports the same workflows again from each package's `<package>/workflows` entry. A change
made to a definition in code (an event mapper, another graph) does not survive that. An organization that makes one
keeps its finished list in `src/workflows.ts` instead:

```ts
// src/workflows.ts
import { withEventMapper } from "@jive-sh/workflow-platform";
import { computeCheck } from "jive-agentic-workflow-compute-check/workflows";
import { mapPullRequestEvent } from "jive-agentic-workflow-dependency-updates";
import { dependencyUpdates } from "jive-agentic-workflow-dependency-updates/workflows";

export const workflows = [computeCheck, withEventMapper(dependencyUpdates, "task", mapPullRequestEvent)];

// src/index.ts
import { workflows } from "./workflows";
export const organizationDefinition = createOrganization({ ...ORGANIZATION_DEFAULTS, name: "my-org", workflows /* , … */ });
```

- The generated `dist/convex/installedWorkflows.ts` then imports `workflows` from `../../src/workflows`, so Convex runs
  the definitions exactly as the file builds them. Without the file, it is generated as before.
- The build fails, saying what to change, when the file exports no `workflows`, when its names or their order differ
  from the workflows `src/index.ts` declares, or when it pulls Node-only code into the Convex bundle: it bundles the
  file for the browser, as Convex bundles its default runtime, and names each file importing a Node or Bun built-in.
  Import each workflow from its package's `/workflows` entry, which Convex can bundle.

### Declarative 2FA on resource provider actions (`require2FA`, 0.90.0+)

Organizations can guard sensitive resource provider actions with 2FA approval directly in `src/index.ts` using
`require2FA(...)` and `twoFactor` on `createOrganization(...)`, grouping protected actions by caller (`human` and
`agent`):

```ts
import { Option } from "effect";
import {
  CONNECTOR_SPEC_DEFAULTS,
  ORGANIZATION_DEFAULTS,
  REQUIRE_2FA_DEFAULTS,
  connector,
  createOrganization,
  require2FA,
  resourceGroup,
  resourceProvider,
} from "jive-abstract-organization";
import { githubIdentity } from "jive-connector-github";
import { gitHost } from "jive-resource-provider-git-host";

const github = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "github", identity: githubIdentity });
const git = resourceProvider(gitHost);
const apiRepo = git.resource("repository", { connector: github, id: "acme/api" });
const coreRepos = resourceGroup("core-repos", [apiRepo]);

const critical = [git.permissions.repository.administer(coreRepos)];

export const organizationDefinition = createOrganization({
  ...ORGANIZATION_DEFAULTS,
  name: "my-org",
  connectors: [github],
  resources: [coreRepos],
  twoFactor: require2FA({
    ...REQUIRE_2FA_DEFAULTS,
    human: [...critical],
    agent: [...critical, git.permissions.repository["write-source"](coreRepos)],
    maybeDescription: Option.some("Confirm protected operations on core repositories"),
  }),
});
```

Multiple `require2FA(...)` calls can also be composed as an array (`twoFactor: [require2FA(...), require2FA(...)]`)
when different rules need distinct `maybeFunctions` filters or `maybeDescription` messages.

- **Human actions** (`connectors:on`, `connectors:call`): when a matching rule has `human: true`, calls without a
  fresh approved challenge fail closed with `{ status: "two_factor_required", challengeId, challengeNonce, ... }` and
  record a pending challenge in `twoFactorChallenges`. Once approved via `twoFactor:approve` with a cryptographically
  verified passkey/WebAuthn assertion, retrying the action consumes the single-use approval and executes.
- **Agent actions** (`workflows:callResource`, `workers:resourceCall`): when a matching rule has `agent: true`, calls
  fail closed with `{ status: "two_factor_required", challengeId, challengeNonce, ... }` until an authorized human
  approves the pending challenge via `twoFactor:approve`; retrying the same call then consumes the approval and
  proceeds.
- **Cryptographic WebAuthn / passkey verification (`0.97.0+`)**: every pending challenge stores a 32-byte
  cryptographically random base64url `challengeNonce`, a canonical SHA-256 `argsHash` of the exact action arguments
  (bound into `twoFactorFingerprint` alongside workflow `step` and `run`), and server-generated, secret-free approval
  screen fields (`changeSummary`, `actionLabel`, `resourceTypeLabel`, `targetLabel`, and optional `deviceId` /
  `deviceName` for human requests). `twoFactor:getChallenge`, `twoFactor:listPending` (indexed by `by_org_status_expires` to skip expired
  rows), `twoFactor:approve`, and `twoFactor:deny` include `serverNow` alongside `expiresAt`, and return both
  `challengeNonce` and a deterministic `webAuthnChallenge` (`base64url(SHA-256("jive-2fa-v1:" +
  canonicalJson(...)))`) binding organization, challenge ID and nonce, actor, requester, approving account, action,
  resource, step, `argsHash`, and expiry. By default, `twoFactor:approve` (a Convex `action` backed by atomic internal
  prepare/expire/commit helpers) verifies WebAuthn `AuthenticationResponseJSON` assertions (`verification.assertion` or
  JSON-encoded `verification.proof`) for `method: "passkey" | "webauthn"` via Web Crypto (ES256, RS256, and Ed25519 in
  COSE_Key or SPKI format) against the approving account's synced passkeys (`syncedPasskeys`, populated via
  `sessionSync` `syncPasskeys` or optional `passkeys` on session upserts/snapshots), enforcing the exact bound
  `webAuthnChallenge`, `rpId` hash, allowed `origin` (accepting Android `android:apk-key-hash:...` origins granted
  `delegate_permission/common.get_login_creds` in `/.well-known/assetlinks.json` with zero fetches for browser
  origins), `type === "webauthn.get"`, `crossOrigin !== true`, `UP` (`0x01`), and `UV` (`0x04`) flags. Denied challenges enforce a configurable denial
  cooldown (`twoFactorDenialCooldownMs`, default 15 minutes) for the exact same fingerprint, and `workflows:callResource`
  fails closed when an agent 2FA rule applies without a bound workflow run resource. Unverified proof strings and
  unconfigured `totp` proofs fail closed unless a custom `maybeVerifyProof` hook is injected; relying-party defaults
  resolve from `TWO_FACTOR_WEBAUTHN_RP_ID`, `TWO_FACTOR_WEBAUTHN_ORIGINS`, or `WEBSITE_DOMAIN` (defaulting to
  `jive.sh` / `https://jive.sh`) or explicit `maybeWebAuthn` / `maybeLookupPasskeys` configuration.
- **CI actions**: left as a `TODO(ci-2fa)` (expected to integrate with GitHub Actions human approvals / environments).
- Organizations with the default `twoFactor: require2FA(REQUIRE_2FA_DEFAULTS)` (`[]`) experience no behavioral change.
  `jive-organization cicd build` automatically emits `convex/twoFactor.ts`, includes `twoFactorTables` in
  `convex/schema.ts`, and wires `twoFactorAuth(organizationDefinition.twoFactorPolicy)` into `connectors` and
  `workflows`.

## Upgrading to 0.83.0

Use `@jive-sh/workflow-platform` 6 and regenerate the Convex API after updating the organization modules.
All authenticated public Convex calls below take a required `sessionToken: string` alongside their other
arguments. Send the session derived for this organization (`jive_org_…`). A global login token, a Convex
identity or a missing argument cannot authorize a request. Keep GitHub Actions jobs on the CI HTTP routes.

1. Include `...teamTables` and `...sessionSyncTables` in the schema. These store team membership and the
   `syncedSessions`, `revokedSyncedSessions` and `sessionSyncState` records. Keep the launch tables for compute.
2. Export `_applyEvent`, `_pruneStaleSnapshotSessions`, `_resolveSession`, `_resolveWorkerSession` and
   `pruneExpired` from `sessionSyncFunctions({ organization })` in `sessionSync.ts`. Keep `teams:bootstrapAdmin`.
3. Use `export default { providers: [] }` in `auth.config.ts`. Call `installSessionSyncHttp(http, { organization })`
   alongside `installCiHttp` and keep the worker data routes where present. Remove the old worker credential
   and key discovery routes. Deployment claims the session sync setup and configures `JIVE_SESSION_SYNC_SECRET`.
4. Configure worker access as shown under [Worker access](#worker-access). Drain old compute launches
   before switching. The launcher supplies a session bound to the launch and uses the deployment's site URL.

## What it provides

- The CLI `jive-organization` (built with `jive-abstract-library`'s `Cli`), exposing `jive-organization cicd <hook>`
  (an organization package's CI/CD hooks, below), `jive-organization dev` (watches `package.json` to keep
  `package.schema.json` up to date via `runDevServer`), and `jive-organization bootstrap` (initializes a fresh Convex
  deployment from the published template).
- Reusable audit phases and lint extensions exported from the package root (`organizationDefinitionAuditPhase`,
  `generatedConvexTypecheckPhase`, `localDeployTestAuditPhase`, `convexScansLintExtension`) for composing onto
  `defineAuditCommand`.
- For `convex.config.ts`:
  - `connectorAppEnv(components)` derives the Convex app's environment declaration
    (`defineApp({ env: connectorAppEnv(components) })`) from each mounted connector's `manifest`
    (`jive.connector.environment` in `<package>/package.json`) plus the organization's own `CONNECTION_KEY`, all
    optional. Static overrides supplied in a mount's `env` are omitted from the app's env unless another connector
    reads them from `app.env`.
  - `installConnectors({ app, installed, components })` mounts each connector the organization lists in `installed.ts`
    (`{ mount, system }`, the system read from the connector package's identity) under its mount name, with the
    component and `package.json` manifest `convex.config.ts` imports for it and any static overrides in `env`. Every
    connector receives this server's own `CONNECTION_KEY` plus only the environment variables its own manifest
    declares (static overrides from `env`, or references from `app.env`), never another connector's variables.
    Overriding `CONNECTION_KEY` (`ConnectionKeyOverridden`), setting an undeclared variable (`ConnectorEnvUndeclared`),
    naming an invalid variable in a manifest (`ConnectorManifestInvalid`), or listing mounts that disagree or repeat is
    refused before anything is installed.
  - `installWorkflows({ app, component, workflowNames })` installs `@jive-sh/workflow-platform`'s component once for
    each name in the organization's list of its workflows' names, under that name, so each workflow has one queue, one
    set of budgets and one lock. A list naming a workflow twice is refused (`WorkflowListedTwice`). The list is
    `installed.ts`'s `workflowNames`, read from each workflow package's `<package>/workflow-names`, a module that imports
    nothing (0.23.0). Convex evaluates `convex.config.ts` within one second on every push, so the config loads none of
    the workflows' code: the definitions, which load every step's code, stay in `installedWorkflows.ts`.
- For the app's function modules:
  - `connectorFunctions({ ...CONNECTOR_DEFAULTS, organization, installed, components })`, the functions over the connectors (below).
    What an organization says of its own (`ConnectorSettings`, `signInOf` for one) follows the defaults.
  - `computeFunctions({ mount, system, components })`: delegates to `@jive-sh/workflow-platform`'s
    `computeFunctions`, exposing only the worker report HTTP route (`workerReportPath`, `workerReport`) for the
    organization's compute connector. Workers and filesystems run through the generic `connectors:on`
    (Compute, below). The HTTP action `workerReport` is routed by `http.ts` at
    `workerReportPath` (`/connectors/compute/digitalocean/worker-report` for DigitalOcean).
  - `workflowFunctions({ workflowNames, workflows, components, connectors, workerModelResources, otherUses }, teams?)`: delegates
    to `@jive-sh/workflow-platform`'s `workflowFunctions` wired with this organization's `ConnectorInventory`,
    `resourceFunctionOf` call guard, provider registry, fail-open `observability.metric` step telemetry emitter
    (`createObservabilityStepTelemetryEmitter`), and person/team authorization: the internal functions over
    the workflows (registering, budgets, tasks, binding resources, giving out work, emitting step wait/execution timing
    telemetry via `emitStepTelemetry`, and handing a task to the workflow a
    sub-workflow step names; Sub-workflows, below), and `requirements`, what a member reads of each workflow's resources.
    When an organization exports `emitStepTelemetry` from `src/convex/workflows.ts` (as `src/template/` does) and has an
    active `observability.metric` connector (such as `jive-connector-maple`), step wait/input durations
    (`workflow.step.wait_duration`, `workflow.step.waits`) and active step execution durations
    (`workflow.step.duration`, `workflow.step.runs`) are emitted asynchronously under namespace `workflows` using an
    ephemeral single-call `ingest` grant; resolution follows workflow binding > organization `observability` default >
    first connected connector, and all failures fail open. Existing organizations that have not yet exported
    `emitStepTelemetry` continue registering without error until they add the export and re-register.
    `workflowNames` is the list `installWorkflows` is given (`installed.ts`), and `workflows` holds the definitions
    (`installedWorkflows.ts`, which only the modules that run workflows import). Definitions naming other workflows than
    `workflowNames` are refused (`WorkflowListsDiffer`), so the components and the functions over them never disagree.
    The app exports them from its `workflows` module, whose `register` the deploy runs. Each workflow registers in its own
    transaction: when one workflow's registration is refused, the remaining workflows still register and `register` then fails
    with `WorkflowRegistrationRefused` naming every refusal. Registration stores the source package
    from the workflow definition, when present, and `workflowView:list` returns the recorded package. `otherUses` adds records of uses of
    the resources beside the workflows' own step runs: `[machineLaunchUses]` with the compute launcher, or `[]`. `workerModelResources` names
    the models each workflow's own workers bring (Managed workers, below): `{}` where every model is a connector's.
    To migrate one review, set `maybeReview: Option.some(...)` on that definition in `installedWorkflows.ts`. Supply the step ID and its four
    BPMN outcome names (`revision`, `approval`, `rejection`, `failure`). Registration passes the settings only to that
    workflow. Set `maybeReview: Option.none()` and register again to return existing tasks to ordinary graph routing.
  - `workflowViewFunctions({ organization, workflows, components }, teams?)`: delegates to `@jive-sh/workflow-platform`'s
    `workflowViewFunctions` with this organization's person/team authorization (Workflow views, below). The app exports them from its `workflowView` module.
  - `proposalFunctions({ organization }, teams?)`: delegates to `@jive-sh/workflow-platform`'s `proposalFunctions` with this
    organization's person/team authorization (Proposals, below). The app exports them from its `proposals` module.
  - `computeLauncherFunctions({ organization, module, mount, workerModule, maybeWorkerScopedPool, workflows, connectors, components })`:
    delegates to `@jive-sh/workflow-platform`'s `computeHostLauncherFunctions` wired with this organization's
    `ConnectorInventory` and provider registry (Compute, below).
  - `workerFunctions` and `workerHttp`, re-exported from `@jive-sh/workflow-platform`, the restricted interface the organization's workers use (below).
  - `dependencyFunctions({ ...DEPENDENCY_DEFAULTS, organization, connectors, components, dependencies, module,
    maybeRepositoryAccounts, checkWriteAccess, maybeSourceHead })`: Add connector and Add workflow, which commit a
    package an owner adds to the organization's own repository (below).
  - `workflowCommentFunctions({ organization, workflows, maybeAnsweredBy, linkOf }, teams?)`: delegates to
    `@jive-sh/workflow-platform`'s `workflowCommentFunctions` with this organization's person/team authorization (Workflow comments, below).
  - `jiveAppCommentLink`: the `linkOf` that opens a comment on the organization's Workflows tab in the Jive app.
  - `keyFunctions({ organization }, teams?)`: the organization's passkey (P-256) and SSH
    (Ed25519) key storage and signing APIs, plus `signOrganizationPasskey` and `signOrganizationSsh` for this server's
    own actions (Organization keys, below). The app exports them from its `keys`
    module, whose internal `initialize` runs idempotently on deploy.
  - Declarative organization IaC & teams (`createOrganization`, `ORGANIZATION_DEFAULTS`, `connector`,
    `resourceProvider`, `resourceGroup`, `defineTeam`, `TEAM_DEFAULTS`, `orgPermissions`, `teamAuth`, `teamFunctions`):
    declare connectors, resource consts/groups, workflows, and teams as IaC (`src/convex/organizationDefinition.ts`),
    with a built-in default `admin` team (`ADMIN_TEAM`). User-to-team assignments (`0..N` teams per user) live as
    database records in `organizationTeamMemberships` (`teamTables`), managed through `src/convex/teams.ts`
    (`listTeams`, `listMemberships`, `myTeams`, `setMemberTeams`, `removeMember`, `syncResourceGrants`,
    `_accountTeams`). `jive-organization cicd audit` validates `organizationDefinition` (recording
    `audit:organization-definition` beside `audit:lint-scans` and `jive-abstract-library`'s audit sub-steps when
    `JIVE_CI_STEP_TIMINGS_FILE` is set), and
    `jive-organization cicd deploy` runs `teams:syncResourceGrants` idempotently after push.
- For `schema.ts`: `resourceTables` (what each declared resource is bound to), `connectorCliTables` (CLI v2
  `<connector>.<id>` aliases, per-provider defaults, generic repository/workflow bindings, and pending connect aliases),
  `workerTables`, `computeLauncherTables` (the platform's launch records), `proposalTables` (proposed versions),
  `commentTables` (workflow comments and their reactions), `spendingLimitTables` (the organization's spending limit,
  0.15.0), `workflowAdmissionTables` (the organization's workflow pause, 0.18.0), `keyTables` (sealed organization
  P-256 passkey root key, per-`rpId` passkey credentials, which connector each signing key belongs to, and sealed
  Ed25519 SSH key), `teamTables` (`organizationTeamMemberships`, per-user `0..N` team assignments inside the
  organization's Convex database), and `twoFactorTables` (`twoFactorChallenges`, pending/approved/denied/consumed
  resource-action 2FA approval records).

`bun test ./test` checks these over fakes in memory, and sub-workflows and workflow comments over the workflow
platform's real component under `convex-test`; `bun run test:integration` runs three fixtures on local Convex
backends: two workflows' tasks (`integration`), workers' tokens (`integration-worker`), and two real connectors,
`jive-connector-github` and `jive-connector-digitalocean`, with the CI gate, a connector that signs with the
organization's passkey and the real deployer (`integration-connectors`, ports 3274 and 3275). This package's own audit is
[jive-abstract-library's](https://github.com/jive-sh/jive-abstract-library#which-tests-the-audit-runs), using the same version that
`jive-abstract-abstraction` uses for the build. `bun run jive:cicd:audit` runs
every test here, and a pipeline those a change can affect, then the type check, the lint and the format check.
`integration-connectors` gives Convex's queries and mutations ten seconds instead of one, so a busy machine doesn't fail it: it doesn't
show that they fit in one second.

## Organization keys (passkeys and SSH)

Each organization owns its signing keys on its own Convex server (since `0.33.0`). Private keys are sealed at rest
under the server's `CONNECTION_KEY` using `jive-abstract-connector`'s AES-256-GCM `seal`/`open` with explicit 3-tuple
context bindings (`["jive-organization-key", "passkey", <organization>]` and
`["jive-organization-key", "ssh", <organization>]`) and never leave the server. Central-server organization passkey
APIs (`signingPasskey`, `accountKeys.orgKeychain`, and `POST /org-passkey/npm`) have been retired
([jive-sh/server#7](https://github.com/jive-sh/server/pull/7)).

For v1 connector passkey registration, Jive dropped browser extension page-flow automation
([jive-sh/jive-abstract-connector#3](https://github.com/jive-sh/jive-abstract-connector/issues/3),
[jive-sh/extension#1](https://github.com/jive-sh/extension/issues/1)) and embedded WebViews, and retired the manual
"Approve on npm" / 5-minute 2FA skip UI ([jive-sh/app#13](https://github.com/jive-sh/app/pull/13)). Instead, owners
register an organization passkey through validated deep links, concise setup instructions, and the Jive app acting as
a native OS Passkey Provider (Android 14+ `CredentialProviderService`, iOS 17+ and macOS 14+
`ASCredentialProviderViewController`). Native Jive app (`0.11.0+`) checks OS passkey provider state live
(`CredentialManager.isEnabledCredentialProviderService` / `ASCredentialIdentityStore`), gates the 2FA deep link behind
a blocking Step 1 Settings button, and reports `passkeyProviderEnabled` on native sessions to `@jive-sh/server` so
desktop and mobile web (`jive.sh`) reactively detect whether at least one user device has Jive enabled—supporting
same-device or cross-device WebAuthn QR passkey registration without localhost probes or Universal Link hacks.

- **Tables (`keyTables`):** spread into `src/convex/schema.ts`:
  - `organizationPasskeyKeys`: one P-256 ECDSA root signing key per organization, reused for every passkey the
    organization registers.
  - `organizationPasskeys`: per-relying-party (`rpId`) passkey credentials referencing the organization's single P-256
    root key, storing public metadata only (`credentialId` as 16 random bytes base64url, `publicKeySpki` as base64
    SPKI, `rpId`, optional `origin`).
  - `connectorPasskeySigners`: the mount each connector's signing key belongs to, with the key's SHA-256 only.
  - `organizationSshKeys`: one Ed25519 SSH key per organization whose OpenSSH public key line uses the `jive.sh`
    comment (`SSH_KEY_COMMENT = "jive.sh"`).
- **Initialization (`keys:initialize`):** internal action, idempotent and safe to run on every deploy. Creates the
  organization's P-256 root key and Ed25519 SSH key when missing without rotating existing keys. When an organization
  exports `keys:initialize` as an internal Action (as `src/template/src/convex/keys.ts` does), `jive-organization cicd deploy`
  runs it automatically after pushing the app.

### Functions (`keyFunctions`)

`keyFunctions({ organization })` exports these functions from the app's `keys` module, and `references` to its internal
ones. `keyFunctionsWith({ organization, module, workerPasskeyRpIds })` does the same for a module of another name, or for
an organization whose workers may use its passkeys:

| Function | Kind | Who may call | What it does |
| --- | --- | --- | --- |
| `initialize` | internal action, `{}` | Deployment admin key (deploy) | Idempotently creates the org's P-256 root key and Ed25519 SSH key if missing |
| `createPasskey` | public action, `{ sessionToken, rpId, origin?, challenge? }` | Organization `owner` | Site-agnostic passkey registration (`fmt: "none"`, no signing). Idempotent per `rpId`; returns `{ credentialId, publicKeySpki, rpId }` backed by the org's single P-256 root key |
| `lookupPasskey` | public query, `{ sessionToken, rpId }` | Organization `owner` or `member`, or `work` worker scoped to `rpId` | Returns `{ credentialId, publicKeySpki, rpId }` or `null` so the Jive app's native OS Passkey Provider (or daemon/client) can match `allowCredentials` on `credentials.get` |
| `listPasskeys` | public query, `{ sessionToken }` | Organization `owner` or `member` | Lists every registered passkey for the organization (public metadata only, sorted by `rpId`) |
| `signPasskeyAssertion` | public action, `{ sessionToken, rpId, credentialId, signedBytes }` | Organization `owner`, or `work` worker scoped to `rpId` | Verifies `credentialId` belongs to this organization and `rpId`, checks that `signedBytes` (`v.bytes()`) is an assertion for `rpId`, signs it with the sealed P-256 root key, and returns `{ signature }` (`v.bytes()`, 64-byte raw ECDSA `r\|\|s`) |
| `sshPublicKey` | public query, `{ sessionToken }` | Organization `owner` or `member` | Returns `{ publicKey }` (`ssh-ed25519 <blob> jive.sh`) or `null` before initialization |
| `signWithSshKey` | public action, `{ sessionToken, data }` | Organization `owner` | Signs `data` (`v.bytes()`) with the sealed Ed25519 key and returns `{ signature }` (`v.bytes()`, RFC 8709 wire signature `string "ssh-ed25519" \|\| string <64 bytes>`) |
| `lookupPasskeyInternal` | internal query, `{ rpId }` | Org Convex server / mounted connectors | Reads `{ credentialId, publicKeySpki, rpId } \| null` internally |
| `signSshInternal` | internal action, `{ data }` | Org Convex server | Signs SSH bytes in-process with no HTTP loopback and returns `{ publicKey, signature }` |

### Authentication and security guarantees

The server resolves the session and checks permissions for the requested operation.

- **People** need the relevant team permission for each operation. Passkey access can be restricted by relying party.
- **Compute workers** may use `lookupPasskey` and `signPasskeyAssertion` only for a relying party listed
  under their workflow in `workerPasskeyRpIds`. The server checks the live launch and its organization.
  Workers cannot create or enumerate passkeys or use the SSH key.
- **Refused callers and inputs:** unauthenticated calls, wrong-organization tokens, GitHub Actions CI jobs, `intake`
  workers and unknown roles are refused (`KeyAccessRefused`). Invalid `rpId`s, mismatched `origin`s, malformed
  `challenge` / `credentialId` values, and empty or oversized payloads are refused (`KeyInputRefused`). Credentials from
  another `rpId` are refused (`PasskeyNotFound`).
- **One site per signature:** every passkey of the organization shares one key, so the signed bytes alone decide where a
  signature works. The server signs only bytes that start with the SHA-256 of the `rpId` asked for
  ([WebAuthn's authenticator data](https://www.w3.org/TR/webauthn-3/#sctn-authenticator-data)), and refuses anything else
  (`KeyInputRefused`).
- **This server's own actions** can call
  `signOrganizationPasskey(ctx, { organization, module, rpId, maybeCredentialId, signedBytes })` or
  `signOrganizationSsh(ctx, { module, data })`, with `DEFAULT_KEYS_MODULE` as the `module`. They check the passkey and the
  bytes, not who asks. A connector signs another way, described next.

### What a connector may sign

A connector asks for a signature when its system wants the organization's passkey, as npm does before a guarded write.
It gets one only for the sites its identity declares (`passkeySites` in `jive-abstract-connector`), and this server
decides that, not the connector:

1. Each deploy runs `connectors:configurePasskeySigners` after `keys:initialize`. It gives every installed connector that
   declares a site a handle to `connectors:signPasskey` and a new random key of its own. This server keeps the key's hash.
2. The connector calls the handle with its key, the site and the bytes.
3. `signPasskey` finds the connector by its key and refuses a site that connector doesn't declare now. The bytes must name
   the same site.

A Convex handle doesn't say who runs it, which is why each connector has its own key. A new deploy replaces every key, and
a connector that no longer declares a site has none.

## Connectors

A connector is a dependency in the organization's `package.json`, mounted with `installConnectors`. Its component keeps
its own connections, sealed (AES-256-GCM) under this server's `CONNECTION_KEY`, its grants and its resources; the sealed
credential never leaves the component (`jive-abstract-connector`). Every connector keeps the organization's connections
under one name, the organization's own (`jive.organization.name`), so a connection kept for any other name is reached by
no function here.

`connectorFunctions` makes:

| Function | Kind | What it does |
| --- | --- | --- |
| `connections` | internal query, `{}` | The inventory: `[{ connection: "<mount>:<id>", system, types: [{ provider, type }] }]`, every connection of every installed connector, with no credential |
| `serverEnvironment` | internal action, `{}` | `[{ name, value }]`: the variables the connectors need from this server's own address (a compute connector's `WORKER_REPORT_URL`), which the deploy sets. An action, so on a server that has just started, each connector's first query runs under its own one-second limit |
| `configurePasskeySigners` | internal action, `{}` | Gives each installed connector that declares a passkey site its signer and a new key (What a connector may sign, above), and answers `{ configured, skipped }`; run automatically during deploy right after `keys:initialize` |
| `signPasskey` | internal action, `{ key, rpId, credentialId?, signedBytes }` | Signs for the connector the key belongs to, only for a site it declares. Connectors reach it through the handle they were given |
| `reconcileDeclaredResources` | internal action, `{}` | Checks each named `git-host` repository in `organizationDefinition.resources` and enables signed commits where needed. Returns counts for `applied`, `alreadyEnabled` and `skipped`, plus `warnings` with the repository and a reason for each failed check or update. |
| `reconcileObservability` | internal action, `{}` | Generated only for [declared dashboards and monitors](#dashboards-and-monitors-on-deploy). Returns `true` after reconciliation or fails the deploy. |
| `runDeploySetup` | internal action, `{ resources }` | Generic deploy-time cross-resource `setup` runner: resolves each declared resource's connection (`<connector>.<id>` or configured/unique `<provider>` default), validates its `setup` contract from the connector's live `connection.schema`, reads each bound linked resource's authoritative `immutableId` via `<linkedMount>:<linkedModule>:get` under a single-resource ephemeral `requires.get` grant revoked in `finally` (failing closed on miss, refusal, invalid `immutableId`, or error; omitting `immutableId` only when the found resource carries no `immutableId` field), constructs `ResourceRef` arguments (`{ provider, resourceType, id, system?, parts?, immutableId? }`), grants and revokes a single-resource ephemeral `setup.requires` permission, and invokes `<mount>:<module>:setup` returning per-resource results (`ready`, `inProgress`, `personNeeded`, `passkeyApproval`, `refused`, or `skipped`) |
| `removeResource` | internal action, `{ connection, provider, resourceType, id }` | Removes one resource through one of the organization's connections (`<connector>.<id>` or `<mount>:<id>`), as the organization: a holder made for this one call is granted the permission the connector's live `connection.schema` names in `requires.remove`, on that one resource, then `<mount>:<module>:remove` runs with `{ id }`, and the grant is revoked in `finally`. It answers what the connector answers, unchanged (npm's `packages.remove`: `removed`, `missing`, `personNeeded` or `refused`). Refused before any grant for a connection that isn't the organization's, a connector without `connection.schema`, or a type it doesn't provide |
| `call` | public action, `{ connection, module, function, args? }` | One resource function of one of the organization's connections (`repositories.get`, `workers.create`), for a CI-gate job or a person, as the caller's holder; never `setup` (which runs only through `connectors:runDeploySetup`) or the connection's, sign-in's or `passkeyReference`'s own functions, and the caller never names the connection or the caller in `args` |
| `issue` | public action, `{ connection, grant, idToken? }` | A connector's credential for one grant, made for a CI-gate job (never a person), with the job's repository, environment and token |
| `allow` | public action, `{ connection, holder, grants }` | An owner replaces a holder's grants on a connection (`<mount>:<id>` or `<connector>.<id>`): `{ repository: "<GitHub repository id>" }` (deploy holder `repository:<id>`), `{ ciRepository: "<GitHub repository id>" }` (narrow CI holder `ci-job:<id>`), or `{ account: "self" }` |
| `caller` | public query, `{}` | Who the server takes the caller for (`{ status: "allowed", kind, holder }` or `{ status: "refused", reason }`); the deploy checks it with its own job's token |
| `connectFromVariable` | internal action, `{ mount, reach, value }` | Connects a connector from a pipeline variable's value, as the app's `signInOf[mount]` makes its sign-in; the deploy calls it over HTTP with its key |
| `sealForImport` | internal action, `{ mount, credential }` | Seals a credential moved from another server under this server's key, bound as the connector binds it: `{ status: "sealed", sealed, keyVersion, organization, system }` |
| `pendingGitHostHandoffTarget` | internal query, `{}` | Checks whether any installed connector providing the organization's deploying `git-host` repository resource already has a connection (`alreadyConnected`, `noGitHostConnector`, or `{ status: "ready", connectors }`) |
| `importPendingHandoff` | internal action, `{ mount, system, account, blob?, sealed?, keyVersion?, fromSystem?, expiresAt, refreshable, reach?, owner?, resources? }` | Imports a newly created organization's pending `git-host` connector handoff claimed from `@jive-sh/server` on first deploy into an unconnected matching connector (preferring `connection:import`, falling back to `connection:importSealed` or `connection:connect`), recording its `default` alias and reconciling repository accounts |
| `groups` | public query, `{}` | A member's view of the connectors, grouped by the provider each implements, with each connection's account. Derives selectable `resourcePermissions` (with `neededFor` consumer labels derived from organization required resources, installed workflows, and live `resourceBindings`) from `connection.schema` (falling back to `connection.types`). Each connection carries `usedBy` consumer labels derived from live `resourceBindings`, `connectorRepositoryBindings`, `repositoryAccounts`, and the deploying repository connection; its `resources` is null while nothing lists them. Each connection also carries its `status` (`Connected`, `SetupIncomplete` with the `missing` steps, or `SignInExpired`), and `setup`, the steps a person takes at the connector's system (`OrganizationPasskey` and `OrganizationSshKey`, with `sshPublicKey` populated from the organization's SSH key when initialized). `passkeySetup` repeats the first `OrganizationPasskey` step for apps before 0.76.0 |
| `completeSetupStep` | public action, `{ connectionId, step }` | Owner-only: has the account's connector check one setup step at its own system and record it, only on this organization's account and only when the system confirms it. Refused when the organization has no passkey for an `OrganizationPasskey` step's site, or no initialized SSH key for an `OrganizationSshKey` step (whose `sshPublicKey` is passed from `keys:_keyState`) |
| `markPasskeyVerified` | public mutation, `{ connectionId }` | What apps before 0.76.0 call. It took the owner's word, so it now completes nothing and answers that Jive needs an update |
| `discover` | public query, `{}` (also `POST /ci/connectors/discover`) | Read-only generic schema and connection discovery: returns installed connectors, their live `connection.schema` (falling back to `connection.types` on pre-`0.12.0` connectors) with `neededFor` on each resource type, active `<connector>.<id>` connections with `usedBy`, per-provider effective defaults (`configured` or `first-connected`), and visible bindings (CI jobs see only bindings for their own repository) |
| `connect` | public action, `{ connector, id?, method?, inputs?, requested?, blob?, reach? }` | Owner-only: if `<connector>` is not installed yet, initiates installing `jive-connector-<connector>` through `dependencies:add` (returning `{ status: "installing", ... }`, idempotently reporting `alreadyPending: true` while deploying); once installed, starts a device-code sign-in or completes a direct `blob` connect under `<connector>.<id>` (defaulting `id` to `"default"`, supporting multiple accounts per connector) |
| `pollConnect` | public action, `{ connector, requestId, id? }` | Owner-only: polls a device-code `connect` request and records the `<connector>.<id>` alias on completion |
| `disconnect` | public action, `{ connection?, connectionId?, forgetUnreadable? }` | Owner-only: disconnects a connection addressed by `<connector>.<id>` or legacy `<mount>:<id>`, cleaning up its stored alias and any default pointing to it |
| `on` | public action, `{ provider, resource, action, connector?, workflow?, args? }` (also `POST /ci/connectors/on`) | Generic `<resource-provider>.<resource> <action>` dispatch: resolves the target connection by precedence (explicit `connector` override > organization binding for calling repository or workflow > organization default for `<provider>`), reads `<module>.<action>` from the connector's live `connection.schema`, enforces `resourceFunctionOf` (refusing `setup`, which runs only through `connectors:runDeploySetup`), and invokes the connector under the caller's verified holder (`account:<account>`, deploy `repository:<repoId>`, or narrow CI `ci-job:<repoId>`). Verified CI jobs (`job` or `ci-job`) calling `observability.metric` `ingestBatch` with `args.id === "cicd"` on a connection resolved via repository binding or org default (not an explicit override) are authorized via an ephemeral single-call `ci-telemetry:<uuid>` grant scoped strictly to `{ resourceType: "metric", instance: "cicd", permission: "ingest" }` and revoked in `finally` |
| `setProviderDefault` / `clearProviderDefault` | public mutations, `{ provider, connection }` / `{ provider }` | Owner-only: configures or clears the organization's default connection (`<connector>.<id>` or `<mount>:<id>`) for a `<resource-provider>` |
| `setBinding` / `removeBinding` | public mutations, `{ scopeKind, scopeId, provider, resource?, connection }` | Owner-only: declares or removes a repository (`"repository"`) or workflow (`"workflow"`) binding for a `<resource-provider>` (optionally narrowed to `<resource>`) |

### Generic CLI v2 connector APIs (`connect`, `disconnect`, `discover`, `on`)

Organizations spreading `...connectorCliTables` into `src/convex/schema.ts` and exporting the CLI v2 functions from
`src/convex/connectors.ts` (as `src/template/` does) expose a fully generic backend for `@jive-sh/jive` CLI v2 and
`@jive-sh/app` with zero hardcoded provider or connector names:

- **Auto-install on `connect`:** Because Convex mounts connector components statically in `convex.config.ts`, calling
  `connectors:connect` for an uninstalled connector checks `dependencies:additions` for a pending deploy and otherwise
  calls `dependencies:add` for `jive-connector-<connector>`, returning `{ status: "installing", package, version, commit,
  repository, alreadyPending }`. Once the organization's pipeline deploys the commit, calling `connect` initiates or
  completes connecting the account under `<connector>.<id>`.
- **Sign-in method.** When a connector offers several sign-in options, pass the chosen option's `id` as `method` to
  `connect`. This works for both device sign-in and direct credentials. The `groups` and `discover` queries return
  `method` on each connection when the connector reports it. Older connections may omit the field.
- **Multiple accounts per connector (`<connector>.<id>`):** `connectorConnectionAliases` maps each active connection to
  its organization-chosen `<id>` (defaulting to `"default"` on first connect). Connecting a second account activates
  additional accounts when supported and refuses duplicate active aliases. `disconnect` accepts either `<connector>.<id>`
  or `<mount>:<componentConnection>`.
- **Precedence on `on`:**
  1. Explicit `connector` override (`<connector>.<id>` or `<mount>:<id>`),
  2. Organization's declared binding for the calling repository (`connectorRepositoryBindings`, then `repositoryAccounts`
     pin; a connector outside `additionalAccountMounts` uses its sole connection as the catalog lists it, and the call
     only records the repository, so it reads that connector's accounts once) or workflow (`connectorRepositoryBindings`,
     then `resourceBindings`) — failing closed if the bound connection was disconnected,
  3. Organization's default connector for `<resource-provider>` (`connectorProviderDefaults`, defaulting to the first
     connected connector implementing `<resource-provider>`).
- **Auth & CI gate invariants:** `connect`, `pollConnect`, `disconnect`, `setProviderDefault`, `clearProviderDefault`,
  `setBinding`, `removeBinding`, and `allow` strictly require an organization `owner` (never non-owner members, workers,
  or CI OIDC tokens). `discover` and `on` (plus `POST /ci/connectors/discover` and `POST /ci/connectors/on` mounted
  automatically by `installCiHttp`) admit organization owners/members (`account:<account>`), deploy jobs passing
  `pipelineJobOf` (`repository:<repoId>`), and non-deploy shared-pipeline CI jobs (`context`, `build`, same-repo
  `pull_request`) passing `pipelineCiJobOf` under the separate `ci-job:<repoId>` holder. Deploy-only routes
  (`/ci/connectors/call`, `/ci/connectors/issue`, `/ci/caller`) remain
  gated solely by `pipelineJobOf`, and `pull_request_target`, `schedule`, self-hosted runners,
  other-org repositories, non-shared workflows, and tokens older than one hour are always refused.

### Typed client for `connectors:on` (0.100.0+)

Daemons, CLIs (such as `@jive-sh/jive` and `jive-daemon` consumers), and apps can invoke an organization's
`connectors:on` action without hand-writing `makeFunctionReference("connectors:on")`, argument shapes, or response
codecs by importing the shared client contract from `jive-abstract-organization/app/connectors/on-client.js` (zero
server-runtime or Node/Bun imports — also re-exported from the package root `jive-abstract-organization` and
`jive-abstract-organization/app/index.js`):

```ts
import { Option } from "effect";
import { CONNECTOR_ACTION_CALL_DEFAULTS, createConnectorsOnClient } from "jive-abstract-organization/app/connectors/on-client.js";

// Works with ConvexHttpClient, convex-test, or any proxy implementing { action(ref, args) }
const connectors = createConnectorsOnClient(convexClient);

const outcome = await connectors.on({
  ...CONNECTOR_ACTION_CALL_DEFAULTS,
  provider: "classifier",
  resource: "classifier",
  action: "classify",
  maybeArgs: Option.some({ id: "skill-routing", text }),
  sessionToken,
});

if (outcome.status === "answered") {
  // outcome.connection, outcome.result
} else if (outcome.status === "two_factor_required") {
  // outcome.challengeId, outcome.challengeNonce, outcome.webAuthnChallenge, outcome.connection
} else {
  // outcome.reason, outcome.connection (Option<ResolvedConnection>)
}
```

Exported symbols (sharing the exact `onActionArgsValidator` and `onResultValidator` used by `app/connectors/on.ts` so
server and client stay in lockstep):

- `DEFAULT_CONNECTORS_MODULE` (`"connectors"`), `CONNECTORS_ON_ACTION` (`"connectors:on"`), `connectorsOn`, and
  `connectorsOnReference(module?)` returning a typed `FunctionReference<"action", "public", OnActionArgs, OnResult>`.
- Convex validators and types: `onActionArgsFields`, `onActionArgsValidator` (`OnActionArgs`),
  `resolvedConnectionValidator` (`ResolvedConnection`), `onResultValidator` (`OnResult`), and
  `twoFactorRequiredValidator` (`TwoFactorRequiredResponse`).
- Effect `Schema` codecs: `OnActionArgsSchema`, `OnResultSchema` (`OnAnsweredResultSchema`, `OnRefusedResultSchema`,
  `OnTwoFactorRequiredResultSchema`), `ResolvedConnectionSchema`, `TwoFactorRequiredSchema`, and `encodeOnActionArgs`.
- Runner helpers: `invokeConnectorAction(runner, call, options?)` and `createConnectorsOnClient(runner, options?)`
  accepting any `ConnectorsOnRunner` (`{ action(reference, args): Promise<unknown> }`) alongside
  `CONNECTOR_ACTION_CALL_DEFAULTS` and `CONNECTORS_ON_CLIENT_DEFAULTS`.

An owner connects a connector from the Jive app's Connectors page through `startSignIn` and `pollSignIn`, which run the
connector's own device sign-in inside its component. The sign-in serves this organization, with a reach in the
connector's own names: a connection's reach names parts of its connector's resource ids (`jive-abstract-connector`).
The connector's identity declares which reach it needs (`reach`):

- `"account"`: everything the signed-in account holds (`*`).
- `"repositoryOwner"`: the login of the account that owns the organization's repositories
  (`ORGANIZATION_GITHUB_OWNER_LOGIN`, which the deploy sets). A server with no login set gives `*`, which GitHub's shared
  sign-in refuses.

A connector that declares neither can't be signed in to, here or through the CLI's `connect`. It has to be built with
`jive-abstract-connector` 0.14.0 or later.

Nothing in this server's code decides by a connector's name. `test/provider-names.test.ts` fails when code does, and
lists the exceptions left, each with the ticket that removes it.

A credential moved here from another server is sealed by `sealForImport`, then stored by the deployment's admin with
the connector's own internal `connection:store` (`convex run --component <mount> connection:store '{ organization,
system, account, reach, sealed, keyVersion, expiresAt, refreshable }'`). A component's internal functions are no app's
to call, so no function here stores it.

A resource a workflow declares (`resources: { source: { provider: "git-host", type: "repository", permissions: ["read"] } }`)
is bound to one connection of the inventory, read from the connectors each time a binding is checked, so a connection
made or ended since the last deploy counts at once. Git organization and repository IDs use the provider's canonical
spelling. A stored `Jive-SH/Docs` binding still reads `jive-sh/docs`. Reading it leaves the original row intact.
The next bind writes the canonical ID. Case-sensitive model IDs, library IDs and child paths retain their spelling.

Binding a resource also grants the workflow, as the holder `workflow:<name>`, exactly the permissions it declares on the
bound instance, at that connection's connector, in the same transaction (0.14.0). The organization's binding is its
consent to the workflow using the resource, so no owner grants it separately. Binding it elsewhere moves the grant, and
unbinding takes it away. A permission the connector doesn't have refuses the binding. A compute worker resource declares
`permissions: ["run"]` on its bound pool. Moving or removing that binding revokes access on the old pool.

A run of a step that lists a resource reaches it through that connector's API, never with its credential (Resource
calls, below). A workflow with an unbound required resource starts nothing. `createTask` and
`requeueTask` refuse it (`ResourceUnbound`), timer turns skip it, `take` passes over its steps, and `unboundResources` and
`resourceRequirements` say why. A binding whose connection is gone keeps its connection id and counts again once that
connection is back; it never moves to another connection of the same connector.

An unbound [model alternative](#model-groups-0310) only removes that choice from consideration. A resource used
outside its group remains required unless the organization explicitly assigns it to a managed worker.

When upgrading an existing organization to 0.16.0, export `timerTurnDue` from its Convex `workflows` module and run
`register` again after deploying. The hook checks resource bindings and the organization's agent spending hold before
the platform creates a timer task.

A member reads each workflow's resources with `requirements({ workflow })` (`resourceRequirements` is the same, for
the deployment's key). A bound resource also carries `use`, how its latest use ended, so the app can say whether the
binding works without guessing:

- `{ status: "worked", at, step, endState }`: the newest ended run of a step whose access names the resource reached
  an end state;
- `{ status: "failed", at, by: "step", name, reason }`: that run failed, with the step's error;
- `{ status: "failed", at, by: "machine", name, reason }`: a machine the compute launcher started for the resource
  ended after that run without working: never started, failed, timed out, passed its deadline or vanished at the
  connector (`machineLaunchUses`; a machine removed or exited cleanly says nothing about the resource);
- `{ status: "unused" }` means no ended use was found in the recent history.

The organization reads the ten newest attempts per step once, including running attempts. For a model group,
only the selected resource counts as used. The latest matching ended use across steps and machines wins.
Starting work reads bindings without this history.

## Add connector and Add workflow

An owner adds a connector or a workflow to the organization from the Jive app. The app calls the organization's
`dependencies:add` with the package's name. `dependencyFunctions` makes that function, and the template exports it from
`src/convex/dependencies.ts`. The organization's server checks that Jive's public package index lists the package, and
reads npm's document of the version the `latest` tag names. It then commits one change to its own repository's `main`,
through the organization's git host connection. The change pins that version in `package.json` and lists the package
where the template installs it. The organization's pipeline deploys the commit. `additions` lists what owners added,
each marked deploying until the running server was built with its version.

### What Add connector accepts and writes

Add connector accepts a connector of the connector redesign: a `jive-connector-<system>` package that depends on
`jive-abstract-connector` and on at least one `jive-resource-provider-<kind>` (or legacy
`jive-abstract-resource-provider-<kind>`) package. The connector's
published manifest says how to install it, under `jive.connector`, which jive-abstract-connector's build writes from
0.10.2:

- `identity`: the export of the package's main entry that is the connector's identity, such as `githubIdentity`;
- `component`: the name the connector's component gives itself, which the organization mounts it under, such as
  `github` or `taskBoardJira`;
- `environment`: every environment variable the component declares.

npm's version document carries the whole published manifest, so the server reads the block from there and never runs
or parses the connector's code. The commit adds five lines, in the form the template uses for its connectors. They end
with a semicolon where the file's other imports do, and an entry that would make its line longer than 160 characters is
broken over several, as `bun fmt` does (0.60.0). For `jive-connector-jira`:

- `installed.ts` imports the identity: `import { jiraIdentity } from "jive-connector-jira"`.
- `installed.ts` lists the connector last in `connectors`:
  `{ mount: "taskBoardJira", identity: jiraIdentity, requestedResources: true, modelGroups: false, movesFrom: [] }`.
- `convex.config.ts` imports the component: `import taskBoardJira from "jive-connector-jira/convex.config.js"`.
- `convex.config.ts` imports the manifest: `import taskBoardJiraManifest from "jive-connector-jira/package.json"`.
- `convex.config.ts` mounts it last in `components`:
  `taskBoardJira: { component: taskBoardJira, manifest: taskBoardJiraManifest, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } }`.

The `env` holds only static overrides for variables in `environment`: `REQUIRE_ACCOUNT_ACTIVATION` is set to `"true"`
when declared, as the template sets it for GitHub, and a component that does not declare it is mounted with an empty
`env` (`backendHostConvex: { component: backendHostConvex, manifest: backendHostConvexManifest, env: {} }`). Every
other variable in the connector's `jive.connector.environment` (such as `WORKER_REPORT_URL` or `NPM_REGISTRY_URL`, or
any custom connector's variables) is declared on the app by `connectorAppEnv(components)` and wired to that connector
alone by `installConnectors` alongside `CONNECTION_KEY`.

Add connector writes only these lines. A compute connector also needs `computeFunctions` (its worker report route) in
`http.ts` (Compute, below). The npm connector's sign-in from a pipeline variable also needs `jive.organization.connect`
(Deploying an organization, below). An organization adds those by hand.

### What Add workflow writes

Add workflow accepts a `jive-agentic-workflow-<name>` package built with jive-abstract-agentic-workflow 0.5.0 or later,
whose published manifest exports `<package>/workflow-names` (0.23.0). The commit edits two files, in the form
jive-sh-organization uses. For `jive-agentic-workflow-skill-refinement`:

- `installed.ts` imports the workflows' names, from a module that imports nothing:
  `import { workflowNames as skillRefinementWorkflowNames } from "jive-agentic-workflow-skill-refinement/workflow-names"`,
  and spreads them last into `workflowNames`, which `convex.config.ts` installs a component per name from.
- `installedWorkflows.ts` imports the definitions:
  `import { workflows as skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows"`, and spreads them
  last into `workflows`, which `workflows.ts` gives `workflowFunctions`.

### What is refused

Nothing is committed for any of these:

- a caller who isn't an owner of the organization;
- a package that Jive's index doesn't list, or that is already a dependency;
- a retired `jive-connector-<kind>-<system>` package, which depends on a `jive-abstract-connector-<kind>` package
  instead of a resource provider (all 14 legacy pre-rename packages have zero active code dependents, 3 legacy GitHub
  repositories are deleted, and npm unpublish is tracked in
  [jive-sh/jive-abstract-connector#1](https://github.com/jive-sh/jive-abstract-connector/issues/1));
- a connector whose manifest declares no `jive.connector`, because a build before jive-abstract-connector 0.10.2
  published it. The answer says to rebuild it on 0.10.2 or later and publish it again;
- a connector whose identity `installed.ts` already imports or declares, whose mount `installed.ts` already lists, or
  whose component name `convex.config.ts` already imports or declares;
- a workflow package whose manifest exports no `<package>/workflow-names`, because a build before
  jive-abstract-agentic-workflow 0.5.0 published it. The answer says to rebuild it on 0.5.0 or later and publish it
  again;
- a workflow, to an organization with no `src/convex/installedWorkflows.ts`, made from a template before 0.23.0
  (Upgrading to 0.23.0, below).

An organization made from a template before 0.22.4 hits the last of these when it adds `jive-connector-github`. It
installs the retired `jive-connector-git-host-github`, whose identity is also named `githubIdentity`. Such an
organization moves to `jive-connector-github` with `movesFrom` (Making an organization, below).

A repository that commits `bun.lock` is refused unless the organization prepares lockfiles (`trackedLockAdd`). Then
Jive's shared CI runner resolves the lockfile, and the commit carries it with the server's own edits. The server accepts
the runner's result only for the package, version and commit it asked for, made from the same old `bun.lock` and the same
`package.json` with the package pinned.

The runner also says which `jive` block of the package npm gave it (`jiveSha256`), and the server accepts the result only
when npm gave it the same one. It is the SHA-256 of the block as JSON without spaces, with the keys of every object
sorted, or of nothing when the package has no such block (`canonicalJson` in `app/dependencies/lock-preparation.ts`).

### What an organization decides

`dependencyFunctions` has no default for three settings, because each says who may write or what is checked first:

- `maybeRepositoryAccounts`: the account each repository keeps to (`repositoryAccountFunctions`). With none, the
  organization's one git host connection commits, and with several nothing does.
- `checkWriteAccess`: whether that account has to show that it can write to the repository before it is used.
- `maybeSourceHead`: reads which commit `main` is at from the git host itself, as a function that answers an Option. The
  connector's archive is then refused unless it is of that commit and of the repository with the organization's own ids.
  With none, the archive is the one the connector gives for `main`.

## Workflow views (0.9.0)

A member reads workflows with their synced organization session. `workflowViewFunctions`
provides the queries and controls in the template’s `workflowView` module. To add activity diagrams to an existing
organization, export `activityRuntime` alongside `workflow` in that module and install
`@jive-sh/workflow-platform@^5.6.0`. Pass the graph from `workflow` to `activityOfGraph`. Use the result and the separate measurements
from `activityRuntime` with `mountActivity`.

| Function | What it answers |
| --- | --- |
| `list` | Every installed workflow, in install order: whether it has agent and code steps, and once registered its version, its tasks queued on lines, in steps and at each end state, and its budgets |
| `workflow` | `{ workflow }`: the graph it runs and its version |
| `activityRuntime` | `{ workflow, asOf }` returns the current queue, running tasks and measurements for the last hour, day and week. Supply `asOf` in Unix milliseconds. Missing measurements stay null. |
| `counts` | `{ workflow }`: its tasks on each line, in each step and at each end state |
| `tasksAt` | `{ workflow, place, paginationOpts }`: the tasks at a line, a step, the queue in front of a step or an end state, oldest first |
| `stepStats` | `{ workflow, step, since, until? }`: a step's runs, spend, end states and time per task |
| `stepRuns` | `{ workflow, step, since?, paginationOpts }`: a step's runs, newest first |
| `task` | `{ workflow, task }`: one task's record |
| `workflowPause` | `{}` (0.18.0): whether the organization stopped admission to every workflow |
| `setWorkflowPause` | `{ paused }`, an owner's call only (0.18.0): stops or resumes admission to every workflow |
| `setBudgets` | `{ workflow, budgets: { agents, cpu } }`, an owner's call only (0.13.0): how many of its agent steps and code steps may run at once, each a whole number from 0; others get `InvalidBudgets` |
| `spendingLimit` | `{}` (0.15.0): the organization's one spending limit across every workflow (`{ limit, setAt }` or null), its newest good reading (`{ used, readAt, resetsAt? }` or null), the newest read that failed after it, and whether it holds every agent step back now (`holds`) |
| `setSpendingLimit` | `{ limit }`, an owner's call only (0.15.0): sets the spending limit, a finite number from 0; others get `InvalidSpendingLimit` |

Each answers only a person of this organization, owner or member; no token, a worker's, a CI job's or another
organization's member's is refused (`WorkflowAccessRefused`), and a workflow the organization doesn't install is
`WorkflowNotRegistered`. The mutations require an owner.

While admission is stopped, new agent, code and sub-workflow steps wait on their queues, and timer turns are skipped.
Steps already running can finish. Resume wakes queued sub-workflow steps and existing limits still apply.
When upgrading to 0.18.0, spread `workflowAdmissionTables` in `schema.ts` and export `registerOne` alongside
`register` from the organization's `workflows` module so deployment applies the current pause to each registered workflow.

While the spending limit holds, `take` gives out no agent step of any workflow and still gives out code steps; a step
already running runs to its end. Each reading is recorded through the internal `recordSpendingReading({ read })`, as
`{ kind: "read", reading }` or `{ kind: "failed", failure: { error, at } }`. A failed read keeps the last good reading,
which still decides. Nothing records readings yet: what a reading measures is open (`@jive-sh/workflow-platform`'s
MIGRATION.md, P14). An organization made before 0.15.0 adds `...spendingLimitTables` to its `schema.ts`.

For a legacy agent step with a generative resource priority, `take` checks all workflow bindings and the spending limit
before selecting a model. The connector must expose a transactional `inference.capacity` query accepting
`{ connection, caller, id }`. It checks the workflow grant on that installed ID and returns `{ available: boolean }`
from its capacity records. The organization allows one active step run per bound connection and instance, including
when different workflows bind the same account. The claim is made with the take and becomes reusable when that
run ends or its lease expires. A worker using this protocol advertises `modelPriority: true`.
The worker passes the selected declaration to its connector-backed runner. A generative resource call uses the
selected instance as the connector operation's `id`.

### Model groups (0.31.0)

Use `@jive-sh/workflow-platform@^5.6.0` in the organization and its worker. Include `ES2024` in the TypeScript
`lib` settings for the organization and its Convex functions so `Map.groupBy` is available. Keep `...resourceTables` in the
organization schema and export the new internal `modelGroups` query from `workflowFunctions` in
`src/convex/workflows.ts`. The public member query remains `workflowView:activityRuntime`. Existing workflows
without groups keep their original worker protocol.

Each agent or decision step names an ordered group of exact resource and model pairs. Two resources can offer
the same model. A worker sends `modelGroups: true`. The organization selects the first authorized, available
pair in declaration order, reserves it in the claim transaction and returns `modelChoice` with the resource,
model and connector display name. `modelResource` names the same resource. The worker receives the selected
binding and the step's other required bindings. If no choice qualifies, that step stays queued. Other steps
can run, and a later claim can use a recovered account.

**Connector resources.** Set `modelGroups: true` on each installed connector that supports exact model checks, and `false` on the others.
Bind each resource to an organization connection and one instance. The connector must expose the following
read-only Convex query and check the caller's grant and model support without performing inference.

| Resource | Query | Grant | Instance |
| --- | --- | --- | --- |
| `agentic/generative-inference` | `inference.capacity` | `generate` | Installed account ID |
| `classifier/classifier` | `classifiers.capacity` | `classify` | Exact model ID |

Both queries accept `{ connection, caller, id, model }`. Return `null` for an unauthorized or unsupported pair.
Otherwise return `{ available, windows }`. Each window has a public `window` label and a `remainingPercent`
between 0 and 100 or `null` for an unknown reading. Zero is measured. Use `windows: []` for unsupported
reporting and `null` or omission for unavailable readings. The connector determines availability separately.
A window can also carry `resetsAt`, when it starts over in Unix milliseconds. Return the public plan name as `plan`,
such as `Claude Max`, beside `windows`. Omit either one when the provider does not supply it.

The server checks the live lease, selected pair, binding, grant and capacity again on each model call.
`inference.generate` requires the selected `model`. `classifiers.classify` takes only `state` and `questions`.
Omit `id` on both calls. The server supplies the pinned instance and refuses a changed binding or model.

**Managed workers.** For device-provided models, supply the same `workerModelResources` map to both
`workerFunctions` and `workflowFunctions`. For example, `{ editing: ["primary", "backup", "judge"] }`
allows only those declarations of the `editing` workflow. No connector binding is needed for those resources.
The synced session identifies the account and device. The organization configures allowed workflows.
Send the exact registered `packageVersions` by workflow name and a top-level `modelOffers` array on
`workers:take`. Each entry has `workflow`, `resource`, `model`, a public `connector` label, `available` and
optional `windows` and `plan` as above. Deploy the organization before a worker sends `plan` or `resetsAt`, because
earlier versions refuse fields they do not know. Never send account identifiers, paths or credentials. Include unavailable choices
for reporting. If an agent also lists a worker-provided classifier, it needs an available offer for that
classifier as well. Bindings with `connection: "worker"` authorize local execution only. They grant no remote
connector calls. A timer or feedback item can enter the queue before any device offers a model.

**A managed worker waiting for tasks (0.93.0).** The generated `workers` module also exports `waiting` and
`reportModels`, through `workflows:waiting` and `workflows:reportModels`, so a managed worker needn't ask `take` on a
timer:
- `workers:waiting({ sessionToken, steps })` is a live query. It names the steps the worker serves, as it names them
  to `take`, and answers those that could hand out a task now, with the flows at the head of their queues. The worker
  calls `take` once for each answer that lists one.
- `workers:reportModels({ sessionToken, packageVersions, modelOffers })` keeps the worker's device reading current
  while it waits, as `take` would, and answers `{ renewInMs }`.

Both take the same synced session as `take` and refuse a workflow outside the organization's allowed list. See
`@jive-sh/workflow-platform`'s README, "Waiting between takes (6.9.0)".

During an upgrade, a worker matching the registered resource-free package can finish non-entry work and
resume interrupted steps while registration waits. It receives no new grants. New entries wait for registration.

**Member reads.** Each runtime group reports ordered choices and the zero-based `active` index for new work,
or `null` when none is available. A missing group means no report. Reading activity reserves no capacity.
Members see connector readings and their own account's latest managed device report for the registered
version. Device readings expire after three minutes (unchanged reports are only rewritten once half of that
lifetime has elapsed), so a waiting worker renews its own every two minutes with `reportModels`. They never authorize a take. The task and step history
show the model and connector label recorded at claim time, even after routing changes.

## Proposals (0.9.0)

A proposal is another definition of one of the organization's workflows, kept beside the one it runs so a member can see
both and comment on either; it is only drawn, never run. `workflowProposals` keeps one row per `{ workflow, ref }`,
where `ref` is a branch name or `pull/<number>`, with its `title`, its `source` (where it came from, in words or a link)
and its `graph`. A proposal may name a workflow the organization doesn't install yet, such as a new sub-workflow.
Comments on a proposal name it as `version: { kind: "proposal", ref }`.

- `list({ workflow })` and `get({ workflow, ref })` answer a member, as the workflow views do: the proposals newest
  first without their graphs, and one proposal with its graph or null.
- `put({ workflow, ref, title, source, graph })` and `remove({ workflow, ref })` are internal: only the deployment's own
  key writes a proposal. `put` replaces a proposal under the same ref, and refuses (`ProposalRefused`) a graph the
  platform's `problemsOf` finds a problem in, a graph of another workflow, and a ref with spaces. Removing a proposal
  keeps its comments.

Where proposals come from (a pull request's build, a branch the server reads through its git-host connection, or an
agent's design) is not decided yet; each of those ends in `put`.

## Sub-workflows (0.8.0)

A step that is another workflow (`step.workflow`, or `step.each` with `collect`, in `@jive-sh/workflow-platform` 1.x)
hands its task to that workflow, and the child's end comes back to the parent's step, as the platform's README
describes under "Sub-workflows". The two workflows' components never call each other: `register` gives every workflow
the handles of two hooks that the app's `workflows` module exports, and each component schedules them.

- `startSubWorkflowTasks`: the parent's component schedules it when a task enters a sub-workflow step. It gets one
  entry for the task itself, or one per item of the `each` list. For each entry it creates a task in the child
  workflow's component, with the parent's reference, and records the child's id on the parent. It creates five per
  transaction and schedules itself for the rest, so a list of thousands stays under Convex's one-second limit. An
  entry whose child already exists, or whose parent has left the step, is skipped, so a hook sent twice creates one
  child.
- `subWorkflowTaskEnded`: the child's component schedules it when a child ends, and it tells the parent's component.
  The parent's step collects the child's fields (`collect`) or copies the fields it `returns`, and ends once every
  child has ended, with the child's end state for `step.workflow` and `ended` for `step.each`. A child at an end
  state that one of its change events resumes is parked, not done: the parent's step waits, and hears of the child
  only when it ends for good. When a child re-opens after its parent moved on, its new end is kept on the parent as a note.
- `sweepSubWorkflowTasks({ olderThanMs })` sends again what a sub-workflow step lost: an entry whose child a timed-out
  hook never created, or a fan-out batch that was lost. It covers every workflow with a sub-workflow step, only what
  has waited `olderThanMs`, and creates nothing twice. It runs only when called; nothing schedules it.

`register` refuses an organization whose sub-workflow step names a workflow the organization does not install
(`SubWorkflowNotInstalled`, naming the step, its workflow and the missing workflow), and registers none of its
workflows.

`test/sub-workflows.test.ts` runs a parent and its child through the platform's real component under `convex-test`.

## Workflow comments (0.10.0)

People comment on the elements of a workflow's diagram in the Jive app, the way they comment on a document, and a
workflow answers them. The organization's server keeps the comments, and each new comment becomes a task of the
workflow the organization names to answer comments, so nobody has to watch for them. That workflow's steps read the
conversation and reply, react and edit as named agents.

An organization turns them on with `comments: true` in `createOrganization`, and `jive-organization cicd build`
(0.111.0) generates the rest:

- `comments.ts` calls `workflowCommentFunctions` with the organization's team policy (`teamAuth(organizationDefinition.policy)`),
  `jiveAppCommentLink`, which opens a comment on the organization's Workflows tab in the Jive app, and `maybeAnsweredBy`.
  `maybeAnsweredBy` names the installed workflow that has a step whose access lists the `WorkflowComments` service,
  since only that workflow's runs may use the comments. If no installed workflow has such a step, it is `Option.none()`.
  If more than one does, the build fails and names them.
- `workflowComments.ts` exports the member functions, which the app calls.
- The generated `workers` module also exports the worker functions, which the platform's compute worker calls beside
  `take` and `complete`.
- The schema spreads `commentTables`.

```ts
// dist/convex/comments.ts, generated
export const comments = workflowCommentFunctions(
  {
    organization,
    workflows: { createTask: makeFunctionReference<"mutation">("workflows:createTask"), workflow: makeFunctionReference<"query">("workflows:workflow") },
    maybeAnsweredBy: Option.some("commentAnswering"),
    linkOf: jiveAppCommentLink,
  },
  teamAuth(organizationDefinition.policy),
)

// dist/convex/workflowComments.ts, generated
export const { list, add, react, edit } = comments
// dist/convex/workers.ts, generated, beside take, complete and the rest
export const { commentGet, commentReact, commentReply, commentEdit } = comments
```

An organization that overrides `workers` (`maybeExtensions.overrideModules`) re-exports the four worker functions
from its own `workers.ts` with `import { comments } from "./comments"`, which resolves to the generated module. A
`comments.ts` or `workflowComments.ts` in the extensions directory replaces the generated one. Without
`comments: true`, none of these modules, exports or tables is generated.

### What it stores

- `workflowComments`: one row per comment. `workflow` is the workflow's name. `version` is `{ kind: "current" }` or
  `{ kind: "proposal", ref }`, where `ref` is a proposal's ref. `element` is a key in the workflow's graph:
  `step:<id>`, `decision:<id>`, `event:<id>`, `line:<id>` or `end:<state>`, at most 200 characters. `conversation`
  is the id of the conversation's first comment, and null on that first comment itself. `author` is
  `{ kind: "person", account }` or `{ kind: "agent", agent, workflow, run }`. The row also holds `text` (1 to 8000
  characters, not blank), `createdAt` and `editedAt`. On an agent's reply, `key` is unique within its conversation.
  Comments on an element that a later version drops stay readable.
- `workflowCommentReactions`: one row per comment, emoji and reactor. `by` is `{ kind: "person", account }` or
  `{ kind: "agent", agent }`. The emoji is at most 16 characters.

Each row has one writer, the person or agent it names. A person's comments and reactions are written only by that
person's own calls to `add`, `react` and `edit`. An agent's replies and reactions are written only by runs of the
answering workflow, through the worker functions. A person can't edit an agent's reply, and a run can't edit a
person's comment.

### Member functions

A member calls these with a synced organization session. Every other caller is
refused with `CommentAccessRefused`: no token, a worker's token, another organization's member, or a CI job.

- query `list({ workflow, version })` answers with each element's conversations on that version, elements in the order
  their first comment was added: `[{ element, conversations: [{ conversation, comments }] }]`. Each conversation's
  comments run first comment first, then replies oldest first. Each comment is
  `{ id, author, text, createdAt, editedAt?, reactions: [{ emoji, by }] }`.
- mutation `add({ workflow, version, element, conversation?, text })` answers `{ comment }`. A reply's
  `conversation` must be a conversation's first comment, on the same workflow, version and element.
- mutation `react({ comment, emoji, on })` puts the person's own reaction on or takes it off. Putting one on twice, or
  taking off one that isn't there, changes nothing.
- mutation `edit({ comment, text })` replaces the text of the person's own comment and sets `editedAt`.

### The task a comment makes

When `maybeAnsweredBy` names a workflow, `add` makes a task in that workflow in the same transaction as the comment, so a comment is
never stored without reaching it. `react` does the same when it newly puts on a 👍 (with or without a skin tone). The
task starts at the workflow's `task` event, through `workflowFunctions`' `createTask`, with these fields:

```ts
{ source: "workflow-diagram", comment: "<the comment's id>", event: "comment" } // from add
{ source: "workflow-diagram", comment: "<the reacted comment's id>", event: "reaction" } // from a newly put 👍
```

A 👍 put on again, a 👍 taken off, any other emoji, and anything an agent posts or reacts make no task. Agent posts
are not new work. When it is `Option.none()`, comments and reactions are still stored, no task is made, and no run
may use the worker functions.

### Worker functions

A workflow's steps call these through `@jive-sh/workflow-platform`'s `WorkflowComments` service, with a worker's
`work` token, as one run. Each takes `run`, and it is refused unless all of these hold:

- this device took the run, which is the same check `workerFunctions` makes (`RunNotYours` otherwise);
- the run is of the workflow `maybeAnsweredBy` names (`WorkerRefused` otherwise);
- the run's step lists `WorkflowComments` in `access.services` in the graph the workflow registered (`WorkerRefused`
  otherwise).

The functions:

- query `commentGet({ run, comment })` answers `{ place, conversation, comment, comments }`. `place` is
  `{ workflow, version, element, link, graph }`. `link` is `linkOf`'s address for the comment. `graph` is the graph of
  that version: the registered graph for the current version, or the `graph` of the `workflowProposals` row with that
  workflow and `ref` for a proposal. It is null when neither exists, for example when the workflow is no longer
  installed or the organization keeps no proposals. `comments` is the whole conversation, first comment first, in
  `list`'s comment shape.
- mutation `commentReact({ run, comment, agent, emoji, on })` puts the agent's reaction on or takes it off. Doing either
  twice changes nothing.
- mutation `commentReply({ run, conversation, agent, text, key })` answers `{ comment, created }`. The author is
  `{ kind: "agent", agent, workflow: <the run's workflow>, run }`. The same `key` in the same conversation answers the
  reply already posted, with `created: false`, and writes nothing.
- mutation `commentEdit({ run, comment, text })` replaces the text of a comment posted by an agent of the run's own
  workflow, and sets `editedAt`. Any other comment is refused.

The limits live in `@jive-sh/workflow-platform`, counted in Unicode code points: text up to 8000, emoji up to 16, an
agent's name up to 64 (`^[a-z][a-z0-9-]*$`), and a reply's key up to 200. Input outside them is refused with
`CommentRefused`.

`test/workflow-comments.test.ts` runs all of this through the platform's real component under `convex-test`, with
workers taking real runs through `workerFunctions`' `take`.

## The CI gate

A GitHub Actions job calls the organization's server with its own ID token for the audience
`jive-organization:<organization>`. The HTTP entry point checks the original token against GitHub's published JWKS and verifies issuer, audience and expiry. Then `pipelineJobOf`
lets in only a job that is all of these, the checks Jive's server makes before it hands a deploy job a credential:

- of a repository whose owner is the organization's GitHub owner (`repository_owner_id`, by its immutable id), which the
  deploy sets on the server (`ORGANIZATION_GITHUB_OWNER_ID`) from its own job; unset, no job is let in;
- running `.github/workflows/pipeline.yml`, whose steps come from Jive's shared pipeline at jive-sh/jive's `main`
  (`job_workflow_ref` is `jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main`);
- on `refs/heads/main`, after a push or a manual run (never a pull request's run or `pull_request_target`);
- on a GitHub-hosted runner, in a GitHub Actions environment (a deploy job);
- with a token issued at most an hour ago, what a pipeline session on Jive's server lasts.

A job it lets in acts as `repository:<GitHub repository id>`, and the connector refuses whatever that holder hasn't been
granted. A synced session acts as `account:<account>` with the permissions its teams grant.

## CI HTTP routes

The HTTP Actions origin for a recorded `https://<deployment>.convex.cloud` is
`https://<deployment>.convex.site`. A recorded `.convex.site` origin works directly. A self-hosted deploy probe
takes an explicit origin from `JIVE_ORGANIZATION_HTTP_URL`.

Send JSON POSTs with the original GitHub bearer. Success and operation refusals return HTTP 200. Authentication
failures return 401, signed jobs that fail the gate return 403, and malformed requests return 400. Refusals use
`{ status: "refused", reason }`.

This applies to `/ci/caller` (`{}` → `{ status: "allowed", kind: "job", holder }`),
`/ci/connectors/call`, `/ci/connectors/issue`, and `/ci/connectors/on`.
Static sites use the generic `/ci/connectors/discover`, `/ci/connectors/issue`, and `/ci/connectors/call` routes
(with `jive-connector-github >= 0.9.0` and `jive-abstract-app-github-pages >= 0.5.0`) under the caller's normal
verified grants, with no organization-specific Pages upload or publish routes.
The `/ci/compute/*` routes are gone (0.98.0): run workers and filesystems through `/ci/connectors/on` (Compute, below).

## Compute

A workflow declares the image, command, CPU, memory, network, timeout and filesystem mounts for each compute step.
The organization chooses the provider account, worker pool and shared filesystems.
The workflow platform starts and removes workers through those bindings.

Use `@jive-sh/workflow-platform@^5.6.0` with a connector that implements the bound worker actions below.
The DigitalOcean 0.2.0 filesystem API alone cannot launch these workers. Keep the existing `computeDigitalOcean` mount.

### Bind compute resources

Declare the permissions in the workflow. List both local names in the compute step's `access.resources`.
In `machine.filesystems`, refer to `data` by name and supply the path and optional `readOnly` flag.

```ts
const resources = {
  machines: { provider: "compute", type: "worker", permissions: ["run"] },
  data: { provider: "compute", type: "filesystem", permissions: ["mount"] },
}
```

In `package.json`, give each resource a name under `jive.organization.namedResources`. For example, the following
organization binds the `build` workflow's `machines` and `data` resources to a pool and a shared filesystem.

```json
{
  "jive": {
    "organization": {
      "name": "acme",
      "namedResources": [
        { "name": "builders", "provider": "compute", "resourceType": "worker", "id": "pool", "connector": "digitalocean.connectionId" },
        { "name": "inputs", "provider": "compute", "resourceType": "filesystem", "id": "pool/data", "connector": "digitalocean.connectionId" }
      ],
      "resources": [
        { "workflow": "build", "resource": "machines", "name": "builders" },
        { "workflow": "build", "resource": "data", "name": "inputs" }
      ]
    }
  }
}
```

A named resource is written as every other is (Generic organization resource wiring, below), and a workflow binds one
by its `name` (0.98.0). Its `connector` is `<system>.<connection id>`: `digitalocean` for jive-connector-digitalocean,
and the id of the connection in the connector component (what follows the `:` in `computeDigitalOcean:<id>`). The deploy
binds it on `<mount>:<connection id>` of the one connector `src/index.ts` installs for that system, and refuses a system
no installed connector connects to, or several do, listing the installed ones. A resource a workflow binds names its
`connector`. A worker binding names a pool. A filesystem binding names one share as `pool/name`. Both must use the same
connection for the step to run. Bindings that specify `workflow`, `resource`, `connection` and `instance` directly still
work. The deploy sends the named resource's provider, type, connection and id to `workflows:bindResources`, which writes
them to the existing `resourceBindings` table. Names stay in the manifest. They confer no CLI access or additional grants.

0.98.0 removed the compute-only forms, `{ provider, name, type, connection, instance }` in `namedResources` and
`{ workflow, resource, provider, name, type }` in `resources`. A manifest still using one is refused by `build-plan`,
`build` and `deploy`, each naming the first such entry written in the form above. For the same entries, the deploy
sends `workflows:bindResources` exactly what it sent before. With them went `create` (below), which no organization
used: a resource the deploy creates is the generic `setup`'s to make.

With `jive-connector-digitalocean@0.3.1`, set `immutableId` on the filesystem binding in `jive.organization.resources` to the share's id in its
system's form (a DigitalOcean share UUID). The manifest checks only that it is plain text; the connector checks the share.
The workflow must declare `mount` on that filesystem. The connector refuses the mount if the same name resolves to a different share.
If several declarations of one workflow grant `mount` on the same connection and filesystem, use the same pin on each.

0.98.0 removed the compute-only declaration's `create`, with which a deploy called `workflows:provisionResource` to make
a missing share. A deploy makes a share a named resource declares with `setup`, through its connector's generic `setup`,
and pins the bindings of it to the share it made ([A shared volume made on deploy](#a-shared-volume-made-on-deploy)).

### Connect the platform to the app

Keep the module path `computeLauncher.ts` and export the platform's internal functions, and `renew` and
`waiting` beside them. Those two are public: a machine of a workflow that keeps its machines warm (`keepWarm`,
`@jive-sh/workflow-platform` 6.2.0) calls them with its own session to renew that session and to watch for
its next task, and they answer only about that machine's launch. Deployment refuses to bind compute until the
module exports all nine. An organization without its own `computeLauncher.ts` gets one generated with all of
them. Remove the old `computeLauncher:launch` entry from the app's cron file. Keep unrelated timers. The
platform owns the recurring wake and its interval. The app supplies no schedule.

```ts
import { componentsGeneric } from "convex/server"
import { computeLauncherFunctions } from "jive-abstract-organization/app/index.js"
import { connectors, organization } from "./installed"
import { workflows } from "./installedWorkflows"

export const { prepare, wake, launch, worker, claim, settle, launched, renew, waiting } = computeLauncherFunctions({
  organization, module: "computeLauncher", mount: "computeDigitalOcean", workerModule: "workers",
  maybeWorkerScopedPool: Option.none(), workflows, components: componentsGeneric(), connectors: { organization, installed: connectors },
})
```

The workflow step's `machine.most` caps concurrent workers within the workflow's budgets. The app supplies
the organization's live bindings and launch session. Before reserving a worker and again immediately before
requesting a machine, the platform reads the current activation, graph, bindings and spending limit. For
agent steps it uses the same model priority, active claims and connector capacity as a task take. Admission
does not reserve the model. Only taking a task writes its model claim.

The organization resolves the named resource against the installed step and its current binding. For a declared
`run` permission, `workerCapability` supplies the organization, the workflow holder and three internal Convex
action references. The platform calls `workers.createBound({ connection, caller, id, spec })` with the exact
bound pool as both `id` and `spec.pool`. It records the original connection, caller, pool and handles for
`workers.getBound({ connection, caller, id, worker })` and `workers.removeBound({ connection, caller, id, worker })`.
The connector checks the current exact pool grant and the original holder, organization, connection and
worker on every read or removal. No launch grants access to a new worker ID.

Each filesystem needs `mount` on the same connection. A mount is writable unless `readOnly` is true.
The worker token names one workflow and expires at the machine deadline. In the task take transaction,
the app compares the recorded assignment with the registered graph, installed step and current bindings.
A new image, another step, a changed grant or a rebound share blocks the take. The device can still
heartbeat and finish a run it owns.

Binding changes replace the workflow's declared grants on each affected connection in the same transaction.
Registration also revokes grants for dropped declarations. Changing a share revokes its old grant even when
the pool stays bound. Moving or removing the last pool binding immediately revokes workflow access to
its workers. The platform cannot redirect a receipt or grant itself access. The connector handles cleanup
on a worker report or at its deadline using the verified original connection. The platform marks the receipt
`cleanupUnconfirmed` and keeps the reservation until the token expires. An ended reservation alone does not
confirm provider removal. A legacy row without a receipt must drain under the old installation before cutover.

Keep `resourceTables` and `computeLauncherTables` in the app schema and `machineLaunchUses` in `workflowFunctions`' `otherUses`.
Before upgrading, suspend the old cron, manual checks, sign-in changes and grant changes. Let existing
workers and in-flight launcher actions finish. Then verify zero queued and running compute tasks in the component counts, zero `starting` and `running` rows
in `computeLaunches` and zero tracked workers awaiting removal at the provider. Keep the trigger suspended
through the checks and deployment so an old action cannot race the new launcher. Leave ended rows in place.
Keep the original mount, table and report route. Complete the connector's metadata
migration and wait for the launch indexes before activation. Leave the old cron disabled. Older launch rows have no step or
scheduled job. Their original workflow, deadline and terminal state still govern access and their history remains readable.

Deployment calls the internal `computeLauncher:prepare` mutation before binding. On
`computeDigitalOcean`, it reads connections accessible to the organization and calls
`connection.migrateFilesystems` with each stored owner, including `account:<owner>` for shared sign-ins.
The connector converts legacy grants and explicit resource selections in place. The app updates the corresponding
binding types in the same transaction. A mix of old and new grants aborts preparation. The mutation returns
aggregate counts of changed `grants` and `resources`. A replay returns zero for each. Compare the selected types
and grants with the pre-upgrade inventory and confirm no legacy selections or grants remain. This migration
never creates a share, copies credentials or changes worker records.

The platform can refresh workers with bound receipts during preparation. A live legacy row without a receipt
blocks new starts for its workflow. Only the original installation can finish its cleanup. Never invent a receipt
or mark a worker removed to clear the fence. New starts remain disabled until deployment calls
`prepare` with `activate: true` after binding and registration. When any step after that hold fails, the deploy still
calls `prepare` with `activate: true` and then fails with the original error (0.96.0). Each workflow's bindings and
grants are written in one transaction ([below](#binding-a-workflows-resources-together-0960)), so whichever call failed,
and whether or not it committed, every workflow is wholly on its old bindings or wholly on its new ones. A workflow whose
registered graph differs from the code the deploy pushed gets no machine, and one whose graph is unchanged may run on
either set of bindings, as an owner's rebind lets it at any time. When the hold itself fails, nothing is activated. That mutation also initializes the platform
scheduler. Repeated activation keeps one scheduled wake. The platform keeps checking live workers for
completion and removal even when queues are empty. Drain old workers before switching versions.
For a scoped connector, pass its trusted pool name
to `computeLauncherFunctions` and `workerFunctions` as `maybeWorkerScopedPool`, an `Option`. Keep the same value in the
connector's `WORKER_SCOPED_POOL` setting. For the isolated test pool, set
`env: { ...existingEnv, WORKER_SCOPED_POOL: "jive-compute-test" }` on the `computeDigitalOcean` component and
pass `maybeWorkerScopedPool: Option.some("jive-compute-test")` to both. Use only that pool and filesystem IDs beginning
with `jive-compute-test/`. Confirm exactly one organization-visible connection to the selected team and
match its ID to the manifest. Workers outside that pool must finish under their original configuration.
Scoped cleanup excludes untagged orphans without a matching worker record.

Use `worker({ worker })` with the original launch receipt
to read a worker's status. People and CI jobs run, read and remove workers and filesystems through the generic
`connectors:on` (`POST /ci/connectors/on` for a job), under each caller's grants, as with every other provider:

| Before 0.98.0 | Since 0.98.0 (`connectors:on`) |
| --- | --- |
| `compute:run { spec }`, `POST /ci/compute/run` | `{ provider: "compute", resource: "worker", action: "create", args: { spec } }` |
| `compute:get { id }`, `POST /ci/compute/get` | `{ provider: "compute", resource: "worker", action: "get", args: { id } }` |
| `compute:remove { id }`, `POST /ci/compute/remove` | `{ provider: "compute", resource: "worker", action: "remove", args: { id } }` |
| `compute:createFilesystem` / `createVolume { spec }`, `POST /ci/compute/create-filesystem` / `create-volume` | `{ provider: "compute", resource: "filesystem", action: "create", args: { spec } }` |
| `compute:removeFilesystem` / `removeVolume { id }`, `POST /ci/compute/remove-filesystem` / `remove-volume` | `{ provider: "compute", resource: "filesystem", action: "remove", args: { id } }` |

Name the connection with `connector` (`<connector>.<id>` or `<mount>:<connection>`). A call that names none runs on the
connection the caller's repository or workflow is bound to, else on the organization's default for `compute`, else on
the first connected one, where the old commands refused once the organization had several: callers of the old commands
should name it. `connectors:on` also asks a person for 2FA where a rule requires it, and authorizes callers in
organization code against the compiled organization policy (zero connector `grants` tables or `compute:allow`).
Each worker reports once with its own secret through `/connectors/compute/digitalocean/worker-report`.

## Resource calls (0.14.0)

A step that lists `Resources` and a declared resource (`@jive-sh/workflow-platform` 1.12.0) calls one resource
function of the connector the resource is bound to, as its run:

1. The worker calls `resourceCall({ run, resource, module, function, args })` (`workerFunctions`) with its token.
   `runAllowed` checks that the run is this device's and answers its workflow and step.
2. `callResource` (`workflowFunctions`) reads, through `resourceOfRun`, whether the step's access lists the resource and
   which connection and instance the organization bound it to. A step that doesn't list it, a resource left unbound and
   the machines the step runs on are each refused with why.
3. The function must be one a caller may call: never a connection's or sign-in's own function, never `setup` (which runs
   only through `connectors:runDeploySetup`), and arguments that name neither the connection nor the caller
   (`resourceFunctionOf`, the same rule `call` and `on` hold a CI job or a person to).
4. The organization checks the run is still active for that workflow and step. It matches the module, operation
   and required permission to the declared resource's provider definition and supplies the bound instance.
   A conflicting ID, a sibling resource's operation and an unrestricted list are refused.
5. The connector checks the grant for `workflow:<name>` on the bound connection and opens its credential internally.

For the operations below, omit the model, bucket or library ID. The server supplies `id` from the binding.
A child key or path stays in the request. For example, a step listing `inputs` can request
`{ resource: "inputs", module: "buckets", function: "getObject", args: { key: "source/main.c" } }`.

| Provider and type | Module and function | Step arguments | Permission |
| --- | --- | --- | --- |
| `classifier.classifier` | `classifiers:classify` | `state`, `questions` | `classify` |
| `object-store.bucket` | `buckets:getObject` | `key` | `read` |
| `object-store.bucket` | `buckets:listObjects` | `prefix`, optional `cursor` | `read` |
| `object-store.bucket` | `buckets:putObject` | `key`, `bytesBase64`, `ifVersion` | `write` |
| `object-store.bucket` | `buckets:removeObject` | `key`, `ifVersion` | `write` |
| `skill-files.library` | `libraries:listSkills` | none | `read` |
| `skill-files.library` | `libraries:listFiles` | optional `cursor` | `read` |
| `skill-files.library` | `libraries:readFile` | `path` | `read` |
| `skill-files.library` | `libraries:writeFile` | `path`, `text`, `ifHash` | `write` |
| `git-host.repository` | `repositories:get` | none | `read` |
| `git-host.repository` | `repositories:defaultBranchHead` | optional `pin` | `read` |
| `git-host.repository` | `repositories:archiveLink` | `ref`, optional `pin` | `read` |
| `git-host.repository` | `repositories:commitSource` | `repositoryImmutableId`, `ownerImmutableId`, `branch`, `expectedHead`, `title`, `files`, optional `deletions` | `write-source` |

`defaultBranchHead` and `commitSource`'s `deletions` are checked against `jive-resource-provider-git-host` 0.5.0 (0.79.0).
An organization on 0.76.0 or earlier refuses them as reaching outside the binding. `commitSource` also needs the
repository's binding pinned to its immutable id ([below](#a-binding-pinned-to-its-resources-immutable-id-0790)).

The answer is the connector's own, passed on unchanged. `getObject`'s `ready` answer is
`{ status: "ready", url, expiresAt, headers, version }` (0.70.0): the step sends a GET to `url` with `headers`, a map of
header name to value, each exactly as answered. The map is empty when the download needs none.

The server reads the module, argument names and permissions from the provider package. It resolves the
action on the installed component for the bound connection. An operation without a trusted provider
definition is refused. Model generation separately requires the run's admitted model.

Every refusal before the connector answers `{ status: "refused", reason }`, the same shape a connector refuses with.
The app exports `resourceCall` from its `workers` module and `resourceOfRun` and `callResource` from its `workflows`
module, and passes the second in `WorkerAccessInput.workflows` as `maybeCallResource`. With none, `resourceCall` refuses every call.

### A binding pinned to its resource's immutable id (0.79.0)

A provider may pin some permissions of a resource type to the resource's immutable id (`pinnedPermissions`, in
`jive-abstract-resource-provider` 0.11.0). git-host pins a repository's `write-source`, and compute pins a filesystem's
`mount`. When a binding carries the id, `@jive-sh/workflow-platform` 5.9.0 pins the workflow's grants of exactly those
permissions to it. The grants of the other permissions stay on the name. So a workflow that declares a repository with
`read` and `write-source` reads it by name, and commits only to the repository that had that id when it was bound, never
to another later given the name. GitHub refuses every `commitSource` under a `write-source` grant that isn't pinned.

The manifest binds such a repository like any other resource, by connection and instance, and needs no id:

```json
{
  "jive": {
    "organization": {
      "resources": [
        { "workflow": "skillRefinement", "resource": "skills", "connection": "github:<connection id>", "instance": "acme/skills" }
      ]
    }
  }
}
```

Before it binds anything, the deploy runs the internal `workflows:bindingImmutableIds` action with the manifest's bindings.
For every binding whose resource type has an immutable id (`requiresImmutableId`, e.g. `git-host.repository`) or whose
provider pins a declared permission, the action resolves the immutable id directly from the connector (`resolve` with
`get` fallback, zero connector grants or `caller`). The deploy then binds with that id.

- An `immutableId` the binding states must be the one the connector answers. On a direct or named binding it may be any
  text without spaces at its ends or control characters (0.97.0; before, a named compute binding took only a DigitalOcean
  share UUID). Its form is the system's: the connector refuses a resource whose id differs from the pin.
- Where the connector can't answer, the deploy fails before it binds or registers anything. That covers a connection that
  isn't the organization's or doesn't reach the repository, a repository that is missing, and an answer with no id. The
  error names each binding as `<workflow>.<resource>` with the cause:
  `The deploy binds and registers nothing, since it can't read the immutable id each of these bindings is pinned to: skillRefinement.skills: github has no repository acme/skills`.
- A compute filesystem's resource has no immutable id, so its binding is bound as the manifest gives it, the share UUID
  included ([Bind compute resources](#bind-compute-resources)).
- Export `bindingImmutableIds` from `workflowFunctions` in `workflows.ts`, as the template does. An organization that doesn't
  export it is deployed as before 0.79.0, with its bindings bound as the manifest gives them, so its repository's commits are
  refused.

### Binding a workflow's resources together (0.96.0)

The deploy binds all of one workflow's bindings in one `workflows:bindResources` call, one call per workflow, in the order
the manifest first names each workflow (`@jive-sh/workflow-platform` 6.12.0). The server checks every binding as before,
works out each connection's grants once from the workflow's finished bindings, and writes every row and grant or none.
So a binding stored before, which the deploy replaces, no longer refuses it: two resources of one repository both stored
without an id take the id the deploy read, and a resource whose workflow release no longer declares a pinned permission
loses its id, whatever order the manifest names them in. Refused bindings still fail the deploy, naming the refusal, and
compute starts are switched back on ([Bind compute resources](#bind-compute-resources)).

- Export `bindResources` from `workflowFunctions` in `workflows.ts`, as the template and the generated `workflows.ts` do,
  with `@jive-sh/workflow-platform` 6.12.0 or later installed. The deploy reads the deployed function spec after the push:
  when the workflows module is listed without an internal `bindResources`, it fails before it holds compute starts or binds
  anything, with `Export workflows:bindResources as an internal Mutation before binding resources: install @jive-sh/workflow-platform 6.12.0 or later. This deploy bound nothing.`
- `bindResource`, one binding at a time, stays in the platform for deployers older than 0.96.0. Keep exporting it where
  the organization's own code calls it.
- An owner's `bind` from the app no longer writes a resource whose provider pins a permission the workflow declares (a
  repository's `write-source`, a filesystem's `mount`) without its id: binding it again to what it is bound to keeps the
  stored id, and anything else is refused with `ResourcePinRequired`, naming the deploy as the way to bind it.

## Worker access

Workers send `sessionToken` to `workerFunctions` or use `x-jive-session-token` or a Bearer header with
`workerHttp`. Local workers need a synced session and the team's `workflows:work` or
`workflows:intake` permission. A session without a device ID uses `account:<accountId>` as its device.
Configure a workflow list for each purpose. Intake permits feedback.
Work permits task operations and resource calls restricted to the run's declared resources.
Taking a run records its device in the same transaction,
and completion, failure, heartbeats, task reads and file reads require that binding. `fail` passes on a run's
optional `outside` (`@jive-sh/workflow-platform` 2.5.0, an outside service failed it), so its task keeps its queue
place, waits for the service's `retryAt` and counts no try. Files travel through
authenticated HTTP routes, never public storage URLs. Feedback deduplicates by device and item id, refuses changed text
and rate-limits each device; organizations that also wire `maybeRetraction` (in `FeedbackSettings`), `maybeWithdrawTask`
(in `WorkflowReferences`), and `POST /worker/feedback/retract` (`workerHttp(...).retractFeedback`) let the delivering
device retract a feedback item it added, while organizations setting either to `Option.none()` refuse retraction with
HTTP 404.
The worker functions of the workflow comments (above) let a worker in by the same token and run checks (`workerChecks`),
and only for runs of the workflow that answers comments.

An organization spreads `WORKER_ACCESS_DEFAULTS` first: with it alone, no feedback item is taken (`maybeFeedback`) and a
worker's machine offers no models of its own (`workerModelResources`). Two settings have no default, since a worker may
do more without them, so every organization says which it means:

```ts
const access: WorkerAccessInput = {
  ...WORKER_ACCESS_DEFAULTS, organization, module: "workers", workflows,
  maybeAuthorizeSession: Option.some(authorizeWorkerSession(teamAuth(organizationDefinition.policy))),
  maybeWorkerWorkflows: Option.some({ work: ["reviewing"], intake: [] }),
  // The one pool compute workers may belong to, or `Option.none()` for any.
  maybeWorkerScopedPool: Option.some("jive-compute-test"),
  // The workflows a worker must report the registered package version for, or `[]` for none.
  requirePackageVersionFor: ["reviewing"],
}
```

To keep older workers from taking incompatible steps during an upgrade, pass the workflow names to
`workerFunctions` in `requirePackageVersionFor`. For example, with `requirePackageVersionFor: ["reviewing"]`,
a worker running version `1.0.0` of the package that defines `reviewing` sends
`packageVersions: { reviewing: "1.0.0" }` to `workers:take`. Deploy the updated organization before workers send
this optional field.

After checking access to every requested workflow, `take` compares each listed workflow's reported version with
its registered `package.version` in the same transaction that claims the task. If either version is missing or
the strings differ, `take` skips that workflow's steps. Other eligible steps in the request can still run.
If none remain, `take` returns `null`. Workflows outside the list keep accepting workers that omit the field.

The launcher derives a separate work session from the sync secret, organization, worker, workflow and
launch deadline. The server checks the credential against the live launch and its organization receipt.
An expired or ended launch loses access. Compute sessions cannot submit feedback.

## Making an organization

`jive create organization --name <package name> --organization <Jive organization> --hosting managed --repository <owner>/<name>` makes `packages/<package name>`
from the template, a working sample organization at `src/template/` (`example-organization`). Its replacements are
`"example-organization": "name"`, the package's name, and `"example-jive-organization": "organization"`, the Jive
organization it deploys. jive 0.28.0 and later also asks for `--repository <owner>/<name>`, the GitHub repository the
package goes in, which can have any name its owner picks. The CLI prints the `jive load <owner> <name>` that adds
the package once that repository exists. Nothing in the package records that name: its deploy reads the repository
from its own GitHub Actions job (`GITHUB_REPOSITORY` and `GITHUB_REPOSITORY_ID`). The sample installs no workflow and one connector, `jive-connector-github`, mounted as
`github`. An owner connects GitHub from the Jive app's connectors page: the organization's server runs the connector's
device sign-in, and the owner picks which resource types to enable. A connection that enables repositories lets Add
connector and Add workflow commit to the organization's own repository. `REQUIRE_ACCOUNT_ACTIVATION` keeps the
organization on its first GitHub account until the app activates more, so one account writes those commits. Its test
runs against a local Convex deployment in the package made from it, never in this repository.

Organizations made from a template before this one mount the retired `jive-connector-git-host-github` as
`gitHostGithub`. To move their connections to `jive-connector-github`, an organization lists it with `movesFrom` naming
that mount (`InstalledConnector` in `app/connectors/inventory.ts`) and exports the functions the deploy looks for:
`connectionMovePlan`, `recordConnectionMove`, `importMovedConnection` and `allowMovedConnection` from `connectors.ts`,
and `moveBindings` from `workflows.ts`. Its next deploy then moves them, as jive-sh-organization's does.

The create code offers `managed` and `self-hosted` for `hosting`. After rendering, it asks jive to call
`organizations:create` as the signed-in person through `jive-daemon`. Managed creation asks Jive for the organization's
Convex server. Self-hosted creation reads `CONVEX_SELF_HOSTED_URL` and `CONVEX_SELF_HOSTED_ADMIN_KEY` from the CLI's
environment. The server decides who may create an organization. The creating owner can resume a reserved managed
allocation under its original name. The hook requires jive 0.21.0 or later.

With a managed organization, jive 0.29.0 also uses `--repository` to select the infrastructure repository after
creation. The requirement is a repository from the git host provider. The CLI looks for one matching repository
through a connector that provides that resource type and a connection that has it enabled. Jive verifies and records
the choice. If Convex confirms the connector query is missing, the CLI prints the organization’s app page.
If the connector is unavailable, retry or choose Set up later and return when it is available. Use that page to connect an account
or choose among matches under **Infrastructure repository**. A refusal or an inconclusive selection reply exits
with status 1. The organization and the rendered package already exist, so the owner can continue on that page.

`JiveAccount` passes no session or admin key to the hook. Abstract hooks run as code in the CLI process, however,
and can read its environment. Only run an abstract whose publisher you trust.

`bun run jive:cicd:build` builds the template into `dist/base/template`, which `jive create` reads.

## Deploying an organization

An organization package names its Jive organization in `jive.organization.name`, which its app reads too
(`organization.ts` imports `package.json`). Where its Convex server is, managed or self-hosted, is recorded on
`@jive-sh/server` when the organization was created, never in the manifest, and the package needs no secret for it.

- `jive-organization cicd build-plan` validates `package.json` and prints the plan-driven `BuildPlan` JSON on stdout
  (`{ tasks: [{ id: "base", runsOn, requiredSecrets: [] }], ordering: "parallel" }`).
  The shared pipeline assembles the build outputs. Build, audit, and assembly require no secrets.
- `jive-organization cicd deploy-plan`:
  - **Unified mode (`JIVE_DEPLOY_ENVIRONMENT` unset):** reads `JIVE_PIPELINE_CONTEXT`; on non-deploying runs (pull
    requests and non-`main` branches unless legacy `jive.cicd` enables them), prints `{ "tasks": [], "ordering": ... }`
    without contacting `@jive-sh/server` or GitHub OIDC. On deploying runs (`main` on `COMMIT` or `DIRECT_WORKFLOW_RUN`),
    reads the server address from `@jive-sh/server` (`organizationBuildPlan:authenticatedUrl`) with the job's GitHub Actions
    ID token for `https://api.jive.sh` and prints a `UnifiedDeployPlan` whose deploy task requests only the secrets listed in
    `jive.organization.connect` (plus legacy `jive.cicd.requiredSecrets` when present).
  - **Legacy mode (`JIVE_DEPLOY_ENVIRONMENT` set):** preserves per-environment `{"deploy":true,"url":"<server address>"}`
    for unmigrated repositories.
- `jive-organization cicd deploy` signs the job in (`jive login --cicd`), asks Jive for the server and its key (`jive
  provision convex-deployment <organization>`), and refuses a server other than the recorded one. Then, with the
  package's own Convex CLI:
  1. it gives a server with no `CONNECTION_KEY` its own, made here and piped in on stdin, never printed, and never
     replaces one a server has, which seals every connection it holds;
  2. it sets `ORGANIZATION_GITHUB_OWNER_ID` from the job's own repository's owner (`GITHUB_REPOSITORY_OWNER_ID`);
  3. it pushes the app;
  4. it sets each variable `connectors:serverEnvironment` names (`WORKER_REPORT_URL`);
  5. it connects each connector `jive.organization.connect` lists (`[{ mount, variable, reach }]`) from the job's own
     variable (`NPM_TOKEN`, requested automatically by unified `deploy-plan` or via legacy `jive.cicd.requiredSecrets`),
     over HTTP with the server's key, never on a command line;
  6. it runs `keys:initialize` if the deployed app exports it as an internal Action, idempotently initializing the
     organization's sealed P-256 passkey root key and Ed25519 SSH key, and then runs
     `connectors:configurePasskeySigners` if exported, which gives each connector that declares a passkey site its
     signer; if `connectors:pendingGitHostHandoffTarget` and `connectors:importPendingHandoff` are exported and the
     organization's `git-host` connector has no connection yet, it claims any pending handoff from `@jive-sh/server`
     (`organizationHandoff:claimPendingConnection`) using the deploy's pipeline OIDC session token and imports it into
     the installed `git-host` connector (failing soft when `@jive-sh/server` does not expose the claim endpoint or has
     no pending handoff);
  7. if `jive.organization.namedResources` declares any generic resources with a `setup` block, it runs
     `connectors:runDeploySetup` (internal Action) with those resources in topological dependency order (fast no-op with
     zero extra Convex calls when none are declared). Each resource's `setup` is dispatched generically from the bound
     connector's live `connection.schema`: `ready` proceeds, `inProgress` / `personNeeded` / `passkeyApproval` logs a
     warning on stderr with its reason/URL and proceeds, and `refused` (or a missing internal `connectors:runDeploySetup`
     export) fails the deploy closed with per-resource diagnostics. A workflow's binding of such a resource by name is
     bound with the immutable id its `ready` answer names, and the deploy binds and registers nothing while that resource's
     setup hasn't answered `ready` ([A shared volume made on deploy](#a-shared-volume-made-on-deploy));
  8. if the app exports the internal action `connectors:reconcileDeclaredResources`, the deploy runs it for the
     repositories declared in `src/index.ts`. It ignores wildcards and skips mounts without a connected account.
     When a repository's `requireSignedCommits` is false or absent, the action checks the account used for updates.
     If the connector reports an incomplete `OrganizationSshKey` step for that account, the deploy logs a warning
     and skips the update. Finish SSH key setup and redeploy. Otherwise, the action requests `requireSignedCommits: true`.
     If the host refuses or the connector lacks support, the deploy logs a warning and continues. The next deploy
     checks the repository again. If the organization [declares dashboards or monitors](#dashboards-and-monitors-on-deploy),
     the deploy next runs `connectors:reconcileObservability` and requires confirmation before continuing.
  9. it reads, through `workflows:bindingImmutableIds` if exported, the immutable id of each binding whose provider pins a
     permission the workflow declares, and fails naming each binding it can't read
     ([below](#a-binding-pinned-to-its-resources-immutable-id-0790)); then it prepares compute if installed,
     binds each workflow's direct and named bindings in one `workflows:bindResources`
     call ([below](#binding-a-workflows-resources-together-0960)), moves any replaced connections, registers the
     workflows, activates compute (activating it as well when any of those steps fails), and marks the organization deployed on `@jive-sh/server` (`organizationHandoff:markDeployed`,
     failing soft when unavailable or refused);
  10. it calls the server through the CI gate with its own ID token for `jive-organization:<organization>`, and fails
      unless the gate lets it in.
- `build` validates `package.json` and writes Draft-07 `package.schema.json` via `buildPackageManifest`, then compiles
  `src/index.ts` into `dist/convex/` when present (logging a no-op for legacy `src/convex/` organizations). `build` and
  `audit` accept `JIVE_BUILD_TARGET=base` or unset and fail on platform or unknown build targets; `upload-artifacts` has
  nothing to emit because deploy pushes Convex source directly.
- `dev` (`jive-organization dev` / `bun run dev`) runs `jive-abstract-library`'s `runDevServer` to watch `package.json`
  and keep `package.schema.json` current while editing.
- Transitional `get-config` prints the validated `jive` block for unmigrated repositories that still carry `jive.cicd`,
  and fails with a migration message when `jive.cicd` is omitted.
- `audit` (`jive-organization cicd audit [--all]`) checks the organization's manifest, `package.schema.json`, source
  code, generated Convex backend, and `organizationDefinition` ([below](#what-the-audit-needs)). It deploys nothing and
  does not re-run `buildOrganization`.

### What the audit needs

`jive-organization cicd audit` is built on `jive-abstract-library`'s `defineAuditCommand`: it validates `package.json`
against `PackageJsonSchema` (requiring exact `"$schema": "./package.schema.json"`) and verifies `package.schema.json`
exists and matches the rendered Draft-07 schema, delegates
[jive-abstract-library's audit](https://github.com/jive-sh/jive-abstract-library#the-shared-lint-and-format-settings)
(the type check, the test files a change can affect, `renovate.json`, the lint that bans `null` and `undefined`,
type-aware lint, and the format check, forwarding `--all` as `JIVE_AUDIT_FULL=1`), and runs four scoped domain checks
via `AuditContext`:

- `generatedConvexTypecheckPhase` (`audit:generated-convex-typecheck`): for declarative organizations (`src/index.ts`),
  type-checks `dist/convex/tsconfig.json` without re-running `buildOrganization` (failing cleanly if `dist/` has not
  been built via `bun run jive:cicd:build`). Skipped on scoped audits when neither `package.json` nor non-test `src/`
  files are affected.
- `convexScansLintExtension` (`audit:lint-scans`): runs the shared Convex query-scan rules
  (`no-convex-full-table-scan`, `no-convex-unbounded-read`) from `jive-abstract-backend-convex` over generated
  `dist/convex/` (or scoped affected TypeScript files on legacy `src/convex/` organizations).
- `organizationDefinitionAuditPhase` (`audit:organization-definition`): validates `organizationDefinition` in
  `src/index.ts` (or legacy `src/convex/organizationDefinition.ts`) against `jive.organization.name`. Skipped on scoped
  audits when neither `package.json` nor non-test `src/` files are affected.
- `localDeployTestAuditPhase` (`audit:local-deploy-test`): when `test/deploy.local.ts` is present, starts a fresh
  anonymous local Convex backend on `127.0.0.1` using ephemeral ports, runs `bun test ./test/deploy.local.ts`, and stops
  the backend cleanly even on failure. Skipped when `test/deploy.local.ts` is absent or on scoped audits where no
  organization source, Convex config, or deploy-test files are affected.

Every check runs whatever the others find, and the audit ends by listing each that failed. Pass `--all` (or set
`JIVE_AUDIT_FULL=1`) to force every check and phase to run regardless of git diff. The template is set up for it. An
organization made earlier needs:

- **`"$schema": "./package.schema.json"` and a current `package.schema.json`.** Run `bun run jive:cicd:build` or
  `bun run dev` to generate `package.schema.json` (which stays gitignored in `.gitignore`) and set `"$schema"`.
- **a `tsconfig.json` that reads its TypeScript.** Since 0.67.0 a file it leaves out is type-checked too, with the options of the
  nearest `tsconfig.json` above it. The template's is
  `{ "extends": "jive-abstract-organization/tsconfig.package.json" }`: the library's strict settings and the web's types, for
  every TypeScript file of the organization. `src/convex/tsconfig.json` stays as Convex wrote it.
- **its code formatted with the library's settings.** The audit names each file that isn't, and prints the command that
  formats them. Add connector and Add workflow then write their lines formatted too.
- **a value that may be absent as an [`Option`](https://effect.website/docs/data-types/option/)**, made where it arrives:
  `Option.fromNullOr(await ctx.db.get(id))`.
- **indexed, bounded Convex database queries.** Checked automatically by `convexScansLintExtension`
  (`no-convex-full-table-scan`, `no-convex-unbounded-read`).
- **neither `bun test` nor `jive-library cicd audit` in its own `jive:cicd:audit` script**, or its checks run twice. The
  audit runs every test file `bun test` finds. A check of another kind runs after it:
  `"jive:cicd:audit": "jive-organization cicd audit && bash ci/check.test.sh"`.
- **a name `bun test` doesn't find for a test that needs a server**, such as the template's `test/deploy.local.ts`.
  `localDeployTestAuditPhase` runs `test/deploy.local.ts` against a fresh local Convex backend on `127.0.0.1` and stops
  it afterward, while keeping ordinary `bun test` runs independent of any running server.

### Generic organization resource wiring and deploy-time `setup`

An organization's `package.json` can declare generic named resources across any `<provider>.<resourceType>` under
`jive.organization.namedResources`, which a workflow's `resources` binding names (Bind compute resources, above):

```json
{
  "jive": {
    "organization": {
      "name": "acme",
      "namedResources": [
        {
          "name": "acme-lib-repo",
          "provider": "git-host",
          "resourceType": "repository",
          "id": "acme/lib",
          "connector": "github.default"
        },
        {
          "name": "acme-lib-package",
          "provider": "package-registry",
          "resourceType": "package",
          "id": "@acme/lib",
          "setup": {
            "resources": {
              "repository": "acme-lib-repo"
            },
            "args": {
              "access": "public",
              "workflowFile": "pipeline.yml",
              "environment": "latest"
            }
          }
        }
      ]
    }
  }
}
```

- **Fields:** `name` (unique resource key), `provider` (lowercase kebab-case provider kind), `resourceType`, `id`,
  optional `connector` (`<connector>.<connectionId>` — when omitted, resolves via `connectorProviderDefaults` or the
  unique active connection for `<provider>.<resourceType>`), and optional `setup` (`resources`: map of setup argument
  name to either a declared resource key or an inline `{ provider, resourceType, id, connector?, parts? }`; `args`:
  extra generic arguments matching the provider's `setup` schema).
- **Static validation (at `build-plan`, legacy `get-config`, `deploy-plan`, and `deploy`):** rejects duplicate resource keys, malformed
  `<connector>.<connectionId>` references, unknown named `setup.resources` references, reserved argument names or
  collisions, excess/misspelled fields, and dependency cycles. Independent resources preserve declaration order while
  dependencies are topologically ordered before dependents.
- **Security & authorization:** `connectors:runDeploySetup` is strictly an internal Convex action (callable only with
  the deployment's deploy/admin key during deploy, never exposed publicly or over CI HTTP). For each resource, it
  validates the connector's live `connection.schema`, derives each linked `ResourceRef`'s `system` from its bound
  connector when available, resolves any linked resource's authoritative lasting `immutableId` server-side via
  `<linkedMount>:<linkedModule>:get` under a fresh single-resource ephemeral grant (`organization:deploy-setup-lookup:<uuid>`)
  for `requires.get` (revoked in `finally`, failing closed on miss, refusal, invalid `immutableId`, or error, omitting
  `immutableId` only when the found resource has no `immutableId` field, and never trusting a caller-supplied
  `immutableId`), grants a single-resource ephemeral permission (`organization:deploy-setup:<uuid>`) for
  `setup.requires`, invokes `<mount>:<module>:setup`, and always revokes the ephemeral grant in `finally`.

#### A shared volume made on deploy

A named resource with `setup` is made by the deploy where its connector's `setup` can make one, a shared volume
included. This organization has its deploy make a 100 GiB volume in `nyc3` and bind the `build` workflow's `data` to it:

```json
{
  "jive": {
    "organization": {
      "name": "acme",
      "namedResources": [
        {
          "name": "mirrors",
          "provider": "compute",
          "resourceType": "filesystem",
          "id": "builders/mirrors",
          "connector": "digitalocean.<connection id>",
          "setup": { "args": { "sizeGib": 100, "region": "nyc3" } }
        }
      ],
      "resources": [{ "workflow": "build", "resource": "data", "name": "mirrors" }]
    }
  }
}
```

- **What is asked.** The deploy calls the connector's `filesystems:setup` with the id, `sizeGib` and `region` the
  manifest declares, checked against what the connector's `connection.schema` says `setup` takes. This package names no
  provider, size, region or price. A `setup` whose contract says its `id` names where its resource is made
  (`authorizeAt: "createdIn"`) gets the id as declared: nothing is looked up by name first, since the resource may not
  exist yet.
- **Only what is declared.** A resource without `setup` is never made, and a declaration without a value the contract
  requires (a volume's size or region) is refused before the connector is asked anything.
- **Made once.** The connector finds the volume the id names before making one, so a deploy repeated, retried or run after
  a lost answer gets the same volume. Where the connector can't tell which volume the id is, it refuses, and the deploy
  fails naming the resource and why, before it binds anything.
- **Bound to the volume it made.** `ready` names the volume's immutable id (`resource.immutableId`, reported as
  `immutableId`); a `createdIn` setup that names none, or one that isn't plain text, fails the deploy. The deploy binds
  each binding by the resource's name with that id, so the workflow's binding stores the volume the deploy made, never
  one that later takes its name. While the setup is still making it or waits for a person, the deploy binds and registers
  nothing and says to deploy again.
- **An existing volume is pinned, not made.** A binding that states an `immutableId` can't name a resource with `setup`:
  `build-plan`, `deploy-plan` and `deploy` refuse it.
- **Never removed.** No deploy removes a volume or its data. Dropping `setup` (or the entry) makes the next deploy ask the
  connector nothing for it and bind it as the manifest gives it: state its `immutableId` on the binding to keep it pinned.
- **Only the deploy.** `setup` runs only in the internal `connectors:runDeploySetup`, which the deployment's key alone can
  call. `connectors:call`, `connectors:on` and a workflow's resource call refuse it.

A connector without a filesystem `setup` is refused with `compute.filesystem does not declare a setup operation on
digitalocean.`, before anything is bound. It needs `jive-resource-provider-compute` 0.7.0 and a
`jive-connector-digitalocean` built on it.

Every hook prints its logs and, when it fails, its error and that error's cause on stderr, which the job log shows. Stdout
holds only `build-plan`'s, legacy `get-config`'s, and `deploy-plan`'s answers, the only output the pipeline reads, and the pipeline drops stdout
when a hook fails. So a failing `deploy-plan` says why in the log, for example
`the organization acme has no Convex server on Jive: GitHub Actions gave the job no ID token for https://api.jive.sh: …`.

Upgrading from 0.5: the app declares `defineApp({ env: connectorAppEnv })`, lists its connectors in `installed.ts`,
gives `workflowFunctions` its `connectors`, exports `connectors.ts` and `auth.config.ts` as the template does, and drops
`connectionCatalogRevision`, `disconnectConnection` and `setConnections`, whose copied catalog is gone. The template
shows every file.

Upgrading to 0.23.0, so that `convex.config.ts` loads the workflows' names instead of their code:

1. Every workflow package the organization installs moves to a version built with jive-abstract-agentic-workflow 0.5.0
   or later, which exports `<package>/workflow-names`.
2. `installed.ts` lists names only: `export const workflowNames: ReadonlyArray<string>`, each package's spread from
   `import { workflowNames as <name>WorkflowNames } from "<package>/workflow-names"`. It imports no `<package>/workflows`.
3. A new `src/convex/installedWorkflows.ts` holds the definitions `installed.ts` held, as
   `export const workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any>>`.
4. `convex.config.ts` calls `installWorkflows({ app, component, workflowNames })`, importing `workflowNames` from
   `installed.ts`.
5. Every module that runs workflows imports `workflows` from `installedWorkflows.ts`: `workflows.ts`, which also gives
   `workflowFunctions` the `workflowNames` from `installed.ts`, and any module calling `workflowViewFunctions` or
   `computeLauncherFunctions`.

Upgrading to 0.39.0: `keyFunctions` takes only `organization`. An organization that gave it a `module` or
`workerPasskeyRpIds` calls `keyFunctionsWith` with both. `signOrganizationPasskey` and `signOrganizationSsh` name the
`module`. `withKeyComment` is now `commentedPublicKey`, which answers an `Option`.

Upgrading to 0.40.0: `organizationHttpBase` takes only the address Jive recorded. For an origin someone names, call
`namedHttpBase`.

Upgrading to 0.41.0: `deploySetupFunctions` takes the `module` that exports the connector functions.

Upgrading to 0.42.0: `ConvexCliDeployer.deploy` takes every part of a `DeploySetup`. A test that deploys spreads
`DEPLOY_SETUP_DEFAULTS` before the `organization` and `githubOwner` it gives. `maybeSource`, an `Option`, is in place of
`source`.

Upgrading to 0.43.0: an organization writes out what it left out before, in the two files that list its connectors. Its type
check names each line to change, and what is installed stays the same.
1. In `installed.ts`, each connector says whether it has `requestedResources` and `modelGroups`, and which connectors it
   replaces: `{ mount: "maple", identity: mapleIdentity, requestedResources: true, modelGroups: false, movesFrom: [] }`.
2. In `convex.config.ts`, a component that takes no environment is mounted with an empty one:
   `maple: { component: maple, env: {} }`.

Upgrading to 0.47.0: `ConnectorInventory` answers an Effect `Option` where it answered null, under new names:
`findAddress`, `findConnection`, `findComputeConnection` and `findModelCapacity`. A grant it gives holds `maybeImmutableId`.

Upgrading to 0.48.0: the `/ci/pages/*` routes and what served them are gone. In this order:
1. The organization moves to `jive-connector-github` 0.9.0 or later, deletes `pipelineSites.ts` (`pipelineSiteFunctions`), takes
   `PAGES_UPLOAD_PATH` and the pages' `ci` routes out of `http.ts`, and `pipelineArchiveTables` and `pipelinePublicationTables`
   out of `schema.ts`. The rows of those tables stay in the database until someone deletes them.
2. Right after its deploy, every repository that publishes to GitHub Pages moves to `jive-abstract-app-github-pages` 0.5.0 or
   later. An older one can't publish on the new server, and 0.5.0 can't publish on the old one.

Upgrading to 0.52.0: `connectorFunctions` takes every setting, and an `Option` for one that may be absent. In `connectors.ts` and
`http.ts`:
1. Spread the defaults first: `connectorFunctions({ ...CONNECTOR_DEFAULTS, organization, installed: connectors, … })`.
2. `repositoryAccounts` becomes `maybeRepositoryAccounts: Option.some(repositoryAccounts)`. `installBlocked` and `installConnector`
   become `maybeInstallBlocked` and `maybeInstallConnector` in the same way.

Upgrading to 0.58.0 (manifest-derived `connectorAppEnv`): `connectorAppEnv` is now a function of `components`,
deriving each connector's app environment variables from its `<package>/package.json` (`jive.connector.environment`)
plus `CONNECTION_KEY` with no hardcoded connector variables in `jive-abstract-organization`. In `src/convex/convex.config.ts`:
1. Import each connector's `package.json` manifest (e.g. `import githubManifest from "jive-connector-github/package.json"`).
2. Define `const components = { ... }` with each mount's `{ component, manifest, env }` (keeping only static overrides
   such as `REQUIRE_ACCOUNT_ACTIVATION: "true"` or `WORKER_SCOPED_POOL` in `env`, dropping manual `app.env.*` entries).
3. Pass `defineApp({ env: connectorAppEnv(components) })` and `installConnectors({ app, installed: connectors, components })`.

Upgrading to 0.59.0: `workerFunctions` and `workerHttp` take an `Option` for what may be absent. In `workers.ts`:
1. Spread the defaults first, then say the two settings that have none, since a worker may do more without them:
   `workerFunctions({ ...WORKER_ACCESS_DEFAULTS, maybeWorkerScopedPool: Option.some("<pool>"), requirePackageVersionFor: [], … })`.
   `maybeWorkerScopedPool` was `workerScopedPool`. It is `Option.none()` where compute workers of any pool may take tasks.
2. `feedback` becomes `maybeFeedback: Option.some({ … })`, and `callResource` in `workflows` becomes `maybeCallResource: Option.some(…)`.
3. `workers:take` answers a known type, or null, where its type was `any`.

Upgrading to 0.60.0: `jive-organization cicd audit` runs the shared lint, format check and tests too
([what the audit needs](#what-the-audit-needs)). In `package.json`:
1. Take `bun test` and `jive-library cicd audit` out of `jive:cicd:audit`, which would run twice, and `jive-abstract-library` out of
   `devDependencies`, which this package brings.
2. Give a test that needs a server a name `bun test` doesn't find, such as `test/deploy.local.ts`.

Upgrading to 0.62.0: `workflowCommentFunctions` takes `maybeAnsweredBy: Option.some("<workflow>")` where it took `answeredBy`. It has no
default: an organization whose comments no workflow answers says `Option.none()`.

Upgrading to 0.63.0 (removing npm package provisioning): the npm-specific CI package provisioning route and unprotected
ref setting are gone, and ordinary connector calls (`connectors:call`, `/ci/connectors/call`, `connectors:on`,
`/ci/connectors/on`, and `workflows:callResource`) now refuse `setup` generically (`setup` runs only through the
internal `connectors:runDeploySetup` action). In this order:
1. Move the organization to `jive-connector-npm` 0.7.0 or later (which refuses `packages.create`, refuses
   caller-supplied `changes.publishers` on `packages.update`, and restricts `packages.setup` to deploy setup inside the
   connector) and move libraries to `jive-abstract-library` 0.21.0 or later.
2. Remove `npmProvisionOnUnprotectedRef` from the organization's `package.json`, `src/convex/http.ts`, and
   `src/convex/connectors.ts` if present.

Upgrading to 0.64.0: `workflowFunctions` always takes `workerModelResources` and `otherUses`. An organization that left them out adds
`workerModelResources: {}` and `otherUses: []` in `src/convex/workflows.ts`.

Upgrading to 0.65.0: `installCiHttp` takes what may be absent as an Option. In `src/convex/http.ts`, spread `CI_HTTP_DEFAULTS` first, and write
`maybeLockPreparation: Option.some(lockCallback("dependencies"))` for `lockPreparation` and `maybeObserveJob: Option.some(…)` for `observeJob`.
`operations` is always given: `{}` for an organization with none.

Upgrading to 0.66.0: `dependencyFunctions` takes what may be absent as an Option. In `src/convex/dependencies.ts`:
1. Spread `DEPENDENCY_DEFAULTS` first.
2. Give the three settings that have no default ([what an organization decides](#what-an-organization-decides)). An organization
   that gave none of them adds `maybeRepositoryAccounts: Option.none()`, `checkWriteAccess: false` and
   `maybeSourceHead: Option.none()`.
3. `repositoryAccounts` becomes `maybeRepositoryAccounts: Option.some(repositoryAccounts)`, and `installBlocked`, `catalog` and
   `resolveBunLock` become `maybeInstallBlocked`, `maybeCatalog` and `maybeResolveBunLock` the same way.
4. `sourceHead` becomes `maybeSourceHead`, whose function answers an Option where it answered null.

A shared pipeline that prepares lockfiles sends `jiveSha256` and no `config`, as @jive-sh/jive's has since its copy of
`preparation-artifacts.ts` went, which this package no longer has either.

Upgrading to 0.67.0: `jive-organization cicd audit` runs jive-abstract-library 0.22.0's audit, which can turn red on code that passed. It
type-checks every TypeScript file git tracks, where it only named those that no `tsconfig.json` reads, and it refuses a variable declared
with an exclamation mark (`let backend!: Backend`), which TypeScript lets code read before it holds anything.

Upgrading to 0.68.0: a workflow's step that makes, changes or removes a bucket itself declares `write` on it. Before, `read` was enough,
though no connector does any of the three yet.

Upgrading to 0.70.0: `getObject`'s `ready` answer has `headers`, of jive-resource-provider-object-store 0.4.0. This package
passes on whatever the connector answers, so the connector and the workflows that download move together: 0.4.0's client
refuses a `ready` answer without `headers`, and an older client leaves them out of the download.

Upgrading to 0.82.0 (plan-driven CI/CD): organization repositories can retire `jive.cicd` and `jive:cicd:get-config` by
replacing `"jive:cicd:get-config": "jive-organization cicd get-config"` with
`"jive:cicd:build:plan": "jive-organization cicd build-plan"` in `package.json` and deleting the `jive.cicd` block.
Unmigrated repositories that still carry `jive.cicd` and `jive:cicd:get-config` continue working during the transition.

`bun test ./test` checks the deploy hooks against a fake Jive server and a fake Convex CLI;
`integration-connectors` runs the real deployer against a local backend.
