# example-organization

The organization `example-jive-organization` on Jive: its Convex server, made with `jive create organization` from
[jive-abstract-organization](https://github.com/jive-sh/jive-abstract-organization). Jive hosts the server (managed),
or the organization runs it (self-hosted), as the organization chose when it was created on Jive.

- `src/convex/` is the Convex app. `installed.ts` lists the workflows the organization runs: none yet.
  `convex.config.ts` installs the workflow platform's component once for each of them, under the workflow's name, and
  `workflows.ts` makes the functions over them. A workflow joins by adding the definition its package exports from `<package>/workflows` to `installed.ts`.
- `organization.ts` holds the organization's name. `auth.config.ts` imports it from there rather than from
  `installed.ts`, which loads every connector and workflow package, because Convex evaluates the auth config within one
  second when the app is pushed.
- The organization starts with one connector, `jive-connector-github`, mounted as `github`. An owner connects GitHub
  from the Jive app's connectors page, where this server runs the connector's device sign-in and the owner picks which
  resource types to enable. Once a connection enables repositories, Add connector and Add workflow can commit the
  pinned dependency and its install entry to the source repository.
- `jive.organization.name` in `package.json` names the Jive organization whose server this app is deployed to. Its
  deploy job gets the server's address and key from Jive, so the repository holds no secret for it.

## Tests

`bun test test` runs against the anonymous local deployment `convex dev` writes to `.env.local`, and refuses any other.
Start one with `CONVEX_AGENT_MODE=anonymous bunx convex dev` first. The test pushes the app to that local backend the way
the deploy pushes to a self-hosted server, then checks that no one without its key can call any function.
