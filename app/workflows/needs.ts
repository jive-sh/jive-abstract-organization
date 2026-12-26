import { v, type Infer } from "convex/values";
import { resourceDeclarationValidator } from "@jive-sh/workflow-platform";
import type { ConnectorInventory, InventoryReader } from "../connectors/inventory";

const declaration = { name: v.string(), ...resourceDeclarationValidator.fields };
export const workflowNeedsInput = v.object({ name: v.string(), resources: v.array(v.object(declaration)) });
export const workflowNeedsResult = v.object({
  name: v.string(),
  resources: v.array(
    v.object({
      ...declaration,
      connectorInstalled: v.boolean(),
      connections: v.array(v.object({ connection: v.string(), system: v.string() })),
    }),
  ),
});

/** Matches declared needs against this organization's installed providers and its available connections. */
export async function checkWorkflowNeeds(
  ctx: InventoryReader,
  inventory: ConnectorInventory,
  workflows: ReadonlyArray<Infer<typeof workflowNeedsInput>>,
): Promise<Array<Infer<typeof workflowNeedsResult>>> {
  const providers = new Set(workflows.flatMap(({ resources }) => resources.map(({ provider }) => provider)));
  if (providers.size === 0) return workflows.map(({ name }) => ({ name, resources: [] }));

  const connections = await inventory.connections(ctx);
  const installed = new Set(connections.flatMap(({ types }) => types.map(({ provider }) => provider)));
  await Promise.all(
    [...providers]
      .filter((provider) => !installed.has(provider))
      .map(async (provider) => {
        if ((await inventory.providing(ctx, provider)).length > 0) installed.add(provider);
      }),
  );

  return workflows.map(({ name, resources }) => ({
    name,
    resources: resources.map((resource) => ({
      ...resource,
      connectorInstalled: installed.has(resource.provider),
      connections: connections
        .filter(({ types }) => types.some(({ provider, type }) => provider === resource.provider && type === resource.type))
        .map(({ connection, system }) => ({ connection, system })),
    })),
  }));
}
