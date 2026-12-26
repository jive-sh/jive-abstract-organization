import { defineSchema } from "convex/server";
import { connectionTables } from "jive-abstract-connector";

export default defineSchema({ ...connectionTables });
