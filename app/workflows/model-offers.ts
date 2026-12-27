import { type Infer, v } from "convex/values";
import { Option, Record } from "effect";
import type { ModelChoice, ModelGroupKind, WorkflowGraph } from "@jive-sh/workflow-platform";

export type WorkerModelResources = Readonly<Record<string, readonly string[]>>;
export type Group = { readonly kind: ModelGroupKind; readonly choices: readonly ModelChoice[] };

export const modelOffer = v.object({
  workflow: v.string(),
  resource: v.string(),
  model: v.string(),
  connector: v.string(),
  available: v.boolean(),
  windows: v.optional(
    v.union(
      v.null(),
      v.array(
        v.object({
          window: v.string(),
          remainingPercent: v.union(v.number(), v.null()),
          resetsAt: v.optional(v.number()),
        }),
      ),
    ),
  ),
  plan: v.optional(v.string()),
});
export const modelReport = v.object({
  workflow: v.string(),
  version: v.string(),
  account: v.string(),
  device: v.string(),
  offers: v.array(modelOffer),
});
export type ModelReport = Infer<typeof modelReport>;

/** The model resources a workflow's own workers provide. */
export const deviceResources = (grants: WorkerModelResources, workflow: string): ReadonlyArray<string> =>
  Option.getOrElse(Record.get(grants, workflow), () => []);

/** The groups of models a workflow's agents choose from, by name. */
export const groupsOf = (graph: WorkflowGraph): Readonly<Record<string, Group>> => Option.getOrElse(Option.fromUndefinedOr(graph.modelGroups), () => ({}));

/** Text fit to show a person: no path, sign-in address or control character. */
const isLabel = (label: string): boolean => label.trim().length > 0 && !/[\\/@\p{Cc}]/u.test(label);

/** Match exact pairs. Worker input can narrow the installed declaration, never add an account or a model. */
export const permittedOffers = (graph: WorkflowGraph, grants: ReadonlyArray<string>, offers: ModelReport["offers"]): ModelReport["offers"] => {
  const choices = Object.values(groupsOf(graph)).flatMap((group) => group.choices);
  return offers.filter((offer) => {
    const { workflow, resource, model, connector } = offer;
    const isPair = (one: { readonly resource: string; readonly model: string }) => one.resource === resource && one.model === model;
    return (
      workflow === graph.name &&
      grants.includes(resource) &&
      choices.some(isPair) &&
      offers.filter((one) => one.workflow === workflow && isPair(one)).length === 1 &&
      isLabel(connector) &&
      Option.getOrElse(Option.map(Option.fromUndefinedOr(offer.plan), isLabel), () => true) &&
      Option.getOrElse(Option.fromNullishOr(offer.windows), () => []).every(
        (reading) =>
          isLabel(reading.window) &&
          Option.getOrElse(
            Option.map(Option.fromNullOr(reading.remainingPercent), (percent) => percent >= 0 && percent <= 100),
            () => true,
          ),
      )
    );
  });
};
