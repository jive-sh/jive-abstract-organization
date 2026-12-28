import { ConvexError } from "convex/values";
import { Result } from "effect";
import { ConnectorInventory, type InstalledConnector } from "../connectors/inventory";
import type { SessionSyncModel } from "../session-sync/index";
import type { TeamModel } from "../teams/index";
import type { AdmissionModel } from "./admission";
import { WorkflowDeclarations } from "./declarations";
import { refuseWorkflowListsThatDiffer } from "./install";
import { installedWorkflowsOf, type OrganizationWorkflow } from "./installed";
import type { WorkerModelResources } from "./model-offers";
import { OrganizationModels } from "./models";
import { OrganizationResources } from "./organization-resources";
import type { ResourceUseRecords } from "./resource-uses";
import type { ResourceDataModel } from "./resources";
import type { SpendingModel } from "./spending-limit";
import { encodedTaskFields } from "./task-fields";

/** The tables the functions over an organization's workflows read and write. */
export type WorkflowModel = ResourceDataModel & SpendingModel & AdmissionModel & TeamModel & SessionSyncModel;

export interface WorkflowInstallation {
  /** The model resources each workflow's own workers provide, by the workflow's name: `{}` where every model is a connector's. */
  readonly workerModelResources: WorkerModelResources;
  readonly workflowNames: ReadonlyArray<string>;
  readonly workflows: ReadonlyArray<OrganizationWorkflow>;
  readonly components: Readonly<Record<string, object>>;
  readonly connectors: { readonly organization: string; readonly installed: ReadonlyArray<InstalledConnector> };
  /** Where uses of the workflows' resources are recorded beside their step runs (`machineLaunchUses` with the compute launcher), read for `requirements`. */
  readonly otherUses: ReadonlyArray<ResourceUseRecords>;
}
export type Installation = ReturnType<typeof workflowInstallation>;

/** What an organization installed, as every function over its workflows reads it. */
export const workflowInstallation = ({ workerModelResources, workflowNames, workflows, components, connectors, otherUses }: WorkflowInstallation) => {
  refuseWorkflowListsThatDiffer({ workflowNames, workflows });
  const { list, byName, installed } = installedWorkflowsOf({ workflows, components });
  const inventory = new ConnectorInventory({ ...connectors, components });
  const declarations = new WorkflowDeclarations(byName, workerModelResources);
  const resources = new OrganizationResources(declarations, inventory, otherUses);
  const models = new OrganizationModels(declarations, inventory);
  /** Task fields as Convex stores them, refused where the workflow's task schema does. */
  const checkedFields = (workflow: string, fields: unknown): Record<string, unknown> =>
    Result.getOrThrowWith(
      encodedTaskFields({ workflow: installed(workflow).definition, fields }),
      (message) => new ConvexError({ tag: "InvalidTaskFields", message }),
    );
  return { organization: connectors.organization, components, list, installed, inventory, declarations, resources, models, checkedFields };
};
