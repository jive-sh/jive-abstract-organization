import { defineSchema } from "convex/server";
import { workerTables } from "../../app/index";
import { standInTables } from "./standInTables";

export default defineSchema({ ...workerTables, ...standInTables });
