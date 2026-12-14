import { vi } from "vitest";
import type { Db } from "../src/server/db";

export type InsertedGuestOutput = { id: string; storage_key: string; bytes: number };

/** Force a rollback after the real INSERT, while the guest row and work update are still uncommitted. */
export function failGuestPublication(db: Db, afterInsert: (output: InsertedGuestOutput) => Promise<void>) {
  const transaction = db.transaction.bind(db);
  return vi.spyOn(db, "transaction").mockImplementation((fn) => transaction((tx) => fn({
    async query<T>(sql: string, params?: unknown[]) {
      const result = await tx.query<T>(sql, params);
      if (sql.startsWith("INSERT INTO outputs ") && params?.[4] === "video") {
        const [output] = await tx.query<InsertedGuestOutput>("SELECT id, storage_key, bytes FROM outputs WHERE id = $1", [params[0]]);
        if (!output) throw new Error("Publication INSERT did not create a guest row inside the transaction");
        await afterInsert(output);
        throw new Error("Injected guest publication failure before commit");
      }
      return result;
    },
  })));
}
