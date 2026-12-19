import { expect, it } from "vitest";
import { migrate, type Db } from "../src/server/db";

it("acquires the advisory lock before setting the DDL lock timeout in each transaction", async () => {
  const transactions: string[][] = [];
  const db: Db = {
    query: async () => [], close: async () => {},
    transaction: async (fn) => {
      const statements: string[] = [];
      transactions.push(statements);
      return fn({ query: async (sql) => { statements.push(sql); return []; } });
    },
  };
  await migrate(db);
  expect(transactions.length).toBeGreaterThan(1);
  for (const statements of transactions) {
    expect(statements[0]).toMatch(/^SELECT pg_advisory_xact_lock/);
    expect(statements[1]).toBe("SET LOCAL lock_timeout = '3s'");
  }
});
