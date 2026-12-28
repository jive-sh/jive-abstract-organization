import { computeWorker, isModelAlternative, type BoundResource, type ResourceDeclaration } from "@jive-sh/workflow-platform";
import type { DocumentByName } from "convex/server";
import { ConvexError } from "convex/values";
import { Array, Equal, Option, pipe, Record, Result } from "effect";
import { validComputeInstance, validDigitalOceanShareId } from "../../src/shared/compute-instance";
import type { Connection, ConnectorGrant, ConnectorInventory } from "../connectors/inventory";
import { permissionsOf, resourcesOfStep, type WorkflowDeclarations } from "./declarations";
import { canonicalBindingId } from "./resource-call";
import { findNewest, StepRunUses, type ResourceUseRecords } from "./resource-uses";
import {
  workflowHolder,
  type Bindings,
  type EndedResourceUse,
  type Reads,
  type ResourceBinding,
  type ResourceDataModel,
  type ResourceRequirement,
  type ResourceRequirementWithUse,
  type UnboundResource,
  type Writes,
} from "./resources";

/** Convex limits a single array, including a complete connector grant replacement, to 8,192 entries. */
const MAX_CONNECTOR_GRANTS = 8192;

interface OfWorkflow {
  readonly workflow: string;
  readonly resource: string;
}
/** The resource a run may call, or why it may not, in words a step's record can keep. */
export type ResourceOfRun = { readonly status: "bound"; readonly bound: BoundResource } | { readonly status: "refused"; readonly reason: string };

const inWords = ({ provider, type }: Pick<ResourceDeclaration, "provider" | "type">): string => `${provider} ${type}`;
const isSameType = (one: Pick<ResourceDeclaration, "provider" | "type">, other: Pick<ResourceDeclaration, "provider" | "type">): boolean =>
  one.provider === other.provider && one.type === other.type;
const isComputeWorker = (declared: Pick<ResourceDeclaration, "provider" | "type">): boolean => isSameType(declared, computeWorker);
/** Whether a declaration mounts a filesystem, the one use that may be pinned to a share. */
const mountsFilesystem = (declared: ResourceDeclaration): boolean =>
  declared.provider === "compute" && declared.type === "filesystem" && permissionsOf(declared).includes("mount");
const refusal = (tag: string, message: string) => new ConvexError({ tag, message });

/**
 * Which resources the organization's workflows depend on, and what the organization bound each to. `declarations` is what
 * every installed workflow declares; `inventory` reads the organization's connections from its own connectors when a
 * binding is checked, so a connection made or ended since the deploy counts at once. Nothing here reads a table or a
 * connector for a workflow that depends on no resource.
 */
export class OrganizationResources {
  constructor(
    private readonly declarations: WorkflowDeclarations,
    private readonly inventory: ConnectorInventory,
    /** Where uses of the resources are recorded beside the workflows' own step runs, such as the compute launcher's machines. */
    private readonly otherUses: ReadonlyArray<ResourceUseRecords>,
  ) {}

  private async findBinding(ctx: Reads, { workflow, resource }: OfWorkflow): Promise<Option.Option<DocumentByName<ResourceDataModel, "resourceBindings">>> {
    const maybeRow = Option.fromNullOr(
      await ctx.db
        .query("resourceBindings")
        .withIndex("by_workflow_resource", (q) => q.eq("workflow", workflow).eq("resource", resource))
        .unique(),
    );
    return Option.map(maybeRow, (binding) => ({ ...binding, instance: canonicalBindingId(binding, binding.instance) }));
  }

  private async computeAvailable(
    ctx: Reads,
    { connection, type, instance }: Pick<BoundResource, "connection" | "type" | "instance">,
    permissions: ReadonlyArray<string>,
  ): Promise<boolean> {
    if (!validComputeInstance(type, instance) || (type === "worker" && !permissions.includes("run"))) return false;
    const maybeInstallation = Option.fromNullOr(await ctx.db.query("computePreparation").withIndex("by_creation_time").unique());
    const isInstalled = Option.exists(
      maybeInstallation,
      (prepared) =>
        connection.startsWith(`${prepared.mount}:`) &&
        Option.getOrElse(
          Option.map(Option.fromUndefinedOr(prepared.workerScopedPool), (pool) => (type === "worker" ? instance === pool : instance.startsWith(`${pool}/`))),
          () => true,
        ),
    );
    if (!isInstalled) return false;
    return Option.exists(await this.inventory.findComputeConnection(ctx, connection, type), (account) =>
      permissions.every((permission) => account.permissions.includes(permission)),
    );
  }

  /** What `resource` is bound to now, or why it counts as unbound. */
  private async resolve(ctx: Reads, input: OfWorkflow, declared: ResourceDeclaration): Promise<Result.Result<BoundResource, string>> {
    const maybeBinding = await this.findBinding(ctx, input);
    if (Option.isNone(maybeBinding)) return Result.fail("the organization bound it to nothing");
    const { connection, provider, type, instance } = maybeBinding.value;
    if (!isSameType(maybeBinding.value, declared))
      return Result.fail(`it is bound as a ${inWords(maybeBinding.value)}, and the workflow now declares a ${inWords(declared)}`);
    const maybeImmutableId = Option.fromUndefinedOr(maybeBinding.value.immutableId);
    const bound = { connection, provider, type, instance, ...Record.getSomes({ immutableId: maybeImmutableId }) };
    if (provider === "compute") {
      const maySupportPin = Option.exists(this.inventory.findAddress(connection), ({ connector }) => connector.identity.system === "digitalocean");
      if (Option.isSome(maybeImmutableId) && !maySupportPin) return Result.fail("the installed connector does not support the filesystem mount pin");
      return (await this.computeAvailable(ctx, bound, permissionsOf(declared)))
        ? Result.succeed(bound)
        : Result.fail("the compute resource is unavailable on the organization's connection");
    }
    return pipe(
      Result.fromOption(await this.inventory.findConnection(ctx, connection), () => `its connection ${connection} is no longer one of the organization's`),
      Result.filterOrFail(
        ({ types }) => types.some((one) => isSameType(one, declared)),
        ({ system }) => `its connection ${connection} (${system}) no longer provides a ${inWords(declared)}`,
      ),
      Result.map(() => bound),
    );
  }

  /** The requirements of an installed workflow and whether its local bindings still meet them. */
  async requirementsFor(ctx: Reads, workflow: string): Promise<Array<ResourceRequirement>> {
    const requirements: Array<ResourceRequirement> = [];
    for (const [name, declared] of Object.entries(this.declarations.resourcesOf(workflow))) {
      requirements.push(
        Result.match(await this.resolve(ctx, { workflow, resource: name }, declared), {
          onFailure: (reason): ResourceRequirement => ({ name, ...declared, status: "unbound", reason }),
          onSuccess: (binding): ResourceRequirement => ({ name, ...declared, status: "bound", binding }),
        }),
      );
    }
    return requirements;
  }

  /**
   * The requirements as a member reads them: each bound one with its latest ended use, from the workflow's step runs and
   * every other record of uses, whichever ended last. Only the app's read calls this, so starting work never pays for it.
   */
  async requirementsWithUse(ctx: Reads, workflow: string): Promise<Array<ResourceRequirementWithUse>> {
    const records = [new StepRunUses(this.declarations), ...this.otherUses];
    const read: Array<ResourceRequirementWithUse> = [];
    for (const one of await this.requirementsFor(ctx, workflow)) {
      if (one.status === "unbound") {
        read.push(one);
        continue;
      }
      const uses: Array<EndedResourceUse> = [];
      for (const record of records) uses.push(...Array.fromOption(await record.findLatest(ctx, { workflow, resource: one.name })));
      read.push({ ...one, use: Option.getOrElse(findNewest(uses), () => ({ status: "unused" as const })) });
    }
    return read;
  }

  /** The unbound resources of these workflows that they can't start without: a model one of whose alternatives will do isn't one. */
  private async unboundAmong(ctx: Reads, workflows: Iterable<string>): Promise<ReadonlyArray<UnboundResource>> {
    const unbound: Array<UnboundResource> = [];
    for (const workflow of workflows) {
      const local = this.declarations.workerResources(workflow);
      const maybeGraph = this.declarations.findGraph(workflow);
      for (const state of await this.requirementsFor(ctx, workflow)) {
        if (state.status === "bound" || local.includes(state.name) || Option.exists(maybeGraph, (graph) => isModelAlternative(graph, state.name))) continue;
        unbound.push({ workflow, resource: state.name, reason: state.reason });
      }
    }
    return unbound;
  }

  /** Every unbound resource of the organization's workflows. */
  unbound(ctx: Reads): Promise<ReadonlyArray<UnboundResource>> {
    return this.unboundAmong(ctx, this.declarations.names);
  }

  /** Why `workflow` cannot start with its current resource bindings, or none if it can. */
  async findUnboundReason(ctx: Reads, workflow: string): Promise<Option.Option<string>> {
    const unbound = await this.unboundAmong(ctx, [workflow]);
    const reasons = unbound.map((one) => `resource ${one.resource} of ${one.workflow} is unbound (${one.reason})`);
    return reasons.length === 0 ? Option.none() : Option.some(`${workflow} starts nothing: ${reasons.join("; ")}`);
  }

  /** Refuses to start anything in `workflow` while a resource it depends on is unbound, naming each. */
  async refuseUnbound(ctx: Reads, workflow: string): Promise<void> {
    const maybeReason = await this.findUnboundReason(ctx, workflow);
    if (Option.isSome(maybeReason)) throw refusal("ResourceUnbound", maybeReason.value);
  }

  /** What of these resources is bound, and to what. A model its own worker provides is bound to nothing. */
  async boundAmong(ctx: Reads, workflow: string, names: ReadonlyArray<string>): Promise<Bindings> {
    const local = this.declarations.workerResources(workflow);
    const bound: Array<readonly [string, BoundResource]> = [];
    for (const [resource, declared] of Object.entries(this.declarations.resourcesOf(workflow))) {
      if (!names.includes(resource) || local.includes(resource)) continue;
      const resolved = await this.resolve(ctx, { workflow, resource }, declared);
      if (Result.isSuccess(resolved)) bound.push([resource, resolved.success]);
    }
    return Object.fromEntries(bound);
  }

  /** The bound resources a step's access names, or none for a step that names none. */
  async findBoundOfStep(ctx: Reads, { workflow, step }: { readonly workflow: string; readonly step: string }): Promise<Option.Option<Bindings>> {
    const names = Option.getOrElse(Option.map(this.declarations.findStep(workflow, step), resourcesOfStep), () => []);
    return names.length === 0 ? Option.none() : Option.some(await this.boundAmong(ctx, workflow, names));
  }

  private declared({ workflow, resource }: OfWorkflow): ResourceDeclaration {
    if (Option.isNone(this.declarations.findInstalled(workflow)))
      throw refusal("WorkflowNotRegistered", `workflow ${workflow} is not installed in this organization`);
    return Option.getOrThrowWith(this.declarations.findResource(workflow, resource), () =>
      refusal("ResourceNotDeclared", `${workflow} declares no resource ${resource}`),
    );
  }

  /** The bindings of a workflow on one connection that still are what it declares, each with its declaration. */
  private async boundOn(ctx: Reads, { workflow, connection }: { readonly workflow: string; readonly connection: string }) {
    const local = this.declarations.workerResources(workflow);
    const found = [];
    for (const [resource, declared] of Object.entries(this.declarations.resourcesOf(workflow))) {
      if (local.includes(resource)) continue;
      const maybeBinding = Option.filter(
        await this.findBinding(ctx, { workflow, resource }),
        (binding) => binding.connection === connection && isSameType(binding, declared),
      );
      if (Option.isSome(maybeBinding)) found.push({ declared, binding: maybeBinding.value });
    }
    return found;
  }

  /** Refuses to replace grants a machine of the workflow still runs on, started before machines kept a receipt. */
  private async refuseLegacyMachines(ctx: Writes, { workflow, connection }: { readonly workflow: string; readonly connection: string }): Promise<void> {
    const maybeAddress = this.inventory.findAddress(connection);
    let remaining = MAX_CONNECTOR_GRANTS;
    for (const state of ["starting", "running"] as const) {
      const live = await ctx.db
        .query("computeLaunches")
        .withIndex("by_workflow_state", (q) => q.eq("workflow", workflow).eq("state", state))
        .take(remaining + 1);
      if (live.length > remaining) throw new Error("Too many live machines to replace grants safely");
      remaining -= live.length;
      const isLegacy = live.some(
        (row) =>
          row.holder === workflowHolder(workflow) &&
          Option.isNone(Option.fromUndefinedOr(row.receipt)) &&
          Option.exists(
            maybeAddress,
            ({ connector, componentConnection }) =>
              row.connection === componentConnection &&
              Option.getOrElse(
                Option.map(Option.fromUndefinedOr(row.assignment), ({ mount }) => mount === connector.mount),
                () => true,
              ),
          ),
      );
      // A legacy worker has no creator receipt. The old installation must finish its cleanup before cutover.
      if (isLegacy) throw refusal("ComputeDrainRequired", "Drain legacy workers before replacing their grants.");
    }
  }

  /** Apply only the declared permissions, on exactly the instances bound to this connection. */
  private async regrant(
    ctx: Writes,
    input: { readonly workflow: string; readonly connection: string },
    maybeChecked: Option.Option<Connection>,
  ): Promise<void> {
    if (Option.isNone(this.inventory.findAddress(input.connection))) return;
    const maybeAccount = Option.isSome(maybeChecked) ? maybeChecked : await this.inventory.findConnection(ctx, input.connection);
    if (Option.isNone(maybeAccount)) return;
    const { system, types } = maybeAccount.value;
    const grants: Array<ConnectorGrant> = [];
    const pins = new Map<string, Option.Option<string>>();
    for (const { declared, binding } of await this.boundOn(ctx, input)) {
      const { instance, connection, provider } = binding;
      const permissions = permissionsOf(declared);
      const maybePin = Option.filter(Option.fromUndefinedOr(binding.immutableId), () => mountsFilesystem(declared));
      if (mountsFilesystem(declared)) {
        if (Option.isSome(maybePin) && system !== "digitalocean")
          throw refusal("ResourcePinInvalid", "The installed connector does not support the filesystem mount pin.");
        // The connector combines matching grants. A second grant must authorize the same share.
        if (Option.exists(Option.fromUndefinedOr(pins.get(instance)), (maybeOther) => !Equal.equals(maybeOther, maybePin))) {
          throw refusal("ResourcePinConflict", `Mount bindings for ${instance} on ${connection} must agree on the immutable share ID.`);
        }
        pins.set(instance, maybePin);
      }
      if (provider === "compute" && !(await this.computeAvailable(ctx, binding, permissions))) continue;
      grants.push(
        ...permissions.map((permission) => ({
          resourceType: declared.type,
          instance,
          permission,
          maybeImmutableId: Option.filter(maybePin, () => permission === "mount"),
        })),
      );
    }
    if (grants.length > MAX_CONNECTOR_GRANTS) throw new Error("Too many connector grants to replace safely");
    if (types.some(isComputeWorker)) await this.refuseLegacyMachines(ctx, input);
    await this.inventory.allow(ctx, { connection: input.connection, holder: workflowHolder(input.workflow), grants });
  }

  /** A removed declaration has no bind call at deploy. Revoke its stale grants as part of registration. */
  async reconcileComputeBindings(ctx: Writes, workflow: string): Promise<void> {
    const bindings = await ctx.db
      .query("resourceBindings")
      .withIndex("by_provider_workflow", (q) => q.eq("provider", "compute").eq("workflow", workflow))
      .take(512);
    const connections = new Set(bindings.map(({ connection }) => connection));
    for (const connection of connections) await this.regrant(ctx, { workflow, connection }, Option.none());
  }

  /**
   * Binds a declared resource to one resource of one of the organization's connections, replacing what it was bound to,
   * and grants the workflow the declared permissions on it at the connector, in the same transaction: the organization's
   * binding is its consent to the workflow using that resource. The grant on a connection it was bound to before is
   * taken away. A permission the connector doesn't have refuses the binding.
   */
  async bind(ctx: Writes, input: ResourceBinding): Promise<void> {
    const { workflow, resource, connection, instance } = input;
    const declared = this.declared(input);
    if (this.declarations.workerResources(workflow).includes(resource))
      throw refusal("ResourceTypeMismatch", "Worker-provided models cannot be bound to a connector.");
    const what = `resource ${resource} of ${workflow}`;
    const account = Option.getOrThrowWith(await this.inventory.findConnection(ctx, connection), () =>
      refusal("ConnectionNotTheOrganizations", `${what} can't be bound: ${connection} is not one of the organization's connections`),
    );
    if (!account.types.some((one) => isSameType(one, declared))) {
      const provides = account.types.length === 0 ? "nothing" : account.types.map(inWords).join(", ");
      throw refusal("ResourceTypeMismatch", `${what} is a ${inWords(declared)}, and ${connection} (${account.system}) provides ${provides}`);
    }
    if (instance.trim() === "" || instance === "*") {
      throw refusal("ResourceInstanceInvalid", `${what} is bound to one resource, named by its id, never to ${instance === "*" ? "every one" : "none"}`);
    }
    const maybeImmutableId = Option.fromUndefinedOr(input.immutableId);
    const mayPin = account.system === "digitalocean" && mountsFilesystem(declared);
    if (Option.exists(maybeImmutableId, (id) => !mayPin || !validDigitalOceanShareId(id))) {
      throw refusal("ResourcePinInvalid", `${what} can pin only a declared DigitalOcean filesystem mount to a share UUID.`);
    }
    if (declared.provider === "compute" && !(await this.computeAvailable(ctx, { connection, type: declared.type, instance }, permissionsOf(declared)))) {
      throw refusal("ResourceInstanceInvalid", "The compute resource is unavailable on this connection.");
    }
    const row = {
      workflow,
      resource,
      connection,
      instance: canonicalBindingId(declared, instance),
      provider: declared.provider,
      type: declared.type,
      ...Record.getSomes({ immutableId: maybeImmutableId }),
    };
    const maybeExisting = await this.findBinding(ctx, input);
    await Option.match(maybeExisting, { onNone: () => ctx.db.insert("resourceBindings", row), onSome: ({ _id }) => ctx.db.replace(_id, row) });
    await this.regrant(ctx, { workflow, connection }, Option.some(account));
    const maybeLeft = Option.filter(maybeExisting, (existing) => existing.connection !== connection);
    if (Option.isSome(maybeLeft)) await this.regrant(ctx, { workflow, connection: maybeLeft.value.connection }, Option.none());
  }

  /**
   * Points every binding on `from` at `to` instead, the connection `from` moved to when the organization replaced its
   * connector (`connectionMoveFunctions`), as `bind` does: the workflow's grants follow it to `to` and leave `from`. A
   * binding whose workflow no longer declares it keeps nothing to grant, so only its connection changes.
   */
  async moveBindings(ctx: Writes, { from, to }: { readonly from: string; readonly to: string }): Promise<number> {
    if (from === to) return 0;
    let moved = 0;
    for (;;) {
      const bindings = await ctx.db
        .query("resourceBindings")
        .withIndex("by_connection", (q) => q.eq("connection", from))
        .take(256);
      if (bindings.length === 0) break;
      for (const binding of bindings) {
        const { _id, workflow, resource, instance, provider } = binding;
        if (Option.exists(this.declarations.findResource(workflow, resource), (declared) => isSameType(declared, binding))) {
          await this.bind(ctx, {
            workflow,
            resource,
            connection: to,
            instance,
            ...Record.getSomes({ immutableId: Option.fromUndefinedOr(binding.immutableId) }),
          });
          continue;
        }
        await ctx.db.patch(_id, { connection: to });
        if (provider === "compute") await this.regrant(ctx, { workflow, connection: from }, Option.none());
      }
      moved += bindings.length;
    }
    return moved;
  }

  /** Takes a binding away, declared still or not, so one left from a removed declaration can go too, and the grant it made. */
  async unbind(ctx: Writes, input: OfWorkflow): Promise<void> {
    const maybeExisting = await this.findBinding(ctx, input);
    if (Option.isNone(maybeExisting)) return;
    const { _id, connection } = maybeExisting.value;
    await ctx.db.delete(_id);
    await this.regrant(ctx, { workflow: input.workflow, connection }, Option.none());
  }

  /**
   * The connection and instance a run of `step` reaches `resource` on: refused unless the step's access lists it and the
   * organization bound it. Answers why otherwise, in words a step's record can keep.
   */
  async ofRun(ctx: Reads, { workflow, step, resource }: OfWorkflow & { readonly step: string }): Promise<ResourceOfRun> {
    const refused = (reason: string): ResourceOfRun => ({ status: "refused", reason });
    if (this.declarations.workerResources(workflow).includes(resource)) return refused("A worker-provided model has no connector operations.");
    const maybeStep = this.declarations.findStep(workflow, step);
    if (Option.isNone(maybeStep)) return refused(`${workflow} has no step ${step} on this organization's server`);
    if (!resourcesOfStep(maybeStep.value).includes(resource))
      return refused(`step ${step} of ${workflow} does not list the resource ${resource} in its access`);
    const maybeDeclared = this.declarations.findResource(workflow, resource);
    if (Option.isNone(maybeDeclared)) return refused(`${workflow} declares no resource ${resource}`);
    if (isComputeWorker(maybeDeclared.value)) return refused(`${resource} is the machines the step runs on, which have no functions to call`);
    return Result.match(await this.resolve(ctx, { workflow, resource }, maybeDeclared.value), {
      onFailure: (reason) => refused(`resource ${resource} of ${workflow} is unbound: ${reason}`),
      onSuccess: (bound): ResourceOfRun => ({ status: "bound", bound }),
    });
  }
}
