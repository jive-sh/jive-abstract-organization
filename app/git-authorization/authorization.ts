import type { GenericActionCtx, GenericDataModel } from "convex/server"
import { Bytes, Effect, Equal, Option } from "effect"
import { callerArgument } from "../connectors/caller"
import { registeredForGit } from "../connectors/git-host-registration"
import { declaredRepositories } from "../git-setup/declarations"
import type { GitSetupInput } from "../git-setup/functions"
import { GitHostReads } from "../git-setup/provider"
import type { OrganizationSshAccess, OrganizationSshInput, SignRequest } from "../ssh/authority"

type GitRequest = Pick<SignRequest, "publicKey" | "data"> & {
  readonly use: Extract<SignRequest["use"], { connectionId: string }>
}
type Member = Awaited<ReturnType<OrganizationSshAccess["member"]>>
const unavailable = Effect.fail("unavailable" as const)

/** Proposal for the existing organization signer. Only the deployment supplies the declaration and proof source. */
export class GitAuthorization {
  constructor(private readonly input: OrganizationSshInput & {
    readonly configuration: GitSetupInput["configuration"]
    readonly environment: NonNullable<GitSetupInput["environment"]>
    readonly ctx: GenericActionCtx<GenericDataModel>
  }) {}

  *authorize(input: GitRequest & Member): Effect.fn.Return<{ target: string; expiresAt: number }, "unavailable"> {
    const { configuration, organization, organizationId, authority } = this.input
    const { caller, identity, use, publicKey, data } = input
    const { connectionId, repository, operation } = use
    const maybeList = declaredRepositories(this.input)
    if (configuration.name !== organization || Option.isNone(maybeList)) return yield* unavailable

    // Host IDs are local to a provider. The SSH request has no host, so an ambiguous pin cannot select one.
    const matches = maybeList.value.filter((one) => one.id === repository.id &&
      one.immutableId === repository.immutableId && one.ownerImmutableId === repository.ownerImmutableId)
    const declared = matches[0]
    if (!declared || matches.length !== 1) return yield* unavailable

    // Userauth signs a session and user before the Git command. SSHSIG signs a namespace and digest.
    // Neither binds a repository. A provider read, a checkout tree and an author are not operation proofs.
    const verify = authority?.authorizeRepositoryUse?.bind(authority)
    if (!verify) return yield* unavailable
    const provider = new GitHostReads({ ...this.input, caller })
    const selection = { declarations: matches, maybeSelection: Option.some({ repository: declared, connectionId }) }
    const before = yield* provider.read(selection)
    const row = before[0]
    const connection = row?.connections[0]
    if (!row || before.length !== 1 || row.connections.length !== 1 || !connection ||
        connection.connectionId !== connectionId) return yield* unavailable

    // Both registrations must be present on this connection's live account. This never calls key setup.
    const { providerAccountId } = connection
    const host = this.input.components[connection.mount] as Parameters<typeof registeredForGit>[0]["host"]
    const registered = Effect.tryPromise({
      try: () => registeredForGit({
        ctx: this.input.ctx, host,
        read: {
          connection: connection.connection, caller: callerArgument(caller, organization), id: declared.id,
          pin: { repositoryImmutableId: declared.immutableId, ownerImmutableId: declared.ownerImmutableId },
        },
        expected: { accountId: providerAccountId, organizationId, publicKey },
      }),
      catch: () => "unavailable" as const,
    })
    if (!(yield* registered)) return yield* unavailable

    const maybeAuthor = operation === "sign" ? Option.some(yield* provider.identity(row)) : Option.none()
    const author = Option.isSome(maybeAuthor) ? maybeAuthor.value : {}
    const expected = {
      organization, organizationId, account: caller.account, role: caller.role, publicKey,
      host: declared.host, providerAccountId, connectionId, operation, repository, ...author,
    }
    const grant = yield* Effect.tryPromise({
      try: () => verify({ identity, use: {
        ...expected, repository: { ...repository }, data: data.slice(0),
        ...(Option.isSome(maybeAuthor) ? { gitIdentity: { ...maybeAuthor.value.gitIdentity } } : {}),
      } }),
      catch: () => "unavailable" as const,
    })
    if (!grant) return yield* unavailable
    const { data: approved, expiresAt, ...scope } = grant
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || !Equal.equals(expected, scope) ||
        !(approved instanceof ArrayBuffer) || !Bytes.Equivalence(new Uint8Array(data), new Uint8Array(approved))) {
      return yield* unavailable
    }

    // A grant, owner, account or declaration can change while the proof is being checked.
    if (!Equal.equals(before, yield* provider.read(selection)) ||
        (operation === "sign" && !Equal.equals(author, yield* provider.identity(row))) ||
        !(yield* registered) || configuration.name !== organization ||
        !Equal.equals(maybeList, declaredRepositories(this.input))) return yield* unavailable
    const deadline = Math.min(input.expiresAt, expiresAt, connection.expiresAt ?? Infinity)
    if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) return yield* unavailable
    return { target: JSON.stringify({ host: declared.host, providerAccountId, ...author }), expiresAt: deadline }
  }
}
