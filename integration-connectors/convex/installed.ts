import type { InstalledConnector } from "../../app/index";
import { digitalOceanIdentity } from "jive-connector-digitalocean";
import { githubIdentity } from "jive-connector-github";
import { signerIdentity } from "./signer/identity";

/** The organization the fixture's server is: the one its connectors keep connections for, and its tokens' audience. */
export const organization = "fixture";

export const workflowNames: ReadonlyArray<string> = [];

/** Two real connectors, as an organization's `installed.ts` lists them, and one that signs with its passkey. GitHub's also hosts Pages sites. */
export const connectors: ReadonlyArray<InstalledConnector> = [
  { mount: "github", identity: githubIdentity, requestedResources: true, modelGroups: false, movesFrom: [] },
  { mount: "computeDigitalOcean", identity: digitalOceanIdentity, requestedResources: true, modelGroups: false, movesFrom: [] },
  { mount: "signer", identity: signerIdentity, requestedResources: false, modelGroups: false, movesFrom: [] },
];
