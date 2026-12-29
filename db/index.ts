import { getDatabase } from "@netlify/database";
import { drizzle } from "drizzle-orm/netlify-db";
import * as schema from "./schema.ts";

export const db = process.env.NETLIFY_DB_DRIVER === "server"
  ? drizzle({ schema, client: getDatabase() })
  : drizzle({ schema });
