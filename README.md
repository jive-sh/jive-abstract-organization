# jive-abstract-organization

The Jive abstract an organization extends. An organization is a Convex server, hosted by Jive in Jive's own Convex team
(managed) or by the organization (self-hosted), as the organization chose when it was created on `@jive-sh/server`
(`organizations:create`). It installs the workflows it runs, binds the resources they declare to its own connections,
gives their steps to its workers, and gives those workflows the implementations of the interfaces they use.

This package is a library: its pipeline publishes it to npm.

## What it provides

- The CLI `jive-organization cicd <hook>`, which runs an organization package's six CI/CD hooks (below).
- `installWorkflows({ app, component, workflows })`, for the organization's `convex.config.ts`: it installs `component`,
  `@jive-sh/workflow-platform`'s, which the config imports itself, once for each workflow in the organization's list,
  under the workflow's name,
  so each workflow has one queue, one set of budgets and one lock. A list naming a workflow twice is refused
  (`WorkflowListedTwice`).
- `workflowFunctions({ workflows, components })`: the Convex functions over those workflows, given the same list and the
  app's generated `components`. Each is routed to the component of the workflow it names:
  - registering and removing them (`register`, which each deploy runs, and `remove`), their budgets and retention
    (`setBudgets`, `prune`);
  - their tasks: `createTask`, `requeueTask`, `setTaskFields` and `moveToFront`, each checking the task's fields
    against its workflow's task schema (`encodedTaskFields`), and the reads `task`, `counts`, `tasksAt`,
    `stepStats`, `stepRuns`, `workflow`, `budgets` and `installedWorkflows` (which Jive's server reads for the
    organization's Workflows tab);
  - giving out work: `take` gives a worker the task that has waited longest in front of any step it asks for, across all
    the workflows, and `complete`, `fail`, `heartbeat` and `findTasks` report on it, a run reading or writing another
    workflow's tasks only as its step's access lists;
  - binding resources (below).

  Every one is internal: it checks no sign-in, so only the deployment's own key reaches it
  (`ConvexHttpClient.setAdminAuth`, or `convex run`), and workers reach the few they may through `workerFunctions`.
  A workflow is registered with no hooks into another, so a task that reaches a sub-workflow step fails there: nothing
  hands it to the other workflow.
- `resourceTables`, which the app's `schema.ts` spreads in for resource binding.

`bun test ./test` checks these over a database in memory, and `bun run test:integration` installs two workflows on a
local Convex backend and takes their tasks.

## Resources a workflow depends on

A workflow declares what it works on by provider and type, never by instance:
`resources: { source: { provider: "git-host", type: "repository" } }`. A step names the ones it uses in
`access.resources`. The organization binds each name to one resource of one of its connections, and a workflow with an
unbound one starts nothing:

- `createTask` and `requeueTask` refuse it (`ResourceUnbound`), naming each unbound resource and why.
- `take` passes over its steps, so other workflows' tasks are still taken. A task already waiting waits on.
- A timer's turns are still made, and wait; they pile up until it is bound.
- A step already running when a resource is unbound runs to its end.

The organization manages its catalog with `setConnections` and `disconnectConnection`, and its bindings with
`bindResource` and `unbindResource`. A binding to an unlisted connection, an unsupported provider or type, or `"*"`
is refused. A connection leaving the catalog leaves its bindings on the same ID. `unboundResources` reports those
bindings as unbound until that ID is present again.

A step's run is given the bindings its access names (`resources` in what `take` returns): a connection's id, provider,
type and instance. They are names and give no access.

## Worker access

`workerFunctions` and `workerHttp` provide a separate, restricted worker interface. `workerAuthConfig` trusts only
Jive's ES256 issuer, its configured JWKS and the organization's audience. A token names one organization, device,
purpose and workflow list. `work` permits take, complete, fail, heartbeat, findTasks, budgets and file operations;
`intake` permits only feedback. No worker helper exposes registration, budgets mutation, resource binding or arbitrary
task creation; those stay internal (`workflowFunctions`). `workerFunctions` is given references to the app's own
internal workflow functions (`workflows`, a `WorkflowReferences`).

The app spreads `workerTables` into its schema. Taking a run records its device in the same transaction. Completion,
failure, heartbeats, task reads and file reads require that binding. File uploads check it before consuming the body
or storing anything, then check it again when recording the stored file. Feedback checks its allowed workflow before
consuming the body. Files travel through authenticated HTTP routes, never public storage URLs.

Feedback deduplicates by device and item id, refuses changed text and rate-limits each device. The workflow receives
the item as a file. `test/worker-claims.test.ts` and `test/worker-http.test.ts` run without a backend; the separate
`integration-worker` fixture checks signed tokens and device/run/file bindings on a local backend (`bun run
test:integration` runs it with `integration`; both passed on 2026-12-02). No live acceptance claim follows from the
offline tests.

The planned tokens last ten minutes; sign-out or loss of organization access stops existing access by their expiry.
Token issuance and key management belong to Jive's server. This library configures trust and validates worker
requests. It does not create keys or issue tokens.

## Making an organization

`jive create organization --name <package name> --organization <Jive organization> --hosting managed` makes `packages/<package name>`
from the template, a working sample organization at `src/template/` (`example-organization`). Its replacements are
`"example-organization": "name"`, the package's name, and `"example-jive-organization": "organization"`, the Jive
organization it deploys. The sample installs no workflow yet. Its test runs against a local Convex deployment
in the package made from it, never in this repository.

The create code offers `managed` and `self-hosted` for `hosting`. After rendering, it asks jive to call
`organizations:create` as the signed-in person through `jive-daemon`. Managed creation asks Jive for the organization's
Convex server. Self-hosted creation reads `CONVEX_SELF_HOSTED_URL` and `CONVEX_SELF_HOSTED_ADMIN_KEY` from the CLI's
environment; neither is a command-line input. The server decides who may create an organization and refuses an
existing name without creating a replacement server. This creates a new organization; it does not change an existing
organization's configured deployment. It requires jive 0.21.0 or later to run the hook.

`JiveAccount` passes no session or admin key to the hook. Abstract hooks run as code in the CLI process, however,
and can read its environment. Only run an abstract whose publisher you trust. A failure leaves the rendered package
in place and reports why; a lost response can leave the outcome unknown, so check the organization before retrying.

`bun run jive:cicd:build` builds the template into `dist/base/template`, which `jive create` reads.

## Deploying an organization

An organization package names its Jive organization in `jive.organization.name`. The organization's Convex server is
recorded on `@jive-sh/server`, chosen when the organization was created there: managed, a production deployment Jive
created in the organization's own Convex team, or self-hosted, a Convex backend the person runs. The manifest never
says which, and the package needs no secret for it.

- `jive-organization cicd deploy-plan` prints `{"deploy":true,"url":"<server address>"}` and nothing else on stdout,
  reading the address from Jive's server (`organizationBuildPlan:authenticatedUrl`) with the build job's GitHub Actions ID token as bearer authentication.
  The shared pipeline on main after a push or manual run may read only its registered organization's recorded URL.
  This opens no session and provisions nothing; a missing identity or foreign organization is refused.
- `jive-organization cicd deploy` reads the signed deploy job's connection catalog from
  `organizationBuildPlan:authenticatedConnections`. It signs the job in (`jive login --cicd`) and requests access to
  the existing deployment (`jive provision convex-deployment <organization>`). The provisioned URL must match the
  recorded URL. After pushing the app, it reads the target's catalog revision, fetches a fresh signed catalog, applies
  it with `workflows:setConnections`, then calls `workflows:register`. A disconnect or newer catalog write during that
  read makes the deploy refuse the stale catalog. Each CLI receives only the target and identity variables it needs.
- `get-config` prints the package's `jive` block, `audit` type-checks it, and `build` and `upload-artifacts` have
  nothing to do, since the deploy pushes source.

When upgrading an existing organization, spread `resourceTables` into its schema and export the internal
`connectionCatalogRevision`, `setConnections` and `disconnectConnection` functions from `convex/workflows.ts`.
The template already includes them. The catalog revision initializes on the first write; existing bindings keep their IDs.

`bun test test` checks the deploy hooks against a fake Jive server only. A real push to a self-hosted server is tested
by the sample's own tests, in a package made from it. The jive CLI calls themselves run first in a consumer's deploy
job.
