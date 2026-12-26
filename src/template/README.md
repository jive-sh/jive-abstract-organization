# example-organization

The organization `example-jive-organization` on Jive: its Convex server, made with `jive create organization` from
[jive-abstract-organization](https://github.com/jive-sh/jive-abstract-organization). Jive hosts the server (managed),
or the organization runs it (self-hosted), as the organization chose when it was created on Jive.

- `src/convex/` is the Convex app. `installed.ts` lists the names of the workflows the organization runs: none yet.
  `convex.config.ts` installs the workflow platform's component once for each name. It reads the names alone, never
  the workflows' code, because Convex evaluates it within one second on every push. `installedWorkflows.ts` lists the
  workflows' definitions, and `workflows.ts` makes the functions over them, refusing definitions that name other
  workflows than `installed.ts` does. A workflow joins by adding the names its package exports from
  `<package>/workflow-names` to `installed.ts`'s `workflowNames`, and the definitions it exports from
  `<package>/workflows` to `installedWorkflows.ts`'s `workflows`, as Add workflow does.
- Members can read the installed graph through `workflowView:workflow`. For live tasks and recent measurements,
  call `workflowView:activityRuntime` with the workflow name and `asOf` in Unix milliseconds.
- `organization.ts` holds the organization's name. `auth.config.ts` imports it from there rather than from
  `installed.ts`, which loads every connector package, because Convex evaluates the auth config within one second when
  the app is pushed.
- The organization starts with one connector, `jive-connector-github`, mounted as `github`. An owner connects GitHub
  from the Jive app's connectors page, where this server runs the connector's device sign-in and the owner picks which
  resource types to enable. Once a connection enables repositories, Add connector and Add workflow can commit the
  pinned dependency and its install entry to the source repository.
- `keys.ts` exports the organization's passkey (P-256) and SSH (Ed25519) key storage and signing APIs (`keyFunctions`,
  backed by `keyTables` in `schema.ts`). Private keys stay sealed under `CONNECTION_KEY` on this server. On deploy,
  `keys:initialize` idempotently creates missing keys without rotating existing ones, and
  `connectors:configurePasskeySigners` lets each connector that declares a passkey site sign for that site only.
- `jive.organization.name` in `package.json` names the Jive organization whose server this app is deployed to. Its
  deploy job gets the server's address and key from Jive, so the repository holds no secret for it.

## Tests

`bun run jive:cicd:audit` type-checks the organization's code, runs its tests, lints it and checks its formatting, as its
pipeline does on every push. It says what to do about each finding
([what the audit needs](https://github.com/jive-sh/jive-abstract-organization#what-the-audit-needs)).

One test needs a server on this machine, so the audit doesn't run it: `bun run test:deploy`. Start the server with
`CONVEX_AGENT_MODE=anonymous bunx convex dev` first. The test pushes the app to that local backend the way the deploy pushes
to a self-hosted server, then checks that no one without its key can call any function. It refuses any other deployment.
