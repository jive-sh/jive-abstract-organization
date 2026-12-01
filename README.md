# jive-abstract-organization

The Jive abstract an organization extends. An organization is a Convex server: the Convex app its workforce runs on,
hosted by Jive in Jive's own Convex team (managed) or by the organization (self-hosted), as the organization chose when
it was created on `@jive-sh/server` (`organizations:create`). Its workforce, the workflows it runs, lives in the app,
and the organization gives those workflows the implementations of the interfaces they use.

This package is a library: its pipeline publishes it to npm.

## What it provides

- The CLI `jive-organization cicd <hook>`, which runs an organization package's six CI/CD hooks (below).
- `exposeQuery`, `exposeMutation` and `exposeAction`: an organization that installs a workforce as a component exposes
  each of its functions through them, since only the app that installs a component can call it. They make internal
  functions (public ones until 0.2.0): a worker or tool calls them with the deployment's key, through
  `ConvexHttpClient.setAdminAuth`, and nobody else can. Never export a workforce's functions as public ones; they check
  no sign-in. `bun run test:integration` checks this on a local Convex backend.

## Worker access

`workerFunctions` and `workerHttp` provide a separate, restricted worker interface. `workerAuthConfig` trusts only
Jive's ES256 issuer, its configured JWKS and the organization's audience. A token names one organization, device,
purpose and workflow list. `work` permits take, complete, fail, heartbeat, findTasks, budgets and file operations;
`intake` permits only feedback. No worker helper exposes registration, budgets mutation, resource binding or arbitrary
task creation. The existing expose helpers stay internal.

The app spreads `workerTables` into its schema. Taking a run records its device in the same transaction. Completion,
failure, heartbeats, task reads and file reads require that binding. File uploads check it before consuming the body
or storing anything, then check it again when recording the stored file. Feedback checks its allowed workflow before
consuming the body. Files travel through authenticated HTTP routes, never public storage URLs.

Feedback deduplicates by device and item id, refuses changed text and rate-limits each device. The workflow receives
the item as a file. `test/worker-claims.test.ts` and `test/worker-http.test.ts` run without a backend; the separate
`integration-worker` fixture checks signed tokens and device/run/file bindings on a local backend. It has not been
rerun since the upload precheck was added. No live acceptance claim follows from the offline tests.

The planned tokens last ten minutes; sign-out or loss of organization access stops existing access by their expiry.
Token issuance and key management belong to Jive's server. This library configures trust and validates worker
requests. It does not create keys or issue tokens.

## Making an organization

`jive create organization --name <package name> --organization <Jive organization> --hosting managed` makes `packages/<package name>`
from the template, a working sample organization at `src/template/` (`example-organization`). Its replacements are
`"example-organization": "name"`, the package's name, and `"example-jive-organization": "organization"`, the Jive
organization it deploys. The sample's workforce runs no workflow yet. Its test runs against a local Convex deployment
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
- `jive-organization cicd deploy` signs the deploy job in (`jive login --cicd`) and asks Jive for the server
  (`jive provision convex-deployment <organization>`), which prints `{"hosting":"managed","url",…,"deployKey"}` or
  `{"hosting":"selfHosted","url",…,"adminKey"}`. It then pushes the Convex app with the package's own `convex` CLI
  and registers the workforce's workflows there (`workforce:register`). Each CLI gets only the variables naming its
  target (the jive CLI also gets GitHub Actions' ID token request variables), so a job's stray `CONVEX_*` variable
  never redirects it.
- `get-config` prints the package's `jive` block, `audit` type-checks it, and `build` and `upload-artifacts` have
  nothing to do, since the deploy pushes source.

`bun test test` checks the deploy hooks against a fake Jive server only. A real push to a self-hosted server is tested
by the sample's own tests, in a package made from it. The jive CLI calls themselves run first in a consumer's deploy
job.
