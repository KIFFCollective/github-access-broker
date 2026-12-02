/**
 * An in-memory stand-in for Executor's `ctx.sql`, backed by Node's built-in SQLite, with the
 * app's real migrations applied. It mirrors the parts of the contract the app uses: synchronous
 * `exec` returning a cursor, and a synchronous `transaction`.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Sql, SqlCursor, SqlRow, SqlValue } from "apps";

const MIGRATIONS = join(import.meta.dirname, "..", "..", "app", "migrations");

export function createTestSql(): Sql {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
  }

  const exec = <Row extends SqlRow = SqlRow>(
    query: string,
    ...bindings: SqlValue[]
  ): SqlCursor<Row> => {
    const statement = db.prepare(query);
    const params = bindings as (string | number | null)[];
    let rows: Row[] = [];
    let rowsWritten = 0;
    if (statement.columns().length > 0) {
      rows = statement.all(...params) as Row[];
    } else {
      rowsWritten = Number(statement.run(...params).changes);
    }
    return {
      columnNames: statement.columns().map((c) => c.name),
      rowsRead: rows.length,
      rowsWritten,
      toArray: () => [...rows],
      one: () => {
        if (rows.length !== 1 || !rows[0]) {
          throw new Error(`Expected exactly one row, got ${rows.length}`);
        }
        return rows[0];
      },
      [Symbol.iterator]: () => rows[Symbol.iterator](),
    };
  };

  return {
    exec,
    transaction: (work) => {
      db.exec("BEGIN");
      try {
        const result = work({ exec });
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as Sql;
}
