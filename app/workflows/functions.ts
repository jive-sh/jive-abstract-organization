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
import { internalActionGeneric, makeFunctionReference, type ActionBuilder, type DefaultFunctionArgs, type GenericDataModel } from "convex/server";
import { v } from "convex/values";
import { Option, Record, Schema } from "effect";
import { DEFAULT_CONNECTORS_MODULE } from "../connectors/cli-tables";
import { ConnectorInventory, type InstalledConnector } from "../connectors/inventory";
import { resourceFunctionOf } from "../connectors/resource-function";
import { TEAM_AUTH_DEFAULTS, type TeamAuthSettings } from "../teams/index";
import { TWO_FACTOR_DEFAULTS, enforceResolvedActionTwoFactor, hasAgentTwoFactorRuleForModule, type TwoFactorSettings } from "../two-factor/index";
import { bindingImmutableIdsFunction } from "./binding-immutable-ids";
import { authorizeWorkflowPerson } from "./person";
import { ORGANIZATION_BOUND_CALL_PROVIDERS } from "./resource-call";
import { createObservabilityStepTelemetryEmitter } from "./telemetry";

const internalAction: ActionBuilder<GenericDataModel, "internal"> = internalActionGeneric;

const BoundResourceOfRunSchema = Schema.Struct({
  status: Schema.Literal("bound"),
  bound: Schema.Struct({
    connection: Schema.String,
    provider: Schema.String,
    type: Schema.String,
    instance: Schema.String,
  }),
});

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
 * `ConnectorInventory`, `resourceFunctionOf` call guard, provider registry, person/team authorization, optional
 * declarative 2FA enforcement for agent resource calls, and `bindingImmutableIds`.
 */
export const workflowFunctions = (
  input: OrganizationWorkflowFunctionsInput,
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
  twoFactor: TwoFactorSettings = TWO_FACTOR_DEFAULTS,
) => {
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

  const maybeTwoFactorPolicy = twoFactor.maybeTwoFactor;
  const resourceOfRunRef = makeFunctionReference<"query", DefaultFunctionArgs, unknown>("workflows:resourceOfRun");
  const platformCallResourceRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>("workflows:_platformCallResource");

  const callResource = internalAction({
    args: {
      workflow: v.string(),
      step: v.string(),
      run: v.optional(v.string()),
      resource: v.string(),
      module: v.string(),
      function: v.string(),
      args: v.optional(v.any()),
      twoFactorApprovalId: v.optional(v.string()),
    },
    handler: async (ctx, asked): Promise<unknown> => {
      const maybeRun = Option.fromUndefinedOr(asked.run);
      if (Option.isSome(maybeTwoFactorPolicy) && hasAgentTwoFactorRuleForModule(maybeTwoFactorPolicy.value, asked.module, asked.function)) {
        if (Option.isNone(maybeRun)) {
          return { status: "refused" as const, reason: "Two-factor policy requires a bound workflow run resource before calling this action." };
        }
        const rawBound = await ctx.runQuery(resourceOfRunRef, {
          workflow: asked.workflow,
          step: asked.step,
          run: maybeRun.value,
          resource: asked.resource,
        });
        const maybeBound = Schema.decodeUnknownOption(BoundResourceOfRunSchema)(rawBound);
        if (Option.isNone(maybeBound)) {
          return { status: "refused" as const, reason: "Two-factor policy requires a bound workflow run resource before calling this action." };
        }
        const { bound } = maybeBound.value;
        const maybeAddress = inventory.findAddress(bound.connection);
        if (Option.isNone(maybeAddress)) {
          return { status: "refused" as const, reason: "Two-factor policy requires a bound workflow run resource before calling this action." };
        }
        const gate = await enforceResolvedActionTwoFactor(ctx, {
          settings: twoFactor,
          components,
          actor: "agent",
          requestedBy: `workflow:${asked.workflow}`,
          connectorMount: maybeAddress.value.connector.mount,
          module: asked.module,
          functionName: asked.function,
          instance: bound.instance,
          actionArgs: asked.args,
          maybeProvider: Option.some(bound.provider),
          maybeResourceType: Option.some(bound.type),
          maybeDeviceId: Option.none(),
          maybeDeviceName: Option.none(),
          maybeWorkflow: Option.some(asked.workflow),
          maybeStep: Option.some(asked.step),
          maybeRun,
          maybeApprovalId: Option.fromUndefinedOr(asked.twoFactorApprovalId),
        });
        if (gate.status === "two_factor_required") return gate.response;
        if (gate.status === "refused") return { status: "refused" as const, reason: gate.reason };
      }
      return await ctx.runAction(platformCallResourceRef, {
        workflow: asked.workflow,
        step: asked.step,
        ...Record.getSomes({ run: maybeRun }),
        resource: asked.resource,
        module: asked.module,
        function: asked.function,
        ...Record.getSomes({ args: Option.fromUndefinedOr(asked.args) }),
      });
    },
  });

  return { ...platform, callResource, _platformCallResource: platform.callResource, bindingImmutableIds };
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
