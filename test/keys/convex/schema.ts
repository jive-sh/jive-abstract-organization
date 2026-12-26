import { defineSchema } from "convex/server";
import { computeLauncherTables } from "@jive-sh/workflow-platform";
import { keyTables } from "../../../app/keys/tables";

export default defineSchema({ ...keyTables, ...computeLauncherTables });
