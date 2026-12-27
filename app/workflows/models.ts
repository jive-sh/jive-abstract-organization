import {
  activityModelGroups,
  firstAvailableModel,
  type ActivityModelBinding,
  type BoundResource,
  type ModelChoice,
  type SelectedModel,
} from "@jive-sh/workflow-platform";
import type { GenericId } from "convex/values";
import { Array, Option, Record } from "effect";
import { NO_WINDOWS, type ConnectorInventory } from "../connectors/inventory";
import { findGroup, permissionsOf, resourcesOfStep, type WorkflowDeclarations } from "./declarations";
import { groupsOf, type Group, type ModelReport } from "./model-offers";
import { workflowHolder, type Bindings, type Reads } from "./resources";

/** One account of one connector, as a run reserves it. A worker's own models count as accounts of that worker. */
interface Account {
  readonly connection: string;
  readonly instance: string;
}
/** An account no live run holds, and the claim an ended run left on it, which the next one replaces. */
interface Slot extends Account {
  readonly maybePrevious: Option.Option<GenericId<"modelRunClaims">>;
}
/** The model a run may take: the resource and binding that reach it, its free account, and which model that is where the step's group names it. */
export interface FreeModel extends Slot {
  readonly resource: string;
  readonly binding: BoundResource;
  readonly maybeChoice: Option.Option<SelectedModel>;
}
interface Reading {
  readonly binding: BoundResource;
  readonly maybeSlot: Option.Option<Slot>;
  /** What the platform is told of the model. */
  readonly shown: ActivityModelBinding;
}

type Windows = NonNullable<ActivityModelBinding["windows"]>;
/** What is said of a model's allowance: null where nobody said it. */
const allowanceOf = (maybeWindows: Option.Option<Windows>): Pick<ActivityModelBinding, "windows"> =>
  Option.match(maybeWindows, { onNone: () => NO_WINDOWS, onSome: (windows) => ({ windows }) });
/** The lookup the platform asks for each choice of a group. It answers nothing for a model without a reading. */
const shownModel = (findModel: (choice: ModelChoice) => Option.Option<Reading>) => (choice: ModelChoice) => {
  const maybeReading = findModel(choice);
  if (Option.isNone(maybeReading)) return;
  return maybeReading.value.shown;
};

export const isGeneration = ({ provider, type }: Pick<BoundResource, "provider" | "type">): boolean =>
  provider === "agentic" && type === "generative-inference";
export const isClassifier = ({ provider, type }: Pick<BoundResource, "provider" | "type">): boolean => provider === "classifier" && type === "classifier";
const keyOf = ({ resource, model }: ModelChoice): string => JSON.stringify([resource, model]);

/**
 * Which model a step's run may use now. A step lists its models in order, and takes the first whose account no other
 * run holds and whose connector says it has room. A workflow's own worker may offer models of its own in its report.
 */
export class OrganizationModels {
  constructor(
    private readonly declarations: WorkflowDeclarations,
    private readonly inventory: ConnectorInventory,
  ) {}

  async findModelOfRun(ctx: Reads, workflow: string, run: string) {
    return Option.fromNullOr(
      await ctx.db
        .query("modelRunClaims")
        .withIndex("by_workflow_run", (q) => q.eq("workflow", workflow).eq("run", run))
        .unique(),
    );
  }

  /** The account index serializes competing claims across workflows. Only a live lease holds its slot. */
  private async findSlot(ctx: Reads, { connection, instance }: Account): Promise<Option.Option<Slot>> {
    const maybeClaim = Option.fromNullOr(
      await ctx.db
        .query("modelRunClaims")
        .withIndex("by_account", (q) => q.eq("connection", connection).eq("instance", instance))
        .unique(),
    );
    const maybeHeld = Option.flatMap(maybeClaim, ({ workflow, run }) =>
      Option.map(this.declarations.findInstalled(workflow), ({ component }) => ({ component, run })),
    );
    if (Option.isSome(maybeHeld)) {
      const { component, run } = maybeHeld.value;
      const maybeRun = Option.fromNullOr(await ctx.runQuery(component.worker.runOf, { run }));
      if (Option.exists(maybeRun, ({ status }) => status === "running")) return Option.none();
    }
    return Option.some({ connection, instance, maybePrevious: Option.map(maybeClaim, ({ _id }) => _id) });
  }

  /** Legacy generation steps select an installed instance without an exact model declaration. */
  async findAvailableModel(ctx: Reads, workflow: string, names: ReadonlyArray<string>, bound: Bindings): Promise<Option.Option<FreeModel>> {
    for (const resource of names) {
      const maybeBinding = Record.get(bound, resource);
      if (Option.isNone(maybeBinding)) continue;
      const binding = maybeBinding.value;
      const maybeSlot = await this.findSlot(ctx, binding);
      if (Option.isSome(maybeSlot) && (await this.inventory.inferenceAvailable(ctx, binding, workflowHolder(workflow)))) {
        return Option.some({ resource, binding, ...maybeSlot.value, maybeChoice: Option.none() });
      }
    }
    return Option.none();
  }

  private permits(workflow: string, { kind }: Group, { resource, model }: ModelChoice, binding: BoundResource): boolean {
    return Option.exists(
      this.declarations.findResource(workflow, resource),
      (declared) =>
        declared.provider === binding.provider &&
        declared.type === binding.type &&
        (kind === "agent"
          ? isGeneration(binding) && permissionsOf(declared).includes("generate")
          : isClassifier(binding) && permissionsOf(declared).includes("classify") && binding.instance === model),
    );
  }

  /** An existing run checks its own model without competing against its own reservation. */
  async stillAvailable(ctx: Reads, workflow: string, group: Group, choice: SelectedModel, binding: BoundResource): Promise<boolean> {
    if (!group.choices.some((one) => keyOf(one) === keyOf(choice)) || !this.permits(workflow, group, choice, binding) || binding.connection === "worker")
      return false;
    return Option.exists(
      await this.inventory.findModelCapacity(ctx, binding, workflowHolder(workflow), choice.model),
      ({ available, connector }) => available && connector === choice.connector,
    );
  }

  /** Keep one device snapshot per member. A prior snapshot never authorizes a claim. */
  async findReport(ctx: Reads, workflow: string, account: string) {
    return Option.fromNullOr(
      await ctx.db
        .query("workerModelReports")
        .withIndex("by_workflow_account", (q) => q.eq("workflow", workflow).eq("account", account))
        .unique(),
    );
  }

  /** What a worker's report says of one of its own models. */
  private readOffer({ resource, model }: ModelChoice, maybeReport: Option.Option<ModelReport>): Option.Option<ActivityModelBinding> {
    const maybeOffer = Option.flatMap(maybeReport, ({ offers }) => Array.findFirst(offers, (one) => one.resource === resource && one.model === model));
    return Option.map(maybeOffer, (offer) => ({
      icon: "",
      connector: offer.connector,
      available: offer.available,
      ...allowanceOf(Option.fromNullishOr(offer.windows)),
      ...Record.getSomes({ plan: Option.fromUndefinedOr(offer.plan) }),
    }));
  }

  /** Each group checks exact pairs. The same installed account shares its windows and busy state across groups. */
  private async readModels(ctx: Reads, workflow: string, groups: ReadonlyArray<Group>, bound: Bindings, maybeReport: Option.Option<ModelReport>) {
    const local = this.declarations.workerResources(workflow);
    const readings = new Map<string, Option.Option<ActivityModelBinding>>();
    const windows = new Map<string, Option.Option<Windows>>();
    const models = new Map<string, Reading>();
    const read = async (choice: ModelChoice, account: Account, binding: BoundResource): Promise<Option.Option<ActivityModelBinding>> => {
      const id = JSON.stringify([account.connection, account.instance, binding.provider, binding.type, choice.model]);
      const maybeKnown = Option.fromUndefinedOr(readings.get(id));
      if (Option.isSome(maybeKnown)) return maybeKnown.value;
      const maybeReading = local.includes(choice.resource)
        ? this.readOffer(choice, maybeReport)
        : await this.inventory.findModelCapacity(ctx, binding, workflowHolder(workflow), choice.model);
      readings.set(id, maybeReading);
      return maybeReading;
    };
    for (const [group, choice] of groups.flatMap((one) => one.choices.map((choice) => [one, choice] as const))) {
      const { resource, model } = choice;
      if (models.has(keyOf(choice))) continue;
      const isProvided = local.includes(resource);
      const maybeBinding = Option.flatMap(this.declarations.findResource(workflow, resource), ({ provider, type }) =>
        isProvided ? Option.some({ provider, type, connection: "worker", instance: model }) : Record.get(bound, resource),
      );
      if (Option.isNone(maybeBinding) || !this.permits(workflow, group, choice, maybeBinding.value)) continue;
      const binding = maybeBinding.value;
      const account = Option.getOrElse(
        Option.map(
          Option.filter(maybeReport, () => isProvided),
          (report) => ({ connection: JSON.stringify(["worker", report.account, report.device]), instance: resource }),
        ),
        () => binding,
      );
      const maybeReading = await read(choice, account, binding);
      if (Option.isNone(maybeReading)) continue;
      const allowance = isProvided ? resource : binding.connection;
      if (!windows.has(allowance)) windows.set(allowance, Option.fromNullishOr(maybeReading.value.windows));
      const maybeSlot = await this.findSlot(ctx, account);
      models.set(keyOf(choice), {
        binding,
        maybeSlot,
        shown: {
          ...maybeReading.value,
          ...allowanceOf(Option.flatten(Option.fromUndefinedOr(windows.get(allowance)))),
          available: maybeReading.value.available && Option.isSome(maybeSlot),
          // Only tells the platform which choices share a subscription. It publishes a number in its place.
          account: JSON.stringify([isProvided ? "worker" : "connection", allowance]),
        },
      });
    }
    return (choice: ModelChoice): Option.Option<Reading> => Option.fromUndefinedOr(models.get(keyOf(choice)));
  }

  /** The first model of a group that a run may take now. */
  async selectModel(ctx: Reads, workflow: string, group: Group, bound: Bindings, maybeReport: Option.Option<ModelReport>): Promise<Option.Option<FreeModel>> {
    const findModel = await this.readModels(ctx, workflow, [group], bound, maybeReport);
    const maybeSelected = Option.fromNullOr(firstAvailableModel({ group, resolve: shownModel(findModel) }));
    return Option.flatMap(maybeSelected, ({ resource, model, connector }) =>
      Option.flatMap(findModel({ resource, model }), ({ binding, maybeSlot }) =>
        Option.map(maybeSlot, (slot) => ({ resource, binding, ...slot, maybeChoice: Option.some({ resource, model, connector }) })),
      ),
    );
  }

  /**
   * The worker's own classifiers a step's run needs beside its generation choice. None when the step can't run on this
   * worker: it offers a classifier not at all or more than once, or one must be the organization's while its writer is the worker's.
   */
  findAdditionalModels(workflow: string, stepId: string, maybeReport: Option.Option<ModelReport>): Option.Option<Bindings> {
    const local = this.declarations.workerResources(workflow);
    const maybeStep = this.declarations.findStep(workflow, stepId);
    const maybeGroup = Option.flatMap(Option.all({ graph: this.declarations.findGraph(workflow), step: maybeStep }), ({ graph, step }) =>
      findGroup(graph, step),
    );
    const isLocalWriter = Option.exists(maybeGroup, ({ kind, choices }) => kind === "agent" && choices.some(({ resource }) => local.includes(resource)));
    const names = Option.getOrElse(Option.map(maybeStep, resourcesOfStep), () => []).filter(
      (resource) => !Option.exists(maybeGroup, ({ choices }) => choices.some((one) => one.resource === resource)),
    );
    const findOwn = (resource: string): Option.Option<BoundResource> =>
      Option.flatMap(
        Option.filter(this.declarations.findResource(workflow, resource), (declared) => isClassifier(declared) && permissionsOf(declared).includes("classify")),
        ({ provider, type }) => {
          const offers = Option.getOrElse(
            Option.map(maybeReport, (report) => report.offers.filter((one) => one.resource === resource && one.available)),
            () => [],
          );
          return offers.length === 1
            ? Option.map(Array.head(offers), ({ model }) => ({ provider, type, connection: "worker", instance: model }))
            : Option.none();
        },
      );
    const needsOrganizations = names.some(
      (resource) => !local.includes(resource) && isLocalWriter && Option.exists(this.declarations.findResource(workflow, resource), isClassifier),
    );
    return needsOrganizations
      ? Option.none()
      : Option.all(
          Record.fromIterableWith(
            names.filter((resource) => local.includes(resource)),
            (resource) => [resource, findOwn(resource)],
          ),
        );
  }

  /** Every model of a workflow's groups as a member sees it. */
  async readGroups(ctx: Reads, workflow: string, bound: Bindings, maybeReport: Option.Option<ModelReport>) {
    const graph = Option.getOrThrow(this.declarations.findGraph(workflow));
    const findModel = await this.readModels(ctx, workflow, Object.values(groupsOf(graph)), bound, maybeReport);
    return activityModelGroups({ graph, resolve: shownModel(findModel) });
  }
}
