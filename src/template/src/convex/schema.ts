import { defineSchema } from "convex/server";
import {
  connectorCliTables,
  dependencyTables,
  keyTables,
  resourceTables,
  sessionSyncTables,
  spendingLimitTables,
  teamTables,
  workflowAdmissionTables,
} from "jive-abstract-organization/app/index.js";

/** What each resource its workflows declare is bound to, CLI v2 connector aliases/defaults/bindings, their dependencies, organization keys, team memberships, push-synced sessions, and the organization's spending limit. */
export default defineSchema({
  ...resourceTables,
  ...connectorCliTables,
  ...dependencyTables,
  ...spendingLimitTables,
  ...workflowAdmissionTables,
  ...keyTables,
  ...teamTables,
  ...sessionSyncTables,
});
