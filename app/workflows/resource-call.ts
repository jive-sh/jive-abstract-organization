import { boundCallResolver, type BoundCall, type BoundCallProviders } from "@jive-sh/workflow-platform";
import { classifier } from "jive-resource-provider-classifier";
import { compute } from "jive-resource-provider-compute";
import { gitHost } from "jive-resource-provider-git-host";
import { objectStore } from "jive-resource-provider-object-store";
import { skillFiles } from "jive-resource-provider-skill-files";

export type { BoundCall };

/** The resource providers this organization's workflows may declare resources of, as their packages define them. */
export const ORGANIZATION_PROVIDERS = [classifier, compute, gitHost, objectStore, skillFiles] as const;

/** The resource providers whose operations a workflow run's bound call is checked against. */
export const ORGANIZATION_BOUND_CALL_PROVIDERS: BoundCallProviders = {
  providers: ORGANIZATION_PROVIDERS,
  dataOnlyProviders: [classifier.kind, objectStore.kind, skillFiles.kind],
};

export const { canonicalBindingId, findBoundArguments, pinnedPermissionsOf, requiresImmutableId } = boundCallResolver(ORGANIZATION_BOUND_CALL_PROVIDERS);
