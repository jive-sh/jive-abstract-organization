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
  reading the address from Jive's server (`organizations:convexServerUrl`, through `@jive-sh/server-client`). It runs
  in the build job, which cannot sign in, so it asks with no session.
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
