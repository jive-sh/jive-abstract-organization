import { computeLauncherFunctions as platformFunctions, type ComputeLauncherInput, type WorkerCapability } from "@jive-sh/workflow-platform";
import { Option, Predicate, Record } from "effect";
import { findSigningKey, ownIssuerOfServer, signWorkerToken } from "../worker-access/organization-tokens";
import { permissionsOf, resourcesOfStep } from "../workflows/declarations";
import { workflowInstallation, type WorkflowInstallation } from "../workflows/installation";
import { workflowHolder } from "../workflows/resources";
import { readSpendingLimit } from "../workflows/spending-limit";
import { prepareCompute, requireActiveCompute } from "./prepare";

interface ComputeInstallation extends Pick<
  ComputeLauncherInput,
  "module" | "mount" | "workerModule" | "workerScopedPool" | "workflows" | "components" | "organization"
> {
  readonly connectors: WorkflowInstallation["connectors"];
}
type Capabilities = ComputeLauncherInput["resources"];

/** Convex types an app's `components` loosely. The one under a compute connector's mount has the functions its provider names. */
const isComputeConnector = (component: object): component is Pick<WorkerCapability, "workers"> => Predicate.isNotNullish(component);

/** The app supplies its own installed components, live bindings and token issuer. Only the platform schedules work. */
export const computeLauncherFunctions = (input: ComputeInstallation) => {
  const { organization, connectors, workflows, mount, components, module, workerModule } = input;
  if (organization === "" || connectors.organization !== organization || connectors.installed.filter((one) => one.mount === mount).length !== 1) {
    throw new Error("Compute requires one installed connector of this organization");
  }
  const scope = { organization, mount, maybeWorkerScopedPool: Option.fromUndefinedOr(input.workerScopedPool) };
  const { declarations, resources, models } = workflowInstallation({
    components,
    connectors,
    workflows,
    workflowNames: workflows.map(({ name }) => name),
    workerModelResources: {},
    otherUses: [],
  });

  /** What a machine's worker may be given: the compute connector's bound functions, as the workflow, while its step still declares and is bound to them. */
  const findWorkerCapability = async (...[ctx, request]: Parameters<Capabilities["workerCapability"]>): Promise<Option.Option<WorkerCapability>> => {
    await requireActiveCompute(ctx.db, scope);
    const { workflow, step, resource, binding, permission } = request;
    const isDeclared =
      Option.exists(
        declarations.findStep(workflow, step),
        (one) => Option.isSome(Option.fromUndefinedOr(one.machine)) && resourcesOfStep(one).includes(resource),
      ) &&
      Option.exists(
        declarations.findResource(workflow, resource),
        (declared) => declared.provider === "compute" && declared.type === "worker" && permissionsOf(declared).includes(permission),
      );
    if (permission !== "run" || !isDeclared) return Option.none();
    const maybeCurrent = Option.flatMap(await resources.findBoundOfStep(ctx, { workflow, step }), (bound) => Record.get(bound, resource));
    const isBoundStill = Option.exists(
      maybeCurrent,
      ({ provider, type, connection, instance }) =>
        connection.startsWith(`${mount}:`) &&
        provider === binding.provider &&
        type === binding.type &&
        connection === binding.connection &&
        instance === binding.instance,
    );
    if (!isBoundStill) return Option.none();
    return Option.map(Option.filter(Option.fromNullishOr(components[mount]), isComputeConnector), ({ workers: { createBound, getBound, removeBound } }) => ({
      caller: { organization, holder: workflowHolder(workflow) },
      workers: { createBound, getBound, removeBound },
    }));
  };

  const platform = platformFunctions({
    organization,
    mount,
    workflows,
    module,
    workerModule,
    components,
    ...Record.getSomes({ workerScopedPool: scope.maybeWorkerScopedPool }),
    resources: {
      requirementsFor: async (ctx, workflow) => {
        await requireActiveCompute(ctx.db, scope);
        return await resources.requirementsFor(ctx, workflow);
      },
      firstAvailableModel: (ctx, workflow, names, bound) => models.findAvailableModel(ctx, workflow, names, bound).then(Option.getOrNull),
      modelChoiceAvailable: async (ctx, workflow, group, bound) => Option.isSome(await models.selectModel(ctx, workflow, group, bound, Option.none())),
      workerCapability: (...asked) => findWorkerCapability(...asked).then(Option.getOrNull),
    },
    readSpendingLimit,
    organizationIssuer: () => {
      const maybeIssuer = ownIssuerOfServer();
      if (Option.isNone(maybeIssuer)) return;
      return maybeIssuer.value;
    },
    signingKey: () => {
      const maybeSigningKey = findSigningKey();
      if (Option.isNone(maybeSigningKey)) return;
      return maybeSigningKey.value;
    },
    signWorkerToken: (asked) => {
      const { signingKey: _signingKey, ...token } = asked;
      return signWorkerToken({ ...token, maybeSigningKey: Option.fromUndefinedOr(asked.signingKey) });
    },
  });
  return { ...platform, prepare: prepareCompute({ ...scope, components, module }) };
};
