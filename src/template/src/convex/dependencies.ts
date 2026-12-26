import { componentsGeneric } from "convex/server";
import { dependencyFunctions } from "jive-abstract-organization/app/index.js";
import manifest from "../../package.json";
import { connectors, organization } from "./installed";

/**
 * Add connector and Add workflow: an owner names a package of Jive's public index, and this server commits it to this
 * repository through its own git host connector; the pipeline then deploys it. `dependencies` is what this server was
 * built with, which tells a deployed addition from one still deploying.
 */
export const { add, additions, recordAddition, bindLockRun, readLockRun, clearLockRun, acceptLockResult } = dependencyFunctions({
  organization,
  connectors,
  components: componentsGeneric(),
  dependencies: manifest.dependencies,
  module: "dependencies",
});
