# example-organization

The organization `example-jive-organization` on Jive, created with `jive create organization` from
[jive-abstract-organization](https://github.com/jive-sh/jive-abstract-organization). Jive hosts the organization's
backend (managed), or the organization runs it (self-hosted), as chosen when created on Jive.

## Configuration

All organization configuration lives declaratively in `src/index.ts`:

- **Connectors:** Starts with `backendHostConvex` (`jive-connector-convex`) and `github` (`jive-connector-github`)
  predeclared so initial Convex and GitHub connections hand off cleanly on creation. Add more connectors with
  `connector({ ...CONNECTOR_SPEC_DEFAULTS, mount, identity })`.
- **Workflows:** Import workflows from installed `jive-agentic-workflow-*` packages and pass them in `workflows: [...]`.
- **Resources & Teams:** Declare typed resources via `resourceProvider(...)`, group them with `resourceGroup(...)`,
  and assign capabilities and resource grants to teams with `defineTeam(...)`. The built-in `admin` team
  (`orgPermissions.all`) is always included.

You never write or maintain backend plumbing files by hand: `bun run jive:cicd:build` compiles `src/index.ts` into the
generated backend under `dist/`, and `bun run jive:cicd:deploy` deploys `dist/` to the organization's server.

## Audit & Tests

- `bun run dev` watches `package.json` and keeps the generated Draft-07 `package.schema.json` current for your editor.
- `bun run jive:cicd:build` validates `package.json`, writes `package.schema.json`, and compiles `src/index.ts` into `dist/`.
- `bun run jive:cicd:audit` (pass `--all` to force a full run) validates `package.json` and `package.schema.json`,
  type-checks both your declaration and the built backend under `dist/`, scans the backend for unbounded Convex queries,
  validates `organizationDefinition`, runs lint, formatting, and affected unit tests, and runs `test/deploy.local.ts`
  against a fresh local Convex backend on `127.0.0.1`.
- `bun run test:deploy` pushes the generated backend to a local anonymous Convex deployment
  (`CONVEX_AGENT_MODE=anonymous bunx convex dev` inside `dist/`) and verifies access boundaries.
