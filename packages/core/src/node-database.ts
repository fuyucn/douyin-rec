import { join } from "node:path";

/** The single local database file name. */
export const DREC_DB_NAME = "drec.db";

/** `<dataRoot>/db/drec.db`; every local consumer uses this path. */
export function nodeDbPath(dataRoot: string): string {
  return join(dataRoot, "db", DREC_DB_NAME);
}
