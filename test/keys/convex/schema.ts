import { defineSchema } from "convex/server";
import { computeLauncherTables } from "@jive-sh/workflow-platform";
import { keyTables } from "../../../app/keys/tables";
import { sessionSyncTables } from "../../../app/session-sync/tables";
import { teamTables } from "../../../app/teams/tables";

export default defineSchema({
  ...keyTables,
  ...computeLauncherTables,
  ...sessionSyncTables,
  ...teamTables,
});
