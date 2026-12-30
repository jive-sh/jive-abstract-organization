import type { ConnectorIdentity } from "jive-abstract-connector";

/** A resource type of one provider, as a connector's schema and a connection's resources name it. */
export interface ProvidedResource {
  readonly provider: string;
  readonly resourceType: string;
}

/** One connector a connector replaces, and what that connector's sign-in covers of the new one's resource types. */
export interface ConnectionMoveSource {
  readonly mount: string;
  readonly covers: ReadonlyArray<ProvidedResource>;
}

/**
 * One connector the organization installs: the name its component is mounted under, and the connector package's own
 * identity (`githubIdentity`): the system it connects to, its name, and how a person signs in to it.
 */
export interface InstalledConnector {
  readonly mount: string;
  /** A git host connector's identity also says how its pipelines' tokens look, which the CI gate reads (`pipelineIdentitiesOf`). */
  readonly identity: ConnectorIdentity;
  /** Whether the mounted component supports requested-resource sign-in selection. */
  readonly requestedResources: boolean;
  /** Whether the mounted component checks the workflow grant and exact model in its capacity query. */
  readonly modelGroups: boolean;
  /**
   * The connectors this one replaces, which the organization still installs until their connections have moved here:
   * each one's mount, and the resource types (this connector's own names) its sign-in already covers. The deploy moves
   * each of their connections here without opening its credential (`connectionMovePlan`). Empty for one that replaces none.
   */
  readonly movesFrom: ReadonlyArray<ConnectionMoveSource>;
}
