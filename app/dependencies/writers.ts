/** A git host connection that can write to the organization's repository: the mount it is installed under, and its connection. */
export interface RepositoryWriter {
  readonly mount: string
  readonly connection: string
}

/** An installed connector, and the connectors it replaces (`movesFrom` in the organization's `installed.ts`). */
export interface ReplacingConnector {
  readonly mount: string
  readonly movesFrom?: ReadonlyArray<{ readonly mount: string }>
}

/**
 * The writers left once a replaced connector's writer gives way to the writer of the connector replacing it. While an
 * organization moves its connections, the old connector stays installed beside its replacement and both can write for the
 * same account, so the replacing connector is the one used. Writers no replacement relates stay, so two unrelated accounts
 * still need a choice.
 */
export const withoutReplacedWriters = (input: {
  readonly writers: ReadonlyArray<RepositoryWriter>
  readonly connectors: ReadonlyArray<ReplacingConnector>
}): ReadonlyArray<RepositoryWriter> => {
  const writing = new Set(input.writers.map(({ mount }) => mount))
  const replaced = new Set<string>()
  for (const { mount, movesFrom } of input.connectors) {
    if (!writing.has(mount)) continue
    for (const source of movesFrom ?? []) replaced.add(source.mount)
  }
  return input.writers.filter(({ mount }) => !replaced.has(mount))
}
