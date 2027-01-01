import {
  WORKFLOW_FUNCTIONS_DEFAULTS,
  WORKFLOW_VIEW_DEFAULTS,
  WorkflowDeclarations,
  installedWorkflowsOf,
  permissionsOf,
  proposalFunctions as platformProposalFunctions,
  workflowFunctions as platformWorkflowFunctions,
  workflowViewFunctions as platformWorkflowViewFunctions,
  type BoundResource,
  type OrganizationWorkflow,
  type ResourceUseRecords,
  type WorkerModelResources,
} from "@jive-sh/workflow-platform";
import { internalActionGeneric, makeFunctionReference, type ActionBuilder, type DefaultFunctionArgs, type GenericDataModel } from "convex/server";
import { v } from "convex/values";
import { Option, Predicate, Record, Result, Schema } from "effect";
import {
  ORGANIZATION_AUTHZ_DEFAULTS,
  callerOwnerTargetOf,
  effectiveAuthzPolicy,
  evaluateWorkflowGrantChecks,
  extractPermissionChecks,
  readConnectionEnabledResources,
  resolveConnectorSchemaAction,
  type OrganizationAuthzSettings,
} from "../connectors/authorization";
import { DEFAULT_CONNECTORS_MODULE } from "../connectors/cli-tables";
import { ConnectorInventory, type InstalledConnector } from "../connectors/inventory";
import { resourceFunctionOf } from "../connectors/resource-function";
import { TEAM_AUTH_DEFAULTS, type TeamAuthSettings } from "../teams/index";
import { TWO_FACTOR_DEFAULTS, enforceResolvedActionTwoFactor, hasAgentTwoFactorRuleForModule, type TwoFactorSettings } from "../two-factor/index";
import { bindingImmutableIdsFunction } from "./binding-immutable-ids";
import { authorizeWorkflowPerson } from "./person";
import { ORGANIZATION_BOUND_CALL_PROVIDERS, findBoundArguments } from "./resource-call";
import { createObservabilityStepTelemetryEmitter } from "./telemetry";

const internalAction: ActionBuilder<GenericDataModel, "internal"> = internalActionGeneric;

const BoundResourceOfRunSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("bound"),
    bound: Schema.Struct({
      connection: Schema.String,
      provider: Schema.String,
      type: Schema.String,
      instance: Schema.String,
      immutableId: Schema.OptionFromOptionalKey(Schema.String),
    }),
    modelInstance: Schema.OptionFromOptionalKey(Schema.String),
    model: Schema.OptionFromOptionalKey(Schema.String),
  }),
  Schema.Struct({
    status: Schema.Literal("refused"),
    reason: Schema.String,
  }),
]);

/** A step reads the one filesystem it is bound to, and calls no other function of a compute connector. */
const mayReachCompute = (
  bound: Pick<BoundResource, "type" | "instance" | "immutableId">,
  call: { readonly module: string; readonly function: string; readonly args: unknown },
): boolean =>
  bound.type === "filesystem" &&
  call.module === "filesystems" &&
  call.function === "get" &&
  !(
    Predicate.isObject(call.args) &&
    Predicate.hasProperty(call.args, "id") &&
    Option.exists(Option.fromUndefinedOr(call.args["id"]), (id) => id !== bound.instance && !Option.contains(Option.fromUndefinedOr(bound.immutableId), id))
  );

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
 * `ConnectorInventory`, `resourceFunctionOf` call guard, provider registry, person/team authorization, in-code
 * workflow grant evaluation with immutable-ID resolution (zero connector `caller`), optional declarative 2FA
 * enforcement for agent resource calls, and `bindingImmutableIds`.
 */
export const workflowFunctions = (
  input: OrganizationWorkflowFunctionsInput,
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
  twoFactor: TwoFactorSettings = TWO_FACTOR_DEFAULTS,
  authz: OrganizationAuthzSettings = ORGANIZATION_AUTHZ_DEFAULTS,
) => {
  const { connectors, components } = input;
  const inventory = new ConnectorInventory({ ...connectors, components });
  const declarations = new WorkflowDeclarations(installedWorkflowsOf({ workflows: input.workflows, components }).byName, input.workerModelResources);
  const maybeAuthzPolicy = effectiveAuthzPolicy(connectors.organization, {
    ...authz,
    maybeTeams: Option.orElse(authz.maybeTeams, () => teams.maybeTeams),
    teamsModule: Option.isSome(authz.maybeTeams) ? authz.teamsModule : teams.teamsModule,
  });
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
      const isGenerating = asked.module === "inference" && asked.function === "generate";
      const rawRun = await ctx.runQuery(resourceOfRunRef, {
        workflow: asked.workflow,
        step: asked.step,
        resource: asked.resource,
        ...(isGenerating ? { generation: true } : {}),
        ...Record.getSomes({ run: maybeRun }),
      });
      const maybeRunResult = Schema.decodeUnknownOption(BoundResourceOfRunSchema)(rawRun);
      if (Option.isNone(maybeRunResult)) {
        return { status: "refused" as const, reason: "The workflow run resource could not be verified." };
      }
      if (maybeRunResult.value.status === "refused") return maybeRunResult.value;

      const { bound: rawBound, modelInstance: maybeModelInstance, model: maybeModel } = maybeRunResult.value;
      const bound: BoundResource = {
        connection: rawBound.connection,
        provider: rawBound.provider,
        type: rawBound.type,
        instance: rawBound.instance,
        ...Record.getSomes({ immutableId: rawBound.immutableId }),
      };
      if (bound.provider === "compute" && !mayReachCompute(bound, { module: asked.module, function: asked.function, args: asked.args })) {
        return { status: "refused" as const, reason: "A step can read only its bound filesystem." };
      }
      const target = await resourceFunctionOf({
        findAddress: () => Promise.resolve(inventory.findAddress(bound.connection)),
        components,
        module: asked.module,
        function: asked.function,
        args: asked.args,
      });
      if (target.status === "refused") return target;
      const { connector, componentConnection } = target.address;

      const maybeDeclared = Option.filter(
        declarations.findResource(asked.workflow, asked.resource),
        ({ provider, type }) => provider === bound.provider && type === bound.type,
      );
      if (Option.isNone(maybeDeclared)) {
        return { status: "refused" as const, reason: "The resource declaration changed." };
      }

      const maybeOwn = findBoundArguments({
        binding: bound,
        permissions: permissionsOf(maybeDeclared.value),
        module: asked.module,
        operation: asked.function,
        args: target.args,
        maybeModelInstance,
        maybeModel,
      });

      const maybeSchema = await resolveConnectorSchemaAction(ctx, components, {
        connectorMount: connector.mount,
        module: asked.module,
      });
      if (Option.isNone(maybeSchema)) {
        return { status: "refused" as const, reason: "The requested operation is outside this resource binding." };
      }
      if (callerOwnerTargetOf(maybeSchema.value, asked.function) !== "none") {
        return { status: "refused" as const, reason: "Operations that take an owner must be called directly by a signed-in person or cloud machine." };
      }

      let outgoingArgs: Readonly<Record<string, unknown>>;
      if (Option.isSome(maybeOwn)) {
        outgoingArgs = maybeOwn.value;
      } else if (Option.isSome(maybeAuthzPolicy)) {
        // Fallback to declarative `workflowGrants` (e.g. wildcard `dependencyUpdates` repository/pullRequest grants).
        const parsedChecks = extractPermissionChecks(maybeSchema.value, asked.function, target.args);
        if (Result.isFailure(parsedChecks)) {
          return { status: "refused" as const, reason: "The requested operation is outside this resource binding." };
        }
        const maybeEnabledResources = await readConnectionEnabledResources(ctx, components, {
          organization: connectors.organization,
          connectorMount: connector.mount,
          componentConnection,
        });
        const decision = evaluateWorkflowGrantChecks({
          policy: maybeAuthzPolicy.value,
          workflow: asked.workflow,
          connectorMount: connector.mount,
          checks: parsedChecks.success,
          args: target.args,
          maybeEnabledResources,
        });
        if (decision.status === "refused") {
          return { status: "refused" as const, reason: "The requested operation is outside this resource binding." };
        }
        outgoingArgs = decision.resolvedArgs;
      } else {
        return { status: "refused" as const, reason: "The requested operation is outside this resource binding." };
      }

      const maybeApprovalId = Option.fromUndefinedOr(asked.twoFactorApprovalId);
      if (
        Option.isSome(maybeApprovalId) ||
        (Option.isSome(maybeTwoFactorPolicy) && hasAgentTwoFactorRuleForModule(maybeTwoFactorPolicy.value, asked.module, asked.function))
      ) {
        const gate = await enforceResolvedActionTwoFactor(ctx, {
          settings: twoFactor,
          components,
          actor: "agent",
          requestedBy: `workflow:${asked.workflow}`,
          connectorMount: connector.mount,
          maybeConnectionId: Option.some(`${connector.mount}:${componentConnection}`),
          module: asked.module,
          functionName: asked.function,
          instance: bound.instance,
          actionArgs: outgoingArgs,
          maybeSubmittedActionArgs: Option.none(),
          maybeProvider: Option.some(bound.provider),
          maybeResourceType: Option.some(bound.type),
          maybeDeviceId: Option.none(),
          maybeDeviceName: Option.none(),
          maybeWorkflow: Option.some(asked.workflow),
          maybeStep: Option.some(asked.step),
          maybeRun,
          maybeApprovalId,
        });
        if (gate.status === "two_factor_required") return gate.response;
        if (gate.status === "refused") return { status: "refused" as const, reason: gate.reason };
      }

      return await ctx.runAction(target.reference, {
        ...outgoingArgs,
        connection: componentConnection,
        organization: connectors.organization,
      });
    },
  });

  return { ...platform, callResource, bindingImmutableIds };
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
