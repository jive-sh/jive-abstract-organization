import { Effect, Option, pipe, Redacted, Schema } from "effect"
import type { convexCommand } from "./convex-deployer"

export const ORGANIZATION_ID_VARIABLE = "JIVE_ORGANIZATION_ID"
export const OrganizationId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/))
const SshPublicKey = Schema.fromJsonString(Schema.Struct({ organizationId: OrganizationId, publicKey: Schema.NonEmptyString }))

/** Bootstrap and repository deploys pin the same issuer identity. The deployment can confirm it, never supply it. */
export class ManagedOrganization {
  constructor(private readonly input: { readonly convex: ReturnType<typeof convexCommand>; readonly organizationId: string }) {}

  *verifyBinding(): Effect.fn.Return<void, Error> {
    const { stdout } = yield* pipe(
      this.input.convex(["env", "get", ORGANIZATION_ID_VARIABLE]),
      Effect.mapError(() => new Error("Could not read the deployment's organization ID.")),
    )
    if (stdout.replace(/\r?\n$/, "") !== this.input.organizationId) {
      return yield* Effect.fail(new Error("The deployment belongs to a different organization."))
    }
  }

  *bind(variables: ReadonlySet<string>): Effect.fn.Return<void, Error> {
    if (!Schema.is(OrganizationId)(this.input.organizationId)) {
      return yield* Effect.fail(new Error("Invalid managed organization identity."))
    }
    if (!variables.has(ORGANIZATION_ID_VARIABLE)) {
      // Convex's dotenv input checks for conflicts again. A named 'env set NAME' overwrites a conflicting value.
      const binding = Redacted.make(`${ORGANIZATION_ID_VARIABLE}=${this.input.organizationId}`)
      yield* pipe(
        this.input.convex(["env", "set"], Option.some(binding)),
        Effect.mapError(() => new Error("Could not bind the organization ID.")),
      )
    }
    yield* this.verifyBinding()
  }

  *ensureSsh(): Effect.fn.Return<void, Error> {
    yield* this.verifyBinding()
    const failed = () => new Error("Could not provision the organization's SSH key.")
    const published = yield* pipe(
      this.input.convex(["run", "ssh:ensure", "{}"]),
      Effect.flatMap(({ stdout }) => Schema.decodeUnknownEffect(SshPublicKey)(stdout.trim())),
      Effect.mapError(failed),
    )
    if (published.organizationId !== this.input.organizationId) return yield* Effect.fail(failed())
  }
}
