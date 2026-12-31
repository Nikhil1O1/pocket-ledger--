import type { SQLiteDatabase } from "expo-sqlite";
import { openNodeDb, type NodeDb } from "./nodeSqlite";

/**
 * An in-memory database set up the way the app sets up its own: every migration,
 * sender, rule and category. For tests that replace `getDb` in "@/db/client".
 */
export async function openAppDb(): Promise<{ raw: NodeDb; db: SQLiteDatabase }> {
  const { prepareDb } = jest.requireActual<typeof import("@/db/client")>("@/db/client");
  const opened = openNodeDb();
  await prepareDb(opened.db);
  return opened;
}
