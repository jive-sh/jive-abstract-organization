import {
  WORKFLOW_FUNCTIONS_DEFAULTS,
  WORKFLOW_VIEW_DEFAULTS,
  proposalFunctions as platformProposalFunctions,
  workflowFunctions as platformWorkflowFunctions,
  workflowViewFunctions as platformWorkflowViewFunctions,
  type OrganizationWorkflow,
  type ResourceUseRecords,
  type WorkerModelResources,
} from "@jive-sh/workflow-platform";
import { Option } from "effect";
import { DEFAULT_CONNECTORS_MODULE } from "../connectors/cli-tables";
import { ConnectorInventory, type InstalledConnector } from "../connectors/inventory";
import { resourceFunctionOf } from "../connectors/resource-function";
import { TEAM_AUTH_DEFAULTS, type TeamAuthSettings } from "../teams/index";
import { bindingImmutableIdsFunction } from "./binding-immutable-ids";
import { authorizeWorkflowPerson } from "./person";
import { ORGANIZATION_BOUND_CALL_PROVIDERS } from "./resource-call";
import { createObservabilityStepTelemetryEmitter } from "./telemetry";

export interface OrganizationWorkflowFunctionsInput {
  /** The model resources each workflow's own workers provide, by the workflow's name: `{}` where every model is a connector's. */
  readonly workerModelResources: WorkerModelResources;
  readonly workflowNames: ReadonlyArray<string>;
  readonly workflows: ReadonlyArray<OrganizationWorkflow>;
  readonly components: Readonly<Record<string, object>>;
  readonly connectors: {
    readonly organization: string;
    readonly installed: ReadonlyArray<InstalledConnector>;
  };
  /** Where uses of the workflows' resources are recorded beside their step runs (`machineLaunchUses` with the compute launcher), read for `requirements`. */
  readonly otherUses: ReadonlyArray<ResourceUseRecords>;
}

/**
 * Organization wiring around `@jive-sh/workflow-platform`'s `workflowFunctions`: connects the organization's
 * `ConnectorInventory`, `resourceFunctionOf` call guard, provider registry, and person/team authorization, and adds
 * `bindingImmutableIds`, which the deploy reads each binding's immutable id through before it binds.
 */
export const workflowFunctions = (input: OrganizationWorkflowFunctionsInput, teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS) => {
  const { connectors, components } = input;
  const inventory = new ConnectorInventory({ ...connectors, components });
  const bindingImmutableIds = bindingImmutableIdsFunction({
    ...connectors,
    components,
    workflows: input.workflows,
    workerModelResources: input.workerModelResources,
  });
  const platform = platformWorkflowFunctions({
    ...WORKFLOW_FUNCTIONS_DEFAULTS,
    organization: connectors.organization,
    workerModelResources: input.workerModelResources,
    workflowNames: input.workflowNames,
    workflows: input.workflows,
    components,
    inventory,
    otherUses: input.otherUses,
    boundCalls: ORGANIZATION_BOUND_CALL_PROVIDERS,
    authorizePerson: authorizeWorkflowPerson(connectors.organization, teams),
    maybeEmitStepTelemetry: Option.some(
      createObservabilityStepTelemetryEmitter({
        organization: connectors.organization,
        installed: connectors.installed,
        components,
        connectorsModule: DEFAULT_CONNECTORS_MODULE,
      }),
    ),
    findResourceFunction: ({ connection, module, function: name, args }) =>
      resourceFunctionOf({
        findAddress: () => Promise.resolve(inventory.findAddress(connection)),
        components,
        module,
        function: name,
        args,
      }),
  });
  return { ...platform, bindingImmutableIds };
};

/** Organization wiring around `@jive-sh/workflow-platform`'s `workflowViewFunctions`. */
export const workflowViewFunctions = (
  input: {
    readonly organization: string;
    readonly workflows: ReadonlyArray<OrganizationWorkflow>;
    readonly components: Readonly<Record<string, object>>;
  },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
) =>
  platformWorkflowViewFunctions({
    ...WORKFLOW_VIEW_DEFAULTS,
    workflows: input.workflows,
    components: input.components,
    authorizePerson: authorizeWorkflowPerson(input.organization, teams),
  });

/** Organization wiring around `@jive-sh/workflow-platform`'s `proposalFunctions`. */
export const proposalFunctions = (input: { readonly organization: string }, teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS) =>
  platformProposalFunctions({
    authorizePerson: authorizeWorkflowPerson(input.organization, teams),
  });
