/** Adding a connector or a workflow package to the organization: an owner's commit, made by its own server. */
export { DEPENDENCY_DEFAULTS, dependencyFunctions, type DependencyInput } from "./functions";
export { DEPENDENCIES_HOLDER } from "./git-host";
export { findPublicSourceHead } from "./public-source-head";
export { dependencyTables } from "./tables";
export { connectorKind, workflowKind, type DependencyKind } from "./kinds";
export { SOURCE_OWNER_ID_VARIABLE, SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE } from "./source-repository";
