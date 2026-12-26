import type { InstalledConnector } from "../connectors/inventory";

/** A git host connection that can write to the organization's repository: the mount it is installed under, and its connection. */
export interface RepositoryWriter {
  readonly mount: string;
  readonly connection: string;
}

/** An installed connector, and the connectors it replaces. */
export type ReplacingConnector = Pick<InstalledConnector, "mount" | "movesFrom">;

/**
 * The writers left once a replaced connector's writer gives way to the writer of the connector replacing it. While an
 * organization moves its connections, the old connector stays installed beside its replacement and both can write for the
 * same account, so the replacing connector is the one used. Writers no replacement relates stay, so two unrelated accounts
 * still need a choice.
 */
export const withoutReplacedWriters = ({
  writers,
  connectors,
}: {
  readonly writers: ReadonlyArray<RepositoryWriter>;
  readonly connectors: ReadonlyArray<ReplacingConnector>;
}): ReadonlyArray<RepositoryWriter> => {
  const replacing = connectors.filter(({ mount }) => writers.some((writer) => writer.mount === mount));
  const replaced = new Set(replacing.flatMap(({ movesFrom }) => movesFrom.map((source) => source.mount)));
  return writers.filter(({ mount }) => !replaced.has(mount));
};
