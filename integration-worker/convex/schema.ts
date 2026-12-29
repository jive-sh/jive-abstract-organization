import { sessionSyncTables, teamTables } from "../../app/index";
import { defineSchema } from "convex/server";
import { workerTables } from "../../app/index";
import { standInTables } from "./standInTables";

export default defineSchema({
  ...sessionSyncTables,
  ...teamTables,
  ...workerTables,
  ...standInTables,
});
