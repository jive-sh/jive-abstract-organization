import { ConvexError } from "convex/values";

/** Refuses a list naming one workflow twice: each workflow has one component, so one queue, one set of budgets and one lock. */
const refuseNamedTwice = (names: ReadonlyArray<string>): void => {
  const twice = [...new Set(names.filter((name, index) => names.indexOf(name) !== index))];
  if (twice.length > 0) {
    throw new ConvexError({
      tag: "WorkflowListedTwice",
      message: `the organization lists ${twice.join(", ")} more than once; each workflow is installed once`,
    });
  }
};

/**
 * Installs `component`, the workflow platform's (`@jive-sh/workflow-platform/component/convex.config.js`), once for each
 * workflow the organization runs, under the workflow's name, in the organization's `convex.config.ts`. `workflowNames`
 * is the organization's list of those names (`installed.ts`), read from each workflow package's
 * `<package>/workflow-names`, a module that imports nothing: Convex evaluates the config within one second on every push,
 * so it loads none of the workflows' code. `workflowFunctions` is given the same names and refuses definitions that
 * differ from them. The config imports the component itself: Convex's CLI finds a component only where the app's config
 * imports it, and a push whose config reaches it through another module fails.
 */
export const installWorkflows = <Component>(input: {
  readonly app: { use(component: NoInfer<Component>, options: { readonly name: string }): unknown };
  readonly component: Component;
  readonly workflowNames: ReadonlyArray<string>;
}): void => {
  refuseNamedTwice(input.workflowNames);
  for (const name of input.workflowNames) input.app.use(input.component, { name });
};

/**
 * Refuses definitions that name other workflows than `workflowNames`, the names `installWorkflows` installed a component
 * under (`installed.ts` and `installedWorkflows.ts` disagree): a name with no definition is a component nothing registers,
 * and a definition with no name has no component. Names listed twice are refused here, as `installWorkflows` refuses
 * them; definitions listed twice are refused by `installedByName`.
 */
export const refuseWorkflowListsThatDiffer = (input: {
  readonly workflowNames: ReadonlyArray<string>;
  readonly workflows: ReadonlyArray<{ readonly name: string }>;
}): void => {
  const defined = input.workflows.map((workflow) => workflow.name);
  refuseNamedTwice(input.workflowNames);
  const undefinedNames = input.workflowNames.filter((name) => !defined.includes(name));
  const unnamed = defined.filter((name) => !input.workflowNames.includes(name));
  if (undefinedNames.length > 0 || unnamed.length > 0) {
    throw new ConvexError({
      tag: "WorkflowListsDiffer",
      message: `installed.ts and installedWorkflows.ts list different workflows: ${[
        ...undefinedNames.map((name) => `${name} has no definition`),
        ...unnamed.map((name) => `${name} is not in installed.ts's workflowNames`),
      ].join("; ")}`,
    });
  }
};

/** The installed workflows by name, refusing a list that names one twice. */
export const installedByName = <Installed extends { readonly definition: { readonly name: string } }>(
  workflows: ReadonlyArray<Installed>,
): ReadonlyMap<string, Installed> => {
  refuseNamedTwice(workflows.map((workflow) => workflow.definition.name));
  return new Map(workflows.map((workflow) => [workflow.definition.name, workflow]));
};
